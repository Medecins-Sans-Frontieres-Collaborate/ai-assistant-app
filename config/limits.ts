/**
 * Compile-time catalog of every configurable usage limit.
 *
 * This is the single source of truth for three things: what the admin UI
 * renders, what the write API accepts, and what enforcement looks up. An
 * admin can therefore never configure a limit the code does not enforce —
 * and `enforcedAt` names the file + function that does the enforcing, which
 * a test in __tests__/lib/services/limits/catalog.test.ts asserts is real.
 *
 * Pure data with no node imports, so client components may value-import it.
 *
 * ⚠ Keys are STABLE IDENTIFIERS stored inside admin policy blobs. Renaming
 * one silently orphans every override that references it. Add new keys;
 * never rename.
 *
 * DEFAULTS: almost everything is `null` (unlimited) or `true` (allowed) by
 * design — limits exist to be opted into. The only non-unlimited defaults are
 * the ones that encode behaviour the app ALREADY has today, lifted unchanged
 * so that merging this feature cannot change what any user experiences.
 */
import modelMetadata from '@/config/models.json';

export type LimitUnit =
  | 'requests'
  | 'tokens'
  | 'calls'
  | 'runs'
  | 'characters'
  | 'megabytes'
  | 'minutes'
  | 'jobs'
  | 'pages'
  | 'rounds'
  | 'documents'
  | 'boolean';

/**
 * `counter` — consumed over a window; needs a usage ledger and a reservation.
 * `ceiling` — a per-request maximum; needs no counter and no storage at all.
 */
export type LimitKind = 'counter' | 'ceiling';

export type LimitWindow = 'day' | 'month' | 'request' | 'none';

export type LimitCategory =
  | 'chat'
  | 'models'
  | 'files'
  | 'speech'
  | 'tools'
  | 'documents';

export interface LimitDefinition {
  /** Stable id — NEVER renamed; stored policy entries reference it. */
  key: string;
  kind: LimitKind;
  unit: LimitUnit;
  window: LimitWindow;
  /** true → may additionally be qualified by `modelId` or `series`. */
  perModel: boolean;
  /** null = unlimited, true = allowed. Where "most default to unlimited" lives. */
  defaultValue: number | null | boolean;
  /**
   * `ceiling` keys only: the compiled provider/app constraint. An admin may
   * LOWER a ceiling below this but never raise past it, because the value
   * encodes something real (a Whisper payload cap, a buffer size) rather
   * than a policy preference.
   */
  hardCeiling?: number;
  category: LimitCategory;
  /** file + function that checks this key. Asserted by the drift-guard test. */
  enforcedAt: string;
  /** i18n key suffix inside the `limits` namespace of messages/en.json. */
  labelKey: string;
}

const MEGABYTE = 1024 * 1024;

/**
 * Documents (anything not an image or audio/video) one chat message may
 * carry. Images and audio/video keep their own compiled caps
 * (FILE_COUNT_LIMITS). Resolved per user by the limits system; the
 * composer and the chat route both enforce it.
 */
export const DOCUMENTS_PER_MESSAGE_LIMIT_KEY =
  'feature.upload.documentsPerMessage';

/** Documents per message when no policy is enforced (observe mode, no policy). */
export const DEFAULT_DOCUMENTS_PER_MESSAGE = 5;

export const LIMIT_DEFINITIONS: readonly LimitDefinition[] = [
  // ── Models ────────────────────────────────────────────────────────────
  {
    key: 'model.allowed',
    kind: 'ceiling',
    unit: 'boolean',
    window: 'none',
    perModel: true,
    defaultValue: true,
    category: 'models',
    enforcedAt:
      'lib/services/chat/pipeline/Middleware.ts createLimitsMiddleware',
    labelKey: 'modelAllowed',
  },
  {
    key: 'model.requests',
    kind: 'counter',
    unit: 'requests',
    window: 'day',
    perModel: true,
    defaultValue: null,
    category: 'models',
    enforcedAt:
      'lib/services/chat/pipeline/Middleware.ts createLimitsMiddleware',
    labelKey: 'modelRequestsPerDay',
  },

  // ── Chat totals (model-agnostic backstop) ─────────────────────────────
  {
    key: 'chat.messagesPerDay',
    kind: 'counter',
    unit: 'requests',
    window: 'day',
    perModel: false,
    defaultValue: null,
    category: 'chat',
    enforcedAt:
      'lib/services/chat/pipeline/Middleware.ts createLimitsMiddleware',
    labelKey: 'chatMessagesPerDay',
  },
  {
    key: 'chat.tokensPerDay',
    kind: 'counter',
    unit: 'tokens',
    window: 'day',
    perModel: false,
    defaultValue: null,
    category: 'chat',
    enforcedAt: 'lib/services/limits/tokenDebit.ts debitTokenUsage',
    labelKey: 'chatTokensPerDay',
  },
  {
    key: 'chat.tokensPerMonth',
    kind: 'counter',
    unit: 'tokens',
    window: 'month',
    perModel: false,
    defaultValue: null,
    category: 'chat',
    enforcedAt: 'lib/services/limits/tokenDebit.ts debitTokenUsage',
    labelKey: 'chatTokensPerMonth',
  },

  // ── Feature on/off ────────────────────────────────────────────────────
  {
    key: 'feature.webSearch.enabled',
    kind: 'ceiling',
    unit: 'boolean',
    window: 'none',
    perModel: false,
    defaultValue: true,
    category: 'tools',
    enforcedAt:
      'lib/services/chat/pipeline/Middleware.ts createLimitsMiddleware',
    labelKey: 'webSearchEnabled',
  },
  {
    key: 'feature.codeInterpreter.enabled',
    kind: 'ceiling',
    unit: 'boolean',
    window: 'none',
    perModel: false,
    defaultValue: true,
    category: 'tools',
    enforcedAt:
      'lib/services/chat/pipeline/Middleware.ts createLimitsMiddleware',
    labelKey: 'codeInterpreterEnabled',
  },
  {
    key: 'feature.mcp.enabled',
    kind: 'ceiling',
    unit: 'boolean',
    window: 'none',
    perModel: false,
    defaultValue: true,
    category: 'tools',
    enforcedAt:
      'lib/services/chat/pipeline/Middleware.ts createLimitsMiddleware',
    labelKey: 'mcpEnabled',
  },

  // ── Per-request ceilings ──────────────────────────────────────────────
  {
    key: 'feature.tts.charactersPerRequest',
    kind: 'ceiling',
    unit: 'characters',
    window: 'request',
    perModel: false,
    defaultValue: null,
    category: 'speech',
    enforcedAt: 'app/api/chat/tts/route.ts POST',
    labelKey: 'ttsCharactersPerRequest',
  },
  {
    key: 'feature.upload.megabytesPerFile',
    kind: 'ceiling',
    unit: 'megabytes',
    window: 'request',
    perModel: false,
    defaultValue: null,
    // Today's largest category gate (VIDEO_MAX_BYTES, 1.5GB) — an admin may
    // lower the effective cap but never raise it past what the upload path
    // is actually built to buffer.
    hardCeiling: Math.floor((1.5 * 1024 * MEGABYTE) / MEGABYTE),
    category: 'files',
    // Resolution lives in one shared helper so the ≤10MB XHR route
    // (app/api/file/upload/route.ts) and the >10MB Server Action path
    // (lib/actions/fileUpload.ts) can never apply different caps
    // (docs/LIMITS_USER_FACING_UX.md §8.6).
    enforcedAt:
      'lib/services/limits/uploadLimit.ts resolveEffectiveUploadMegabytes',
    labelKey: 'uploadMegabytesPerFile',
  },
  {
    key: DOCUMENTS_PER_MESSAGE_LIMIT_KEY,
    kind: 'ceiling',
    unit: 'documents',
    window: 'request',
    perModel: false,
    // The composer's default (was a compiled 3 per selection). Unlike most
    // keys this is NOT unlimited by default: each document costs extraction
    // time and context, so an admin raises it per person or group.
    defaultValue: DEFAULT_DOCUMENTS_PER_MESSAGE,
    // The only published code-interpreter file cap (Assistants API: 20
    // files); the Responses API documents none. The sandbox mounts up to
    // this many files (MAX_INTERPRETER_INPUT_FILES), so every document a
    // user may attach can also be opened with code.
    hardCeiling: 20,
    category: 'files',
    enforcedAt:
      'lib/services/chat/pipeline/Middleware.ts createLimitsMiddleware',
    labelKey: 'uploadDocumentsPerMessage',
  },
  {
    key: 'feature.mcp.roundsPerRequest',
    kind: 'ceiling',
    unit: 'rounds',
    window: 'request',
    perModel: false,
    // Today's MAX_TOOL_ROUNDS (lib/services/mcp/toolLoopCore.ts:51), lifted
    // unchanged so behaviour is identical on merge.
    defaultValue: 5,
    hardCeiling: 25,
    category: 'tools',
    enforcedAt:
      'lib/services/chat/pipeline/Middleware.ts createLimitsMiddleware',
    labelKey: 'mcpRoundsPerRequest',
  },

  // ── Per-feature counters ──────────────────────────────────────────────
  {
    key: 'feature.tts.charactersPerDay',
    kind: 'counter',
    unit: 'characters',
    window: 'day',
    perModel: false,
    defaultValue: null,
    category: 'speech',
    enforcedAt: 'app/api/chat/tts/route.ts POST',
    labelKey: 'ttsCharactersPerDay',
  },
  {
    key: 'feature.transcription.minutesPerDay',
    kind: 'counter',
    unit: 'minutes',
    window: 'day',
    perModel: false,
    defaultValue: null,
    category: 'speech',
    enforcedAt:
      'lib/services/limits/transcriptionBudget.ts guardTranscriptionMinutes',
    labelKey: 'transcriptionMinutesPerDay',
  },
  {
    key: 'feature.translation.jobsPerDay',
    kind: 'counter',
    unit: 'jobs',
    window: 'day',
    perModel: false,
    defaultValue: null,
    category: 'documents',
    enforcedAt:
      'lib/services/documentTranslation/startDocumentTranslation.ts startDocumentTranslation',
    labelKey: 'translationJobsPerDay',
  },
  {
    key: 'feature.translation.pagesPerDay',
    kind: 'counter',
    unit: 'pages',
    window: 'day',
    perModel: false,
    defaultValue: null,
    category: 'documents',
    enforcedAt:
      'lib/services/documentTranslation/startDocumentTranslation.ts startDocumentTranslation',
    labelKey: 'translationPagesPerDay',
  },
  {
    key: 'feature.ocr.pagesPerDay',
    kind: 'counter',
    unit: 'pages',
    window: 'day',
    perModel: false,
    defaultValue: null,
    category: 'documents',
    enforcedAt: 'app/api/file/ocr/route.ts POST',
    labelKey: 'ocrPagesPerDay',
  },
  {
    key: 'feature.webSearch.callsPerDay',
    kind: 'counter',
    unit: 'calls',
    window: 'day',
    perModel: false,
    defaultValue: null,
    category: 'tools',
    enforcedAt:
      'lib/services/chat/enrichers/ToolRouterEnricher.ts executeWebSearch',
    labelKey: 'webSearchCallsPerDay',
  },
  {
    key: 'feature.mcp.toolCallsPerDay',
    kind: 'counter',
    unit: 'calls',
    window: 'day',
    perModel: false,
    // Calls to remote connectors, across all of them; Microsoft 365 has its
    // own keys below. Unlimited until an admin sets a figure, unlike those:
    // the key meters every remote connector, and people already use curated
    // and admin connectors (the mcpConnectors flag only hides the settings
    // section, and is on in beta), so a compiled cap would refuse calls
    // that ran before the key existed. An admin who wants a stop on a
    // runaway standing approval sets one on the limits page; the Microsoft
    // 365 keys use 200.
    defaultValue: null,
    category: 'tools',
    // The key literal lives in the loop; the handler binds the hook to the
    // request's limits. A start call followed by its polls counts once.
    enforcedAt: 'lib/services/mcp/toolLoopCore.ts runToolLoopCore',
    labelKey: 'mcpToolCallsPerDay',
  },
  {
    key: 'feature.m365.toolCallsPerDay',
    kind: 'counter',
    unit: 'calls',
    window: 'day',
    perModel: false,
    // Aggregate across all M365 tools. Non-null default: the toolset is new
    // (flag-gated), so a cap cannot change behaviour any user already has.
    defaultValue: 200,
    category: 'tools',
    // The key literal lives in the executor (per-spec budgetKey default);
    // the handler passes keys through generically.
    enforcedAt: 'lib/services/m365/tools/executor.ts callTool',
    labelKey: 'm365ToolCallsPerDay',
  },
  {
    key: 'feature.m365.mail.readsPerDay',
    kind: 'counter',
    unit: 'calls',
    window: 'day',
    perModel: false,
    // Generous: search + get + thread combined (fifth pass tier 1).
    defaultValue: 300,
    category: 'tools',
    enforcedAt: 'lib/services/m365/tools/toolCatalog.ts budgetKey',
    labelKey: 'm365MailReadsPerDay',
  },
  {
    key: 'feature.m365.mail.draftsPerDay',
    kind: 'counter',
    unit: 'calls',
    window: 'day',
    perModel: false,
    // Deliberately tight: every draft is a confirmed mailbox write, and the
    // cap is the volume-abuse backstop behind the per-draft consent card.
    defaultValue: 25,
    category: 'tools',
    enforcedAt: 'lib/services/m365/tools/toolCatalog.ts budgetKey',
    labelKey: 'm365MailDraftsPerDay',
  },
  {
    key: 'feature.m365.mail.deepScansPerDay',
    kind: 'counter',
    unit: 'calls',
    window: 'day',
    perModel: false,
    // One composite = one unit regardless of internal fan-out.
    defaultValue: 20,
    category: 'tools',
    enforcedAt: 'lib/services/m365/tools/toolCatalog.ts budgetKey',
    labelKey: 'm365MailDeepScansPerDay',
  },
  {
    key: 'feature.m365.digestRunsPerDay',
    kind: 'counter',
    unit: 'runs',
    window: 'day',
    perModel: false,
    // One digest = dozens of Graph reads + two utility-model calls; the
    // period picker makes re-runs cheap to request, so the cap is tight.
    defaultValue: 6,
    category: 'tools',
    enforcedAt: 'app/api/m365/digest/route.ts',
    labelKey: 'm365DigestRunsPerDay',
  },
  {
    key: 'feature.codeInterpreter.runsPerDay',
    kind: 'counter',
    unit: 'runs',
    window: 'day',
    perModel: false,
    defaultValue: null,
    category: 'tools',
    enforcedAt:
      'lib/services/chat/enrichers/ToolRouterEnricher.ts executeCodeInterpreter',
    labelKey: 'codeInterpreterRunsPerDay',
  },
  {
    key: 'feature.upload.filesPerDay',
    kind: 'counter',
    unit: 'jobs',
    window: 'day',
    perModel: false,
    defaultValue: null,
    category: 'files',
    enforcedAt: 'app/api/file/upload/route.ts POST',
    labelKey: 'uploadFilesPerDay',
  },
] as const;

/**
 * A compiled, MODEL-QUALIFIED default: the catalog layer's answer for one
 * model or family cell, beneath every authored policy (resolver.ts step 1b).
 */
export interface CatalogModelDefault {
  limitKey: string;
  modelId?: string;
  series?: string;
  value: boolean;
}

/**
 * External models are UNAVAILABLE by default (docs/LIMITS.md "Model
 * approval"). `hosting: 'external'` (config/models.json) marks inference
 * that runs on the provider's own infrastructure rather than inside the
 * Azure environment — today the claude-* family — and such a model must be
 * granted deliberately: to everyone via the family or model default, or to
 * groups, domains and people via the model approval view.
 *
 * Derived from the catalog rather than listed by hand so a new external
 * model is covered the day it is added. Each external model gets a model
 * cell; a family gets a family cell only when EVERY member is external, so a
 * mixed family never has its Azure-hosted members switched off by proxy. A
 * discovered model absent from the catalog has no hosting metadata and gets
 * no model cell of its own — it is allowed like every Azure model, unless it
 * declares a series whose family cell is external (then the family cell
 * applies, the safe direction).
 *
 * ⚠ Bites only in `enforce` mode, like every other `model.allowed` answer:
 * observe mode logs would-blocks and the picker filters nothing.
 */
interface ModelMeta {
  hosting?: string;
  series?: string;
}

function externalModelDefaults(): CatalogModelDefault[] {
  // The file is `{ $notes…, pricingAsOf, models: { <id>: {…} } }`
  // (types/openai.ts reads `.models` the same way).
  const models = Object.entries(
    (modelMetadata as { models: Record<string, ModelMeta> }).models,
  );
  const out: CatalogModelDefault[] = [];
  const bySeries = new Map<string, { total: number; external: number }>();
  for (const [id, meta] of models) {
    const external = meta.hosting === 'external';
    if (external)
      out.push({ limitKey: 'model.allowed', modelId: id, value: false });
    if (!meta.series) continue;
    const count = bySeries.get(meta.series) ?? { total: 0, external: 0 };
    count.total += 1;
    if (external) count.external += 1;
    bySeries.set(meta.series, count);
  }
  for (const [series, count] of bySeries) {
    if (count.total > 0 && count.external === count.total) {
      out.push({ limitKey: 'model.allowed', series, value: false });
    }
  }
  return out;
}

export const CATALOG_MODEL_DEFAULTS: readonly CatalogModelDefault[] =
  externalModelDefaults();

/**
 * Is this model (or whole family) external by catalog, i.e. unavailable
 * until an admin grants it? Case-insensitive like every qualifier match.
 */
export function isExternalByCatalog(qualifier: {
  modelId?: string;
  series?: string;
}): boolean {
  const modelId = qualifier.modelId?.toLowerCase();
  const series = qualifier.series?.toLowerCase();
  return CATALOG_MODEL_DEFAULTS.some(
    (entry) =>
      entry.value === false &&
      ((!!modelId && entry.modelId?.toLowerCase() === modelId) ||
        (!modelId && !!series && entry.series?.toLowerCase() === series)),
  );
}

export const LIMIT_KEYS: ReadonlySet<string> = new Set(
  LIMIT_DEFINITIONS.map((d) => d.key),
);

const DEFINITIONS_BY_KEY = new Map(LIMIT_DEFINITIONS.map((d) => [d.key, d]));

export function getLimitDefinition(key: string): LimitDefinition | undefined {
  return DEFINITIONS_BY_KEY.get(key);
}

/**
 * Counter cell names as stored in a usage document. A per-model limit is
 * counted separately per model id and per series, so `model.requests` becomes
 * `model:gpt-5.2.requests` and `family:gpt.requests`. Both are checked
 * CONJUNCTIVELY: a family cap is an envelope, a model cap a sub-cap.
 */
export function modelCounterCell(key: string, modelId: string): string {
  return `model:${modelId.toLowerCase()}.${key.split('.').pop()}`;
}

export function familyCounterCell(key: string, series: string): string {
  return `family:${series.toLowerCase()}.${key.split('.').pop()}`;
}

/**
 * Model/series qualifiers are validated by SHAPE only, never against the live
 * catalog: model ids come from always-on Foundry discovery and vary per ring,
 * so a limit pinned to a model absent from THIS ring must still persist.
 */
export const DIMENSION_RE = /^[a-z0-9._:-]{1,64}$/;

export function isValidDimension(value: string): boolean {
  return DIMENSION_RE.test(value.toLowerCase());
}
