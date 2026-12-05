/**
 * Pure helpers for the synthetic `builtin-m365` server seam (fourth pass
 * B1). The client requests the builtin M365 toolset with a marker entry
 * (`{ id: 'builtin-m365', builtin: true }`); the server partitions that
 * marker OUT before resolveMcpServers (it must never reach the custom-URL
 * branch) and constructs the ResolvedMcpServer itself — url-less, trusted,
 * `provenance: 'builtin'` — so a tampered entry can never carry routing.
 */
import {
  M365_BUILTIN_SERVER_ID,
  M365_BUILTIN_SERVER_LABEL,
} from '@/lib/services/m365/tools/toolCatalog';
import {
  type M365Group,
  M365_OPEN_SERVER_ID,
  M365_OPEN_SERVER_LABEL,
} from '@/lib/services/m365/tools/toolGroups';

import { McpServerRequestEntry } from '@/types/mcp';

import { ResolvedMcpServer } from '@/config/mcpCatalog';

export interface BuiltinMcpPartition {
  /** True when the client sent the well-known builtin-m365 marker entry. */
  builtinRequested: boolean;
  /** All non-builtin entries, for normal resolveMcpServers resolution. */
  rest: McpServerRequestEntry[];
}

/**
 * Splits client-sent MCP entries into the builtin M365 marker and the rest.
 * `builtin: true` entries with any OTHER id are dropped entirely — there is
 * exactly one builtin toolset, and an unknown builtin id must not fall
 * through to network resolution.
 */
export function partitionBuiltinMcpEntries(
  entries: McpServerRequestEntry[] | undefined,
): BuiltinMcpPartition {
  const rest: McpServerRequestEntry[] = [];
  let builtinRequested = false;
  for (const entry of entries ?? []) {
    if (entry.builtin) {
      if (entry.id === M365_BUILTIN_SERVER_ID) builtinRequested = true;
      continue;
    }
    rest.push(entry);
  }
  return { builtinRequested, rest };
}

/**
 * The synthetic server that carries m365_open (toolGroups.ts). Built by
 * the server alongside the toolset's own entry; never client-sent.
 *
 * @param offeredGroups - The groups this turn offers the user
 *   (offeredM365Groups in groupOpener.ts), so the system prompt lists
 *   exactly the groups m365_open declares. Leave out when the user's
 *   consent is not known: the prompt then describes the whole catalog.
 * @returns The server entry for the tool loop.
 */
export function buildBuiltinM365OpenServer(
  offeredGroups?: readonly M365Group[],
): ResolvedMcpServer {
  return {
    id: M365_OPEN_SERVER_ID,
    label: M365_OPEN_SERVER_LABEL,
    url: '',
    transport: 'streamable-http',
    auth: { style: 'none' },
    trusted: true,
    provenance: 'builtin',
    ...(offeredGroups && { offeredGroups }),
  };
}

/** The synthetic ResolvedMcpServer the tool loop dispatches in-process. */
export function buildBuiltinM365Server(): ResolvedMcpServer {
  return {
    id: M365_BUILTIN_SERVER_ID,
    label: M365_BUILTIN_SERVER_LABEL,
    url: '',
    transport: 'streamable-http',
    auth: { style: 'none' },
    trusted: true,
    provenance: 'builtin',
  };
}
