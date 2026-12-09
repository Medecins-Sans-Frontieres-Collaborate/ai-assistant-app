import type {
  AgentAccessConfig,
  AgentAccessRule,
  Guide,
  M365Agent,
  M365ManifestFolder,
  M365ManifestItem,
  M365SourceCounts,
  MapDataset,
  MapDatasetMeta,
  OrgRagAgent,
  PromptAgent,
} from '@/lib/services/agentAccess/types';

import type { BrandBookBody } from '@/lib/utils/shared/brand/brandBook';

import type { ChannelProfile, ChannelSetData } from '@/types/drafter';

/**
 * Client-side types for the agent-access admin panel. Server schemas are
 * imported type-only: lib/services/agentAccess/types.ts pulls in node
 * `crypto` at runtime, so no value imports from it here.
 */

/** One rule as served by GET /api/agent-access/rules (etag for If-Match). */
export interface AdminStoredRule {
  canonicalKey: string;
  rule: AgentAccessRule;
  etag: string;
}

export interface AdminRulesResponse {
  rules: AdminStoredRule[];
  /**
   * True while the rules store is unreachable: `rules` is then empty and
   * MUST NOT be rendered as "everything is Everyone" — invocation is
   * failing closed server-side meanwhile.
   */
  rulesUnavailable?: boolean;
  /** Epoch ms of the served snapshot; null while rulesUnavailable. */
  fetchedAt?: number | null;
}

/** GET/PUT /api/agent-access/config payload (etag null = no config yet). */
export interface AdminConfigResponse {
  config: AgentAccessConfig | null;
  etag: string | null;
}

/**
 * Client mirror of PROMPT_AGENT_SOURCE from lib/services/agentAccess/types.ts
 * (value import forbidden here — see the module comment above). The
 * pseudo-source half of every prompt agent's canonical key.
 */
export const CLIENT_PROMPT_AGENT_SOURCE = 'prompt-agent';

/** Subset of /api/agents' DiscoveredAgent the admin panel consumes. */
export interface DiscoveredAgentSummary {
  id: string;
  name: string;
  agentName: string;
  source?: string;
  description?: string;
  /**
   * 'prompt' = app-defined prompt agent; 'm365' = M365 file-backed agent;
   * absent/'foundry' = Foundry agent.
   */
  type?: 'foundry' | 'prompt' | 'm365';
}

export interface AgentsApiResponse {
  agents: DiscoveredAgentSummary[];
}

/**
 * One prompt agent as served by GET /api/agent-access/prompt-agents (the
 * etag feeds the If-Match CAS on PUT/DELETE).
 */
export interface AdminStoredPromptAgent {
  canonicalKey: string;
  agent: PromptAgent;
  etag: string;
}

export interface AdminPromptAgentsResponse {
  promptAgents: AdminStoredPromptAgent[];
  /**
   * True while the prompt-agents store is unreachable: same outage contract
   * as rulesUnavailable — the list is empty and MUST NOT be rendered as
   * "no prompt agents exist".
   */
  promptAgentsUnavailable?: boolean;
  /** Epoch ms of the served snapshot; null while promptAgentsUnavailable. */
  fetchedAt?: number | null;
}

/**
 * Client mirror of M365_AGENT_SOURCE (value import forbidden here — see the
 * module comment above). The pseudo-source half of every M365 agent's
 * canonical key.
 */
export const CLIENT_M365_AGENT_SOURCE = 'm365-agent';

/**
 * One M365 agent as served by GET /api/agent-access/m365-agents (the etag
 * feeds the If-Match CAS on PUT/DELETE).
 */
/**
 * Per-agent document-cap override (server contract, 2026-09-14). A local
 * admin may raise an agent up to the local ceiling; anything above it is a
 * global admin's call. Optional here so the client compiles against records
 * written before the fields existed.
 */
export interface M365AgentCapOverride {
  maxDocumentsOverride?: number;
  maxDocumentsOverrideBy?: string;
  maxDocumentsOverrideAt?: string;
}

export type AdminM365AgentRecord = M365Agent & M365AgentCapOverride;

export interface AdminStoredM365Agent {
  canonicalKey: string;
  agent: AdminM365AgentRecord;
  etag: string;
}

/** Role ceilings for `maxDocumentsOverride` (served by the agents listing). */
export interface M365DocumentCapCeilings {
  localAdmin: number;
  globalAdmin: number;
}

export interface AdminM365AgentsResponse {
  m365Agents: AdminStoredM365Agent[];
  /** Same outage contract as promptAgentsUnavailable. */
  m365AgentsUnavailable?: boolean;
  fetchedAt?: number | null;
  /** Server's env-configured per-agent document cap (M365_AGENT_MAX_DOCUMENTS). */
  maxDocuments?: number;
  /** Server's env-configured per-agent byte budget (M365_AGENT_MAX_SOURCE_MB). */
  maxBytes?: number;
  /** Auto-OCR page budget per index run (M365_AGENT_AUTO_OCR_MAX_PAGES_PER_RUN). */
  autoOcrMaxPagesPerRun?: number;
  /** Auto-OCR page cap per file (M365_AGENT_AUTO_OCR_MAX_PAGES_PER_FILE). */
  autoOcrMaxPagesPerFile?: number;
  /** Explicit Prepare (OCR) page cap per PDF (M365_AGENT_OCR_MAX_PAGES). */
  ocrMaxPages?: number;
  /** How far each admin role may raise an agent's document cap. */
  maxDocumentsCeilings?: M365DocumentCapCeilings;
  /** Whether the caller is a global admin (drives the cap-raise control). */
  isGlobalAdmin?: boolean;
  /** Latest index job per agent id (seventh pass, phase 2). */
  jobs?: Record<string, ClientIndexJobSummary>;
}

/** Mirror of IndexJobSummary (agentIndexJobStore) for the admin client. */
export interface ClientIndexJobSummary {
  jobId: string;
  agentId: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  mode: 'full' | 'refresh';
  /** Refresh jobs: what changed since the last manifest. */
  changes?: ClientSourceChanges;
  /** Running but without a heartbeat — resumable by any admin. */
  stale: boolean;
  startedBy: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  total: number;
  done: number;
  indexed: number;
  failed: number;
  noText: number;
  missing: number;
  error?: string;
}

/** One source's plan as returned by POST /api/agent-access/m365-agents/plan. */
export interface ClientSourcePlan {
  driveId: string;
  itemId: string;
  missing: boolean;
  truncated: boolean;
  deltaLink?: string;
  folders: M365ManifestFolder[];
  items: M365ManifestItem[];
  counts: M365SourceCounts;
}

export interface ClientAgentPlan {
  plans: ClientSourcePlan[];
  totalDocuments: number;
  totalBytes: number;
  maxDocuments: number;
  maxBytes: number;
  overDocumentCap: boolean;
  overByteCap: boolean;
}

/**
 * Client mirror of ORG_AGENT_SOURCE (value import forbidden here — see the
 * module comment above). The pseudo-source half of every org RAG agent's
 * canonical key.
 */
export const CLIENT_ORG_AGENT_SOURCE = 'org-agent';

/**
 * One org RAG agent as served by GET /api/agent-access/org-agents (the etag
 * feeds the If-Match CAS on PUT/DELETE).
 */
export interface AdminStoredOrgAgent {
  canonicalKey: string;
  agent: OrgRagAgent;
  etag: string;
}

/**
 * One audit entry from GET /api/agent-access/history. The envelope fields
 * are entity-agnostic; the per-entity payload (orgAgent, promptAgent, …)
 * rides along verbatim — consumers narrow to the field they expect.
 */
export interface AdminHistoryEntry {
  version: 1;
  canonicalKey: string;
  action: 'upsert' | 'delete';
  updatedBy: string;
  updatedAt: string;
  /** Present on org-agent entries: the full record as written (null = delete tombstone). */
  orgAgent?: OrgRagAgent | null;
}

export interface AdminHistoryResponse {
  canonicalKey: string;
  entries: AdminHistoryEntry[];
  /** True when older entries were cut off at the server's cap. */
  truncated?: boolean;
}

/**
 * The editable-field subset of an org RAG agent — what a built-in
 * (config/organization-agents.json) entry can supply. Also the prefill
 * shape the editor accepts (a stored record satisfies it structurally).
 */
export type OrgAgentDraft = Omit<
  OrgRagAgent,
  | 'version'
  | 'validation'
  | 'createdBy'
  | 'createdAt'
  | 'updatedBy'
  | 'updatedAt'
>;

/**
 * One built-in org RAG agent as served by GET /api/agent-access/org-agents.
 * Read-only (it lives in the deployment config); access rules apply to it
 * by canonical key exactly like a stored record, and `overridden` means an
 * admin record with the same id already replaces it.
 */
export interface AdminStaticOrgAgent {
  canonicalKey: string;
  agent: OrgAgentDraft;
  overridden: boolean;
}

export interface AdminOrgAgentsResponse {
  orgAgents: AdminStoredOrgAgent[];
  /** Built-in config agents (listed for access editing / override). */
  staticAgents?: AdminStaticOrgAgent[];
  /** Same outage contract as promptAgentsUnavailable. */
  orgAgentsUnavailable?: boolean;
  fetchedAt?: number | null;
  /** Static config agent ids offered as override targets. */
  staticAgentIds?: string[];
  /** Creation is global-admin only; the server reports whether to offer it. */
  canCreate?: boolean;
}

/**
 * Client mirror of MCP_CONNECTOR_SOURCE (value import forbidden here — see
 * the module comment above). The pseudo-source half of every connector's
 * canonical key.
 */
export const CLIENT_MCP_CONNECTOR_SOURCE = 'mcp-connector';

/**
 * A connector as served by GET /api/agent-access/connectors. Mirrors the
 * server's admin view: the sealed OAuth secret is replaced by a boolean, so
 * this type deliberately has no field that could hold one.
 */
export interface AdminConnectorView {
  id: string;
  name: string;
  description: string;
  url: string;
  transport: 'streamable-http' | 'sse';
  authStyle: 'none' | 'bearer' | 'oauth';
  tokenHelpUrl?: string;
  oauthClientId?: string;
  oauthScopes: string[];
  oauthAuthorizationUrl?: string;
  oauthTokenUrl?: string;
  oauthRefreshUrl?: string;
  /** The template and surface the record was created from, when it was. */
  templateKey?: string;
  templateSurfaceKey?: string;
  hasClientSecret: boolean;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

export interface AdminStoredConnector {
  canonicalKey: string;
  connector: AdminConnectorView;
  etag: string;
}

export interface AdminConnectorsResponse {
  connectors: AdminStoredConnector[];
  /** Same outage contract as rulesUnavailable — empty ≠ "none exist". */
  connectorsUnavailable?: boolean;
  /**
   * False when the deployment has no AUTH_SECRET to seal client secrets
   * with: the editor must then disable the oauth style and explain why,
   * rather than offering a choice the server will reject with 503.
   */
  secretSealingAvailable?: boolean;
  fetchedAt?: number | null;
}

/**
 * Client mirror of GUIDE_SOURCE (value import forbidden here — see the
 * module comment above). The pseudo-source half of every guide's canonical
 * key.
 */
export const CLIENT_GUIDE_SOURCE = 'guide';

/**
 * A guide as served by GET /api/agent-access/guides (full record including
 * body; the etag feeds the If-Match CAS on PUT/DELETE).
 */
export interface AdminStoredGuide {
  canonicalKey: string;
  guide: Guide;
  etag: string;
}

export interface AdminGuidesResponse {
  guides: AdminStoredGuide[];
  /** Same outage contract as rulesUnavailable — empty ≠ "none exist". */
  guidesUnavailable?: boolean;
  fetchedAt?: number | null;
}

/**
 * Client mirror of MAP_DATASET_SOURCE (value import forbidden here — see
 * the module comment above). The pseudo-source half of every dataset's
 * canonical key.
 */
export const CLIENT_MAP_DATASET_SOURCE = 'map-dataset';

/** One dataset META row as served by GET /api/agent-access/map-datasets. */
export interface AdminStoredDatasetMeta {
  canonicalKey: string;
  meta: MapDatasetMeta;
}

export interface AdminMapDatasetsResponse {
  datasets: AdminStoredDatasetMeta[];
  /** Same outage contract as rulesUnavailable — empty ≠ "none exist". */
  datasetsUnavailable?: boolean;
  fetchedAt?: number | null;
}

/** GET/PUT /api/agent-access/map-datasets/[id] payload (data-blob etag). */
export interface AdminMapDatasetResponse {
  dataset: MapDataset;
  etag: string;
  canonicalKey: string;
}

/**
 * One row in the admin list: an agent from the admin's own discovery, a
 * stored rule, or both. `discoverable` false = rule exists but the agent is
 * not in the admin's own /api/agents discovery ("not discoverable by you").
 */
export interface MergedAgentRow {
  canonicalKey: string;
  source: string;
  agentName: string;
  displayName: string;
  description?: string;
  /** Full authorized discovery metadata, retained for admin filtering. */
  discovery?: DiscoveredAgentSummary;
  discoverable: boolean;
  stored: AdminStoredRule | null;
  /**
   * Present when this row is an app-defined prompt agent the admin may edit
   * (from the admin route, which supplies the record + CAS etag). Prompt
   * agents outside the admin's editable keys never reach the merged list.
   */
  promptAgent: AdminStoredPromptAgent | null;
}

/**
 * Client mirror of canonicalAgentKey() from
 * lib/services/agentAccess/types.ts (kept in sync with that server helper —
 * the format is part of the documented storage contract).
 */
export function clientCanonicalAgentKey(
  source: string,
  agentName: string,
): string {
  return `${source.trim().toLowerCase()}::${agentName.trim().toLowerCase()}`;
}

export interface ClientSourceChanges {
  added: number;
  modified: number;
  removed: number;
  unchanged: number;
}

/** GET /api/agent-access/m365-agents/changes response. */
export interface ClientRefreshPreview {
  preview: {
    sources: {
      sourceId: string;
      changes: ClientSourceChanges;
      incremental: boolean;
      missing: boolean;
      error?: string;
    }[];
    changes: ClientSourceChanges;
  } | null;
  lastIndexedAt: string | null;
  /**
   * Present when the agent is over its document cap: the preview could
   * not be turned into a run, so the banner explains and Refresh is off.
   */
  overCap?: { totalDocuments: number; maxDocuments: number };
}

/* ------------------------------------------------------------------ */
/* Channel profiles (channel drafter)                                  */
/* ------------------------------------------------------------------ */

export const CLIENT_CHANNEL_PROFILE_SOURCE = 'channel-profile';

/** The editable part of a channel profile, as the admin route takes it. */
export interface AdminChannelProfileData {
  name: string;
  family: 'social' | 'email' | 'messaging' | 'web';
  maxSegments: number;
  segmentLimit: number;
  counting: 'graphemes' | 'utf16' | 'url-23' | 'x-weighted' | 'gsm7';
  slots: Array<{
    id: string;
    labelKey: 'openingLine';
    maxChars: number;
    appliesTo: 'first-segment-first-line';
    foldLabelKey?: 'seeMore';
  }>;
  hashtags: { max: number; placement: 'inline' | 'end' | 'none' };
  links: { allowed: boolean; position: 'first' | 'last' };
  threadNumbering: 'none' | 'n/N';
  guidance: string;
  publishTarget?: string;
  media?: { maxImages: number; altLimit?: number };
}

export interface AdminChannelProfileRecord {
  version: 1;
  id: string;
  enabled: boolean;
  profile: AdminChannelProfileData;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

/** As served by GET /api/agent-access/channel-profiles. */
export interface AdminChannelProfilesResponse {
  builtIns: Array<{ id: string; profile: AdminChannelProfileData }>;
  records: Array<{
    canonicalKey: string;
    record: AdminChannelProfileRecord;
    etag: string;
  }>;
}

/* ------------------------------------------------------------------ */
/* Channel rule sets (channel drafter)                                 */
/* ------------------------------------------------------------------ */

/**
 * Client mirror of CHANNEL_SET_SOURCE (value import forbidden here — see
 * the module comment above). The pseudo-source half of a set's canonical
 * key: `channel-set::<id>` is both its audience rule and its editor key.
 */
export const CLIENT_CHANNEL_SET_SOURCE = 'channel-set';

/** Mirror of DEFAULT_CHANNEL_SET_ID: the built-in set, stored or not. */
export const CLIENT_DEFAULT_CHANNEL_SET_ID = 'default';

/** A stored set: the editable data plus identity and stamps. */
export interface AdminChannelSetRecord extends ChannelSetData {
  version: 1;
  /** `default` or a server-minted `set-<hex>`. */
  id: string;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

/** As served by GET /api/agent-access/channel-sets. */
export interface AdminChannelSetsResponse {
  sets: Array<{
    canonicalKey: string;
    record: AdminChannelSetRecord;
    etag: string;
    /** Global admin, or delegated `channel-set::<id>`. */
    canEdit: boolean;
  }>;
  /**
   * The implicit built-in set while no `default` record exists; a PUT of
   * id `default` without If-Match stores it for the first time.
   */
  virtualDefault: {
    id: string;
    data: ChannelSetData;
    canEdit: boolean;
  } | null;
  /** The effective platforms (built-ins with admin overrides applied). */
  platforms: ChannelProfile[];
  canCreate: boolean;
}

/** POST/PUT /api/agent-access/channel-sets payload. */
export interface AdminChannelSetResponse {
  record: AdminChannelSetRecord;
  etag: string;
  canonicalKey: string;
}

/* ------------------------------------------------------------------ */
/* Form templates (form-fill workflow)                                 */
/* ------------------------------------------------------------------ */

export const CLIENT_FORM_TEMPLATE_SOURCE = 'form-template';

/** The envelope as served by GET /api/agent-access/form-templates. */
export interface AdminFormTemplateRecord {
  version: 1;
  id: string;
  name: string;
  description: string;
  /** A FormTemplate (types/formFill.ts); validated server-side on write. */
  template: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

export interface AdminStoredFormTemplate {
  canonicalKey: string;
  record: AdminFormTemplateRecord;
  etag: string;
}

export interface AdminFormTemplatesResponse {
  templates: AdminStoredFormTemplate[];
  templatesUnavailable?: boolean;
  fetchedAt?: number | null;
}

export interface AdminFormTemplateResponse {
  record: AdminFormTemplateRecord;
  etag: string;
  canonicalKey: string;
}

/* ------------------------------------------------------------------ */
/* Brand books (docs/DOCUMENT_PLATFORM.md, phase E)                    */
/* ------------------------------------------------------------------ */

/** Mirrors `BRAND_BOOK_SOURCE` (server types). */
export const CLIENT_BRAND_BOOK_SOURCE = 'brand-book';

/** A brand book record as GET /api/agent-access/brand-books serves it. */
export interface AdminBrandBookRecord {
  version: 1;
  id: string;
  book: BrandBookBody;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
}

export interface AdminStoredBrandBook {
  canonicalKey: string;
  record: AdminBrandBookRecord;
  etag: string;
}

export interface AdminBrandBooksResponse {
  books: AdminStoredBrandBook[];
  booksUnavailable?: boolean;
}

export interface AdminBrandBookResponse {
  record: AdminBrandBookRecord;
  etag: string;
  canonicalKey: string;
}

// ---------------------------------------------------------------------------
// Which rule sources the merged agents list shows
// ---------------------------------------------------------------------------

/** Mirrors `CATALOG_OAUTH_SOURCE`, `PUBLISH_SOURCE`, `SKILL_SOURCE` (server types). */
export const CLIENT_CATALOG_OAUTH_SOURCE = 'catalog-oauth';
export const CLIENT_PUBLISH_SOURCE = 'publish';
export const CLIENT_SKILL_SOURCE = 'skill';

/**
 * Agent kinds with a dedicated section under the merged list (knowledge
 * agents, Microsoft 365 agents). Discovery emits them under the SAME
 * canonical key the section edits, so listing them above as well showed one
 * agent twice with two differently labelled rule buttons.
 */
export const CLIENT_SECTIONED_AGENT_SOURCES: ReadonlySet<string> = new Set([
  CLIENT_ORG_AGENT_SOURCE,
  CLIENT_M365_AGENT_SOURCE,
]);

/**
 * Rule sources that are not agents at all — each has its own admin area. A
 * stored rule for one must never surface as a "not discoverable" agent row.
 */
export const CLIENT_NON_AGENT_RULE_SOURCES: ReadonlySet<string> = new Set([
  CLIENT_MCP_CONNECTOR_SOURCE,
  CLIENT_GUIDE_SOURCE,
  CLIENT_CATALOG_OAUTH_SOURCE,
  CLIENT_MAP_DATASET_SOURCE,
  CLIENT_FORM_TEMPLATE_SOURCE,
  CLIENT_BRAND_BOOK_SOURCE,
  CLIENT_CHANNEL_PROFILE_SOURCE,
  CLIENT_CHANNEL_SET_SOURCE,
  CLIENT_PUBLISH_SOURCE,
  CLIENT_SKILL_SOURCE,
]);

/** Foundry sources (ARM paths) and prompt agents: what the merged list is for. */
export function isAgentListSource(source: string): boolean {
  const normalizedSource = source.trim().toLowerCase();
  return (
    !CLIENT_SECTIONED_AGENT_SOURCES.has(normalizedSource) &&
    !CLIENT_NON_AGENT_RULE_SOURCES.has(normalizedSource)
  );
}
