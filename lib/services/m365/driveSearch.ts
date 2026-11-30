/**
 * Drive-search ranking + the dedicated filename query.
 *
 * The structural problem this solves: Graph's drive `search(q=)` scores
 * filename and CONTENT matches on one opaque relevance scale, so in a big
 * drive a literal filename match can sit past any bounded window of
 * content matches — no post-hoc re-ranking can promote what never entered
 * the window. The fix is a parallel Microsoft Search API query
 * (`filename:{q}*` KQL, driveItem entity) that can ONLY return name
 * matches; its hits are merged in front of the content search, making
 * "the file is literally named that" a guarantee instead of a probability.
 *
 * Ranking within the merged window is tiered by name-match quality, with
 * RECENCY (lastModified desc) as the within-tier order — Graph's opaque
 * relevance is what made content matches feel random.
 */
import { NextRequest } from 'next/server';

import { isNameMatch } from '@/lib/services/m365/driveSearchRanking';
import { graphJson, normalizeDriveItem } from '@/lib/services/m365/graphApi';

import { fileExtension } from '@/lib/utils/app/m365FileTypes';

import type { M365DriveEntry } from '@/types/m365';

export {
  isNameMatch,
  mergeSearchResults,
  nameMatchTier,
  rankSearchEntries,
} from '@/lib/services/m365/driveSearchRanking';

const FILENAME_QUERY_SIZE = 25;

// ---------------------------------------------------------------------------
// Filename query (Microsoft Search API)
// ---------------------------------------------------------------------------

interface SearchHit {
  /** Text around the match, with the search service's highlight tags. */
  summary?: string;
  resource?: {
    id?: string;
    name?: string;
    size?: number;
    webUrl?: string;
    lastModifiedDateTime?: string;
    lastModifiedBy?: { user?: { displayName?: string } };
    file?: { mimeType?: string };
    folder?: { childCount?: number };
    parentReference?: { driveId?: string; path?: string };
  };
}

interface SearchQueryResponse {
  value?: {
    hitsContainers?: { hits?: SearchHit[] }[];
  }[];
}

/**
 * KQL term hygiene: strip quotes plus the structural characters that would
 * change query semantics — parentheses regroup, colons start a property
 * restriction (`x) OR (filetype:one`), comparison/brace characters bind
 * ranges. Uppercase operator WORDS (AND/OR/NOT) between plain terms only
 * shape relevance, never reach beyond the user's own delegated permissions.
 */
export function kqlTerm(query: string): string {
  return query
    .replace(/["'():={}[\]<>*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Filename-only search across the user's reachable drives. Best-effort by
 * design: any failure returns [] so the content search still answers —
 * the caller must never let this path block results. Only used for
 * unscoped (whole-OneDrive) searches; drive-scoped pickers keep the plain
 * search, whose smaller corpus doesn't have the flooding problem.
 */
export async function searchDriveByFilename(
  req: NextRequest,
  scopes: string[],
  query: string,
  typeExtensions?: readonly string[],
): Promise<M365DriveEntry[]> {
  const term = kqlTerm(query);
  if (!term) return [];
  // Type-filtered searches restrict the filename query itself — without
  // this, none of the 25 guaranteed name matches may survive the client's
  // extension filter even though matching files of that type exist.
  // Extensions are route-validated ([a-z0-9]+), so they are KQL-safe.
  const filetypeClause = typeExtensions?.length
    ? ` AND (${typeExtensions.map((ext) => `filetype:${ext}`).join(' OR ')})`
    : '';
  try {
    const data = await graphJson<SearchQueryResponse>(
      req,
      scopes,
      '/search/query',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requests: [
            {
              entityTypes: ['driveItem'],
              query: { queryString: `filename:${term}*${filetypeClause}` },
              size: FILENAME_QUERY_SIZE,
            },
          ],
        }),
      },
    );
    const hits = data.value?.[0]?.hitsContainers?.[0]?.hits ?? [];
    return (
      hits
        .map((hit) => normalizeDriveItem(hit.resource as never))
        .filter((entry): entry is M365DriveEntry => entry !== null)
        // The index can lag or fuzz — keep only entries our own tiering
        // agrees are name matches, so the "Name matches" section stays honest.
        .filter((entry) => isNameMatch(entry.name, query))
        // Same defensive stance for the filetype restriction.
        .filter(
          (entry) =>
            !typeExtensions?.length ||
            typeExtensions.includes(fileExtension(entry.name)),
        )
    );
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Described search (Microsoft Search API): name, content and metadata
// ---------------------------------------------------------------------------

export interface DescribedFileQuery {
  /** Distinctive words from the name or content; may be empty when a restriction is given. */
  words: string;
  /** Restrict to these extensions (lowercase, no dot). */
  extensions?: readonly string[];
  /** A person who wrote or last modified the file. */
  person?: string;
  /** ISO dates (YYYY-MM-DD) bounding the last modification. */
  modifiedAfter?: string;
  modifiedBefore?: string;
}

/** A search hit: the entry plus the text around the match. */
export interface DescribedFileHit {
  entry: M365DriveEntry;
  snippet?: string;
}

const DESCRIBED_QUERY_SIZE = 25;
const KQL_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The KQL for a described search. Every user-supplied part is reduced to
 * plain terms (kqlTerm), so nothing a caller passes can add an operator or
 * a property restriction of its own.
 *
 * @throws RangeError when a date is not YYYY-MM-DD.
 */
export function describedFileKql(query: DescribedFileQuery): string {
  const clauses = [kqlTerm(query.words)];
  if (query.extensions?.length) {
    clauses.push(
      `(${query.extensions.map((ext) => `filetype:${ext}`).join(' OR ')})`,
    );
  }
  const person = query.person ? kqlTerm(query.person) : '';
  if (person) {
    clauses.push(`(author:"${person}" OR modifiedby:"${person}")`);
  }
  for (const [operator, date] of [
    ['>=', query.modifiedAfter],
    ['<=', query.modifiedBefore],
  ] as const) {
    if (!date) continue;
    if (!KQL_DATE.test(date)) {
      throw new RangeError(`"${date.slice(0, 20)}" is not a YYYY-MM-DD date`);
    }
    clauses.push(`lastmodifiedtime${operator}${date}`);
  }
  return clauses.filter(Boolean).join(' AND ');
}

/**
 * Searches the user's OneDrive and every SharePoint site they can open,
 * by name, content and the given restrictions, in one Microsoft Search
 * query. Folders are left out. Unlike searchDriveByFilename this throws on
 * failure: it is the answer, not a best-effort addition.
 *
 * @returns Up to DESCRIBED_QUERY_SIZE hits in the service's relevance order.
 */
export async function searchFilesByDescription(
  req: NextRequest,
  scopes: string[],
  query: DescribedFileQuery,
): Promise<DescribedFileHit[]> {
  const queryString = describedFileKql(query);
  // Nothing to search by: no words and no restriction.
  if (!queryString) return [];
  const data = await graphJson<SearchQueryResponse>(
    req,
    scopes,
    '/search/query',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [
          {
            entityTypes: ['driveItem'],
            query: { queryString },
            size: DESCRIBED_QUERY_SIZE,
          },
        ],
      }),
    },
  );
  const hits = data.value?.[0]?.hitsContainers?.[0]?.hits ?? [];
  return hits.flatMap((hit) => {
    const entry = normalizeDriveItem(hit.resource as never);
    if (!entry || entry.isFolder) return [];
    const snippet = hit.summary
      ?.replace(/<\/?c\d+>|<ddd\/>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return [{ entry, ...(snippet && { snippet }) }];
  });
}

const RECENT_FILES_SIZE = 50;

/**
 * The files the user opened or edited most recently, newest first, for
 * requests that describe a file only by its recency ("the deck I was
 * working on"). Folders are left out.
 */
export async function listRecentFiles(
  req: NextRequest,
  scopes: string[],
): Promise<M365DriveEntry[]> {
  const data = await graphJson<{ value?: unknown[] }>(
    req,
    scopes,
    `/me/drive/recent?$top=${RECENT_FILES_SIZE}`,
  );
  return (data.value ?? [])
    .map((item) => normalizeDriveItem(item as never))
    .filter(
      (entry): entry is M365DriveEntry => entry !== null && !entry.isFolder,
    )
    .sort((a, b) => (b.lastModified ?? '').localeCompare(a.lastModified ?? ''));
}
