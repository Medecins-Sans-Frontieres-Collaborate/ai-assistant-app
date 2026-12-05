import { LocalRuntime } from '@/types/localRuntime';

import modelMetadata from '@/config/models.json';
import { z } from 'zod';

/** What discovery knows about one deployment's retirement (see OpenAIModel). */
export interface ModelRetirementFacts {
  retiresAt?: string;
  deploymentModelName?: string;
  successorId?: string;
}

export interface OpenAIModel {
  id: string;
  name: string;
  maxLength: number; // Input context window (in tokens)
  tokenLimit: number; // Maximum output tokens
  temperature?: number;
  stream?: boolean;
  modelType?: 'foundational' | 'omni' | 'reasoning' | 'agent';
  description?: string;
  /**
   * Short, user-facing one-liner shown in the model list (e.g. "Best for
   * most tasks", "Faster and lower cost"). Helps users decide without
   * opening the details panel. Aim for ≤6 words.
   */
  tagline?: string;
  /**
   * Marks the model as the recommended default. Pinned to the top of the
   * list and rendered with a "Recommended" pill so first-time users have
   * a clear "start here" signal. Exactly one model should be flagged.
   */
  isRecommended?: boolean;
  isDisabled?: boolean;
  isAgent?: boolean;
  isCustomAgent?: boolean; // User-created custom agent (vs built-in agent)
  isOrganizationAgent?: boolean; // Organization-defined agent (e.g., MSF Communications bot)
  /**
   * Admin-authored org RAG agents only: tool-toggle gates carried on the
   * model object because these agents are not in the static config the
   * client-side gates (chatStore / ChatInput dropdown) look up. When
   * present (boolean), the model-object value wins over the static lookup.
   */
  allowWebSearch?: boolean;
  allowCodeInterpreter?: boolean;
  agentId?: string; // Azure AI Foundry agent name (or legacy asst_xxx ID)
  /** Agent version the Application's deployment routes to. Required in the
   * agent_reference body when invoking via the project endpoint. */
  agentVersion?: string;
  foundryEndpoint?: string; // Foundry project endpoint for this agent (for custom sources)
  /**
   * ARM resource path of the Foundry project this agent was discovered from.
   * Used as a cache disambiguator + lazy-discovery scope at chat time so the
   * same agent name from different projects routes to the right endpoint.
   * Server validates against `isValidFoundryResourcePath` before any use.
   */
  agentSource?: string;
  provider?:
    | 'openai'
    | 'deepseek'
    | 'xai'
    | 'meta'
    | 'anthropic'
    | 'mistral'
    | 'moonshot'; // Model provider
  knowledgeCutoffDate?: string; // ISO format for sorting and display (e.g., "2025-01" or "2025-01-20")
  sdk?: 'azure-openai' | 'openai' | 'anthropic-foundry'; // Which SDK this model requires
  supportsTemperature?: boolean; // Whether this model supports custom temperature values
  supportsVision?: boolean; // Whether this model can accept image input. Source of truth for OpenAIVisionModelID (derived below).
  /**
   * Whether this model supports function/tool calling well enough for the
   * MCP tool loop (chat.completions `tools`). Absent = false (fail safe):
   * models without it silently skip MCP even when servers are configured.
   */
  supportsTools?: boolean;
  /**
   * Whether this model can run the Responses-API `code_interpreter` tool
   * natively (Phase 2 inline execution). Absent = false. Phase 1's sub-tool
   * round-trip works for EVERY model regardless of this flag — the flag only
   * marks models that could execute in-turn without the round-trip.
   */
  supportsCodeInterpreter?: boolean;
  /**
   * Anthropic extended thinking (visible reasoning). When set, the shared
   * reasoning-effort control maps to a `thinking.budget_tokens` tier in the
   * Anthropic handler ('minimal' or unset = thinking off).
   */
  supportsExtendedThinking?: boolean;
  /**
   * WHICH extended-thinking request shape this Claude model accepts. Anthropic
   * replaced the fixed-budget API with adaptive thinking, and the two are
   * mutually exclusive — sending the wrong one is a hard 400, not a
   * degradation:
   *
   * - `adaptive` — `thinking: {type:'adaptive'}` + `output_config.effort`.
   *   Required on Fable 5/5.1, Opus 5/4.8/4.7 and Sonnet 5, which reject BOTH
   *   `budget_tokens` and any explicit `temperature`; recommended on Opus 4.6
   *   and Sonnet 4.6, which still accept either. Models here should also carry
   *   `supportsTemperature: false` when the model rejects sampling params.
   * - `budget` — the legacy `thinking: {type:'enabled', budget_tokens: N}`.
   *   The only shape Haiku 4.5 and the 4.5/4.1 generation accept.
   *
   * Absent = no extended thinking is ever requested (read together with
   * `supportsExtendedThinking`, which gates the feature on/off).
   */
  thinkingApi?: 'adaptive' | 'budget';
  /**
   * Whether this Claude model accepts a FORCED tool call (`tool_choice` of
   * `{type:'tool'}` or `{type:'any'}`). Absent = true. Fable 5.1/5.2,
   * Opus 5.5 and Sonnet 5.5 answer a forced call with a 400 ("tool_choice:
   * type "tool" and "any" are not supported for this model"), so they carry
   * `false`, and callers that need exactly one tool call ask for it in the
   * prompt under `tool_choice: auto` instead (see
   * StandardChatService.completeStructuredDecision). Read through
   * supportsForcedToolChoice() so the default lives in one place.
   */
  supportsForcedToolChoice?: boolean;
  /**
   * Azure OpenAI Responses API support. Flagged models route their plain
   * streaming/non-streaming chat through `responses.create` (reasoning
   * summaries become visible thinking); unflagged models — and every MCP,
   * extraction, and fallback-chain turn — stay on chat.completions. Any
   * Responses-path failure degrades to chat.completions at runtime, so the
   * flag is a routing preference, not a hard capability gate.
   */
  supportsResponsesApi?: boolean;
  deploymentName?: string; // Azure AI Foundry deployment name (for third-party models)

  /**
   * ARM ACCOUNT path of the user-added custom model source ("BYO model")
   * this model was discovered from. Server-resolved routing hint only: the
   * chat server re-validates the path and re-resolves the deployment under
   * the user's own OBO token — the value is NEVER trusted from the client.
   */
  modelSource?: string;
  /**
   * Model discovered from a user-added custom model source (BYO). Rendered
   * in its own picker section and exempt from app-level curation/gating —
   * the user's own ARM RBAC is the authorization. Server-set; never
   * client-trusted.
   */
  isCustomSourceModel?: boolean;
  /**
   * Model served by a local runtime on the user's own machine (Ollama, LM
   * Studio, llama.cpp). These are reached BROWSER-DIRECT over loopback and
   * never touch /api/chat, so most server-backed features (RAG, MCP tools,
   * image inflation, cloud fallback) do not apply. Runtime-derived and
   * client-only — deliberately NOT in the zod openAIModelSchema.
   * Test with isLocalModel() from lib/services/models/localModels.ts.
   */
  isLocalModel?: boolean;
  /** Which local runtime serves this model. Set with isLocalModel. */
  localRuntime?: LocalRuntime;
  /** Display label for the serving runtime, e.g. "Ollama". Display only. */
  localRuntimeLabel?: string;
  /**
   * Azure region of the byom source ACCOUNT (display only, e.g.
   * "swedencentral"). Runtime-only like hostedIn — set by /api/models/sources,
   * deliberately NOT in the zod openAIModelSchema (never authored in config).
   */
  sourceLocation?: string;
  /**
   * The ARM deployment's underlying model version (display only, e.g.
   * "2025-04-14"). Runtime-only like hostedIn — set from discovery,
   * deliberately NOT in the zod openAIModelSchema (never authored in config).
   */
  deploymentModelVersion?: string;
  /**
   * The ARM deployment's underlying model NAME, set only when it differs from
   * the deployment name this model is keyed by (e.g. a `gpt-5.2` deployment
   * that actually runs `gpt-5.4`). Runtime-only like hostedIn — set by
   * /api/models from discovery. Drives the alias rule in
   * lib/utils/shared/modelRetirement.ts.
   */
  deploymentModelName?: string;
  /**
   * ISO instant Azure stops serving the model VERSION this deployment runs.
   * Runtime-only like hostedIn — read from the account's model catalog by
   * discovery, never authored in config/models.json. This, not the manual
   * `retirementDate` below, is what automatic retirement handling acts on.
   */
  retiresAt?: string;
  /**
   * Explicit successor for retirement handling, from the deployment's
   * `ui-successor` ARM tag. Runtime-only. Absent = computed (see
   * lib/utils/shared/modelRetirement.ts).
   */
  successorId?: string;
  /**
   * The three facts above PER REGION, for every region the model is deployed
   * in. US and EU are separate deployments that retire (and get repointed)
   * independently; the top-level fields are the first (home) region's.
   * Runtime-only — set by /api/models' multi-region merge.
   */
  retirementByRegion?: Partial<Record<'US' | 'EU', ModelRetirementFacts>>;

  /**
   * Regions where a deployment with this name was discovered (set by
   * /api/models at runtime, never authored in config/models.json). Absent on
   * the static list — clients treat absent as available-in-home-region. See
   * isModelSelectableInRegion (lib/utils/shared/modelRegion.ts).
   */
  hostedIn?: ('US' | 'EU')[];
  /**
   * Tokens-per-minute limit of the deployment that serves this model in the
   * home region (Standard-family SKUs only). Runtime-only like hostedIn —
   * stamped by discovery, never authored in config/models.json. When set,
   * `maxLength` has already been reduced to what that deployment admits per
   * request; see lib/utils/shared/modelThroughput.ts.
   */
  tokensPerMinute?: number;
  /**
   * Models to try FIRST when this one fails with a model-specific error,
   * in order, before the default and the environment fallback chain — so a
   * failed turn lands on the closest equivalent (GPT-6 Astra → the Sol line)
   * instead of the cheapest model. Authored in config/models.json or set by
   * the deployment's `ui-fallback` ARM tag (comma-separated; the tag wins).
   * Each candidate still passes the usual served/region/eligibility/admin
   * checks in getFallbackModel.
   */
  fallbackModelIds?: string[];
  /**
   * Where inference runs. 'azure' (default when absent) = inside MSF's Azure
   * environment; 'external' = the provider's own infrastructure reached
   * through Azure AI Foundry (currently the claude-* models); 'local' =
   * entirely on the user's own machine, leaving it for no cloud at all.
   * Compliance disclosure — deliberately NOT settable via ARM ui-* tags.
   * Read through getModelHosting() so the default lives in one place.
   */
  hosting?: 'azure' | 'external' | 'local';
  /**
   * Picker curation tier: 'featured' models are DEFAULT FAVORITES (surface in
   * the Favorites section until the user unstars them), 'legacy' versions are
   * hidden by default inside their series' chip strip, 'standard' (default
   * when absent) renders normally. Read through getModelTier().
   */
  tier?: 'featured' | 'standard' | 'legacy';

  /**
   * Rough parameter-scale class, used by the emissions estimator
   * (config/emissions.json maps each class to Wh per 1k tokens). Default
   * when absent: 'standard' (see getModelSizeClass).
   */
  sizeClass?: 'nano' | 'mini' | 'standard' | 'large' | 'xl';

  /**
   * FAMILY key shared by every member of the same model family (e.g. 'gpt',
   * 'gpt-chat', 'claude', 'deepseek'). Models sharing a series render as ONE
   * picker row; within the row, members are organized on two axes — `variant`
   * (size/tier segments) and `versionLabel` (chips, filtered to the active
   * variant). Models without a series render as plain rows.
   */
  series?: string;
  /** Display name of the family row (e.g. "GPT", "Claude"). Same value on every member. */
  seriesLabel?: string;
  /** Short version chip text (e.g. "5.4", "4o", "4.6"). */
  versionLabel?: string;
  /**
   * Variant key within a family — the second in-row axis (e.g. 'standard' |
   * 'mini' | 'nano' for GPT sizes, 'opus' | 'sonnet' | 'haiku' for Claude
   * tiers, 'standard' | 'reasoning' for DeepSeek). Absent = single-variant
   * family (the row behaves as a plain version series). Picker-only.
   */
  variant?: string;
  /** Display label of the variant segment (e.g. "Mini", "Opus", "Reasoning"). Same value on every member of the variant. */
  variantLabel?: string;
  /**
   * Display position of this model's variant segment within its family row
   * (1 = first). Same value on every member of the variant; encodes the
   * capability hierarchy (e.g. Opus 1, Sonnet 2, Haiku 3). Variants without
   * a rank sort after ranked ones, in order of appearance.
   */
  variantRank?: number;
  /**
   * Sub-variant key — the THIRD in-row axis, nested inside a single version
   * of a variant. It exists because some generations ship several models at
   * ONE version number: GPT 5.6 is Sol/Terra/Luna, and o-series 3 is o3 and
   * o3-mini. Without this axis those models collide on `versionLabel`, which
   * is the key the version chips and the switch-preserving targeting run on
   * — two chips both reading "5.6" and a non-deterministic click target.
   *
   * Absent = the version has a single model, which is the common case; the
   * sub-variant control renders only where a version actually has more than
   * one. Picker-only, like `variant`.
   */
  subVariant?: string;
  /** Display label of the sub-variant chip (e.g. "Sol", "Mini"). */
  subVariantLabel?: string;
  /**
   * Display position of this sub-variant within its version (1 = first),
   * encoding the capability hierarchy (e.g. Sol 1, Terra 2, Luna 3).
   * Unranked sub-variants sort after ranked ones, in order of appearance.
   */
  subVariantRank?: number;
  /**
   * Family-default preference: when nothing in the family is selected, the
   * row fronts (and selects) the AVAILABLE model with the LOWEST rank;
   * same-rank ties go to the newest version, so "rank 1 on every Sonnet"
   * means "latest available Sonnet" without per-version upkeep. Unranked
   * members are only faced via the featured/newest fallbacks.
   */
  defaultRank?: number;

  /**
   * List-price token rates in USD per 1M tokens for this model's standard
   * (Global) deployment. Sourced from the Azure Retail Prices API for
   * Azure-billed models and Anthropic list rates for claude-* — see the
   * $pricing-note in config/models.json for provenance and caveats, and the
   * top-level `pricingAsOf` / `pricingAssumptionsVersion` (exported below as
   * PRICING_AS_OF / PRICING_ASSUMPTIONS_VERSION) for the as-of date. Consumed
   * by lib/utils/shared/costEstimator.ts for the limits admin cost insights.
   */
  pricing?: {
    /** USD per 1M input (prompt) tokens. */
    inputPer1M: number;
    /** USD per 1M output (completion) tokens. */
    outputPer1M: number;
    /** USD per 1M cached input tokens (cache READ rate), where published. */
    cachedInputPer1M?: number;
    /**
     * `list` (default) — a dedicated retail meter or first-party list rate.
     * `serverless-legacy` — no dedicated retail meter; a published legacy
     * serverless rate, lower-confidence, and the deployment-type multiplier
     * does not apply.
     */
    confidence?: 'list' | 'serverless-legacy';
    /**
     * `azure-meter` (default) — billed on an Azure Foundry meter, so the
     * Global / Data Zone / regional deployment multipliers apply.
     * `marketplace` — billed through the Marketplace at the provider's API
     * rates (claude-*); deployment multipliers do NOT apply.
     */
    billing?: 'azure-meter' | 'marketplace';
    /**
     * A rolling alias (gpt-chat-latest): the meter tracks whatever model the
     * alias currently routes to, so the recorded rate can change underneath
     * a stored limit.
     */
    alias?: boolean;
  };

  /**
   * Azure Foundry lifecycle stage of the underlying model version, mirrored
   * from Microsoft's model retirement schedule (see the $retirement-note in
   * config/models.json for source + as-of date). INFORMATIONAL ONLY — never
   * used for gating. A deployment can outlive its model version's schedule:
   * Azure upgrades deployments in place, so e.g. a deployment named
   * "gpt-5.2-chat" may run a newer underlying model even though the
   * gpt-5.2-chat model version itself is retired.
   */
  lifecycle?: 'preview' | 'ga' | 'legacy' | 'deprecated' | 'retired';
  /** Azure's scheduled retirement date (YYYY-MM-DD) for the underlying model version. Absent = no announced date. */
  retirementDate?: string;
  /** Replacement model id suggested by the Azure retirement schedule, if any. */
  retirementReplacement?: string;

  // Advanced reasoning model parameters
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high'; // Current reasoning effort setting
  supportsReasoningEffort?: boolean; // Whether model supports reasoning_effort parameter
  supportsMinimalReasoning?: boolean; // Whether model supports 'minimal' reasoning effort (GPT-5 only)
  verbosity?: 'low' | 'medium' | 'high'; // Current verbosity setting
  supportsVerbosity?: boolean; // Whether model supports verbosity parameter

  // Special handling flags
  avoidSystemPrompt?: boolean; // For DeepSeek-R1: merge system prompt into user message
  usesResponsesAPI?: boolean; // Uses Azure responses.create() instead of chat.completions
}

// Model order determines display order in UI (most advanced first)
export enum OpenAIModelID {
  GPT_5_2 = 'gpt-5.2',
  GPT_5_2_CHAT = 'gpt-5.2-chat',
  GPT_o3 = 'o3',
  GPT_5_MINI = 'gpt-5-mini',
  GPT_4_1 = 'gpt-4.1',
  GPT_5_4 = 'gpt-5.4',
  GPT_5_4_MINI = 'gpt-5.4-mini',
  GPT_5_4_NANO = 'gpt-5.4-nano',
  GPT_5_3_CHAT = 'gpt-5.3-chat',
  GPT_5 = 'gpt-5',
  GPT_5_CHAT = 'gpt-5-chat',
  GPT_4O = 'gpt-4o',
  GPT_4_1_MINI = 'gpt-4.1-mini',
  GPT_5_1 = 'gpt-5.1',
  GPT_5_1_CHAT = 'gpt-5.1-chat',
  GPT_5_NANO = 'gpt-5-nano',
  GPT_4_1_NANO = 'gpt-4.1-nano',
  GPT_4O_MINI = 'gpt-4o-mini',
  GPT_o4_MINI = 'o4-mini',
  GPT_o3_MINI = 'o3-mini',
  GPT_5_5 = 'gpt-5.5',
  // The GPT 5.6 trio: three sizes shipped under ONE version number (Sol
  // flagship → Terra balanced → Luna light). They are the Foundational
  // variant at version 5.6, split on the SUB-VARIANT axis — the axis exists
  // because they would otherwise collide on versionLabel "5.6".
  GPT_5_6_SOL = 'gpt-5.6-sol',
  GPT_5_6_TERRA = 'gpt-5.6-terra',
  GPT_5_6_LUNA = 'gpt-5.6-luna',
  // GPT-6 Astra (2026-09-03): the next generation's flagship, priced ~2x
  // Sol, so simply Foundational version 6 (it shipped alone — no sub-variant
  // split). Deliberately NOT a family default (no defaultRank) — cost policy.
  GPT_6_ASTRA = 'gpt-6-astra',
  // GPT-6.1 Sol (2026-09-29, version 2026-09-29): the only 6.1 model so far
  // ("Sol Pro" is the same deployment with reasoning.mode=pro, not a separate
  // model). Foundational version 6.1; no defaultRank — cost policy.
  GPT_6_1_SOL = 'gpt-6.1-sol',
  // GPT-6 siblings added 2026-12-05 as catalog metadata ahead of deployment.
  // They share version numbers with the two above (6: Astra + Luna, 6.1: Sol
  // + Terra, 6.2: Astra + Sol), so every GPT-6 model now carries a
  // sub-variant: Astra 0, Sol 1, Terra 2, Luna 3. No defaultRank: cost policy.
  GPT_6_LUNA = 'gpt-6-luna',
  GPT_6_1_TERRA = 'gpt-6.1-terra',
  GPT_6_2_SOL = 'gpt-6.2-sol',
  GPT_6_2_ASTRA = 'gpt-6.2-astra',
  // Rolling alias Azure names as the replacement for retired gpt-*-chat
  // model versions; the deployment is upgraded in place as new chat models ship.
  GPT_CHAT_LATEST = 'gpt-chat-latest',
  // Anthropic Claude models (via Azure AI Foundry)
  CLAUDE_OPUS_4_6 = 'claude-opus-4-6',
  CLAUDE_SONNET_4_6 = 'claude-sonnet-4-6',
  CLAUDE_OPUS_4_1 = 'claude-opus-4-1',
  CLAUDE_HAIKU_4_5 = 'claude-haiku-4-5',
  CLAUDE_OPUS_4_8 = 'claude-opus-4-8',
  CLAUDE_SONNET_4_5 = 'claude-sonnet-4-5',
  CLAUDE_FABLE_5 = 'claude-fable-5',
  CLAUDE_SONNET_5 = 'claude-sonnet-5',
  CLAUDE_OPUS_4_7 = 'claude-opus-4-7',
  CLAUDE_OPUS_4_5 = 'claude-opus-4-5',
  // Claude 5 flagships (deployed in all four Foundry accounts 2026-09). Both
  // use the ADAPTIVE thinking API — see `thinkingApi` below.
  CLAUDE_OPUS_5 = 'claude-opus-5',
  CLAUDE_FABLE_5_1 = 'claude-fable-5-1',
  // Claude 5.5 generation and Fable 5.2 (catalog metadata added 2026-12-05,
  // ahead of deployment). All adaptive-thinking; Opus 5.5, Sonnet 5.5 and
  // Fable 5.2 (like Fable 5.1) reject a forced tool call: see
  // `supportsForcedToolChoice`.
  CLAUDE_OPUS_5_5 = 'claude-opus-5-5',
  CLAUDE_SONNET_5_5 = 'claude-sonnet-5-5',
  CLAUDE_HAIKU_5_5 = 'claude-haiku-5-5',
  CLAUDE_FABLE_5_2 = 'claude-fable-5-2',
  // Other providers
  KIMI_K2_6 = 'Kimi-K2.6',
  KIMI_K3_1_PRO = 'Kimi-K3.1-Pro',
  LLAMA_4_MAVERICK = 'Llama-4-Maverick-17B-128E-Instruct-FP8',
  LLAMA_4_SCOUT = 'Llama-4-Scout-17B-16E-Instruct',
  LLAMA_3_3_70B = 'Llama-3.3-70B-Instruct',
  DEEPSEEK_R1 = 'DeepSeek-R1',
  DEEPSEEK_R1_0528 = 'DeepSeek-R1-0528',
  DEEPSEEK_V3_1 = 'DeepSeek-V3.1',
  DEEPSEEK_V3_2 = 'DeepSeek-V3.2',
  DEEPSEEK_V4_PRO = 'DeepSeek-V4-Pro',
  DEEPSEEK_V4_FLASH = 'DeepSeek-V4-Flash',
  MISTRAL_LARGE_3 = 'Mistral-Large-3',
  MISTRAL_MEDIUM_3_5 = 'mistral-medium-3-5',
  MISTRAL_MEDIUM_2505 = 'mistral-medium-2505',
  MISTRAL_SMALL_2503 = 'mistral-small-2503',
  MINISTRAL_3B = 'Ministral-3B',
  GROK_3 = 'grok-3',
  GROK_4 = 'grok-4',
  GROK_3_MINI = 'grok-3-mini',
  GROK_4_1_FAST_REASONING = 'grok-4-1-fast-reasoning',
  GROK_4_1_FAST_NON_REASONING = 'grok-4-1-fast-non-reasoning',
}

// OpenAIVisionModelID is derived from the `supportsVision` metadata flag at the
// bottom of this file (after OpenAIModels is built), so vision support has a
// single source of truth in config/models.json and discovered models can opt in
// via metadata without editing an enum here.

// Last-resort fallback model id, used when no default can be resolved. Must
// be a standard-variant GPT that is enabled in EVERY ring and deployed in
// BOTH the US and EU accounts (the dynamic default in config/models.ts
// getDefaultModel() is preferred everywhere a ring-aware answer is
// possible). gpt-5.4 rather than gpt-5.2: the EU gpt-5.2 deployment
// actually serves 5.5, which the cost policy avoids.
export const fallbackModelID = OpenAIModelID.GPT_5_4;

/**
 * Default display order for models in the model selection UI.
 * Used when no user preferences exist.
 * This array defines the priority order - models listed first appear at the top.
 */
export const DEFAULT_MODEL_ORDER: OpenAIModelID[] = [
  // The picker list is NOT grouped by provider, so this order is the layout:
  // flagships first with cross-provider variety near the top. A FAMILY row
  // anchors at its first member listed here (first VISIBLE member after the
  // ring gate — hence the extra prod-anchor entries below).
  // ONE "GPT" family row: Foundational / Chat / Mini / Nano / o-series are
  // variant segments of it, not separate rows. Only the anchor is listed
  // here; every other member sits in the non-representative block below.
  OpenAIModelID.GPT_5_2,
  OpenAIModelID.CLAUDE_OPUS_5, // "Claude" family row (deployed in every ring)…
  OpenAIModelID.CLAUDE_OPUS_4_8, // …anchors instead where 5 isn't served…
  OpenAIModelID.CLAUDE_SONNET_4_6, // …prod anchor + prod face
  OpenAIModelID.MISTRAL_LARGE_3, // "Mistral" family row
  OpenAIModelID.DEEPSEEK_V3_2, // "DeepSeek" family row (Standard variant leads)…
  OpenAIModelID.DEEPSEEK_R1, // …prod anchor (V3.2 ring-gated there)
  OpenAIModelID.LLAMA_4_MAVERICK, // "Llama" family row
  OpenAIModelID.KIMI_K2_6, // "Kimi" family row
  // Non-representative family members: they surface as variant segments and
  // version chips in the details panel rather than list rows, so position
  // below only breaks ties (usage mode, equal versionRank) and orders the
  // flattened edit-order list.
  OpenAIModelID.GPT_6_2_ASTRA,
  OpenAIModelID.GPT_6_2_SOL,
  OpenAIModelID.GPT_6_1_SOL,
  OpenAIModelID.GPT_6_1_TERRA,
  OpenAIModelID.GPT_6_ASTRA,
  OpenAIModelID.GPT_6_LUNA,
  OpenAIModelID.GPT_5_6_SOL,
  OpenAIModelID.GPT_5_6_TERRA,
  OpenAIModelID.GPT_5_6_LUNA,
  OpenAIModelID.GPT_5_5,
  OpenAIModelID.GPT_5_4,
  OpenAIModelID.GPT_4_1,
  OpenAIModelID.GPT_5_1,
  OpenAIModelID.GPT_5,
  OpenAIModelID.GPT_4O,
  OpenAIModelID.GPT_5_4_MINI,
  OpenAIModelID.GPT_5_MINI,
  OpenAIModelID.GPT_4_1_MINI,
  OpenAIModelID.GPT_4O_MINI,
  OpenAIModelID.GPT_5_4_NANO,
  OpenAIModelID.GPT_5_NANO,
  OpenAIModelID.GPT_4_1_NANO,
  OpenAIModelID.GPT_CHAT_LATEST,
  OpenAIModelID.GPT_5_3_CHAT,
  OpenAIModelID.GPT_5_2_CHAT,
  OpenAIModelID.GPT_5_1_CHAT,
  OpenAIModelID.GPT_5_CHAT,
  OpenAIModelID.GPT_o3,
  OpenAIModelID.GPT_o4_MINI,
  OpenAIModelID.GPT_o3_MINI,
  OpenAIModelID.CLAUDE_FABLE_5_2,
  OpenAIModelID.CLAUDE_FABLE_5_1,
  OpenAIModelID.CLAUDE_FABLE_5,
  OpenAIModelID.CLAUDE_OPUS_5_5,
  OpenAIModelID.CLAUDE_SONNET_5_5,
  OpenAIModelID.CLAUDE_SONNET_5,
  OpenAIModelID.CLAUDE_OPUS_4_7,
  OpenAIModelID.CLAUDE_OPUS_4_6,
  OpenAIModelID.CLAUDE_HAIKU_5_5,
  OpenAIModelID.CLAUDE_HAIKU_4_5,
  OpenAIModelID.CLAUDE_SONNET_4_5,
  OpenAIModelID.CLAUDE_OPUS_4_5,
  OpenAIModelID.CLAUDE_OPUS_4_1,
  OpenAIModelID.KIMI_K3_1_PRO,
  OpenAIModelID.DEEPSEEK_V4_PRO,
  OpenAIModelID.DEEPSEEK_V4_FLASH,
  OpenAIModelID.DEEPSEEK_R1_0528,
  OpenAIModelID.DEEPSEEK_V3_1,
  OpenAIModelID.MISTRAL_MEDIUM_3_5,
  OpenAIModelID.MISTRAL_MEDIUM_2505,
  OpenAIModelID.MISTRAL_SMALL_2503,
  OpenAIModelID.MINISTRAL_3B,
  OpenAIModelID.LLAMA_4_SCOUT,
  OpenAIModelID.LLAMA_3_3_70B,
  // Globally disabled models (grok-*), kept for edit-order completeness.
  OpenAIModelID.GROK_4,
  OpenAIModelID.GROK_4_1_FAST_REASONING,
  OpenAIModelID.GROK_4_1_FAST_NON_REASONING,
  OpenAIModelID.GROK_3,
  OpenAIModelID.GROK_3_MINI,
];

/**
 * Zod schema mirroring OpenAIModel's important fields. Used to validate
 * config/models.json at module load so a malformed edit (e.g. modelType:'Omni',
 * sdk:'azure_openai', supportsVision:'true') fails fast with a clear error
 * instead of being silently cast through `as unknown as` and surfacing as
 * broken routing/UI at runtime. Optional fields stay optional; unknown extra
 * keys are stripped rather than rejected so adding a new field to the JSON
 * ahead of the type doesn't hard-fail.
 */
const openAIModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  maxLength: z.number(),
  tokenLimit: z.number(),
  temperature: z.number().optional(),
  stream: z.boolean().optional(),
  modelType: z.enum(['foundational', 'omni', 'reasoning', 'agent']).optional(),
  description: z.string().optional(),
  tagline: z.string().optional(),
  isRecommended: z.boolean().optional(),
  isDisabled: z.boolean().optional(),
  isAgent: z.boolean().optional(),
  isCustomAgent: z.boolean().optional(),
  isOrganizationAgent: z.boolean().optional(),
  agentId: z.string().optional(),
  agentVersion: z.string().optional(),
  foundryEndpoint: z.string().optional(),
  agentSource: z.string().optional(),
  provider: z
    .enum([
      'openai',
      'deepseek',
      'xai',
      'meta',
      'anthropic',
      'mistral',
      'moonshot',
    ])
    .optional(),
  knowledgeCutoffDate: z.string().optional(),
  sdk: z.enum(['azure-openai', 'openai', 'anthropic-foundry']).optional(),
  supportsTemperature: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
  supportsTools: z.boolean().optional(),
  supportsCodeInterpreter: z.boolean().optional(),
  supportsExtendedThinking: z.boolean().optional(),
  thinkingApi: z.enum(['adaptive', 'budget']).optional(),
  supportsForcedToolChoice: z.boolean().optional(),
  supportsResponsesApi: z.boolean().optional(),
  deploymentName: z.string().optional(),
  modelSource: z.string().optional(),
  isCustomSourceModel: z.boolean().optional(),
  // hostedIn, sourceLocation, deploymentModelVersion, deploymentModelName,
  // retiresAt, successorId and retirementByRegion are intentionally NOT in
  // this schema: they are
  // derived at runtime (live discovery / the byom sources route), never
  // authored in config/models.json (unknown keys are stripped, so an
  // accidental JSON entry is discarded rather than trusted).
  hosting: z.enum(['azure', 'external']).optional(),
  tier: z.enum(['featured', 'standard', 'legacy']).optional(),
  lifecycle: z
    .enum(['preview', 'ga', 'legacy', 'deprecated', 'retired'])
    .optional(),
  retirementDate: z.string().optional(),
  retirementReplacement: z.string().optional(),
  sizeClass: z.enum(['nano', 'mini', 'standard', 'large', 'xl']).optional(),
  pricing: z
    .object({
      inputPer1M: z.number(),
      outputPer1M: z.number(),
      cachedInputPer1M: z.number().optional(),
      confidence: z.enum(['list', 'serverless-legacy']).optional(),
      billing: z.enum(['azure-meter', 'marketplace']).optional(),
      alias: z.boolean().optional(),
    })
    .optional(),
  series: z.string().optional(),
  seriesLabel: z.string().optional(),
  versionLabel: z.string().optional(),
  variant: z.string().optional(),
  variantLabel: z.string().optional(),
  variantRank: z.number().optional(),
  subVariant: z.string().optional(),
  subVariantLabel: z.string().optional(),
  subVariantRank: z.number().optional(),
  defaultRank: z.number().optional(),
  reasoningEffort: z.enum(['minimal', 'low', 'medium', 'high']).optional(),
  supportsReasoningEffort: z.boolean().optional(),
  supportsMinimalReasoning: z.boolean().optional(),
  fallbackModelIds: z.array(z.string().min(1)).optional(),
  verbosity: z.enum(['low', 'medium', 'high']).optional(),
  supportsVerbosity: z.boolean().optional(),
  avoidSystemPrompt: z.boolean().optional(),
  usesResponsesAPI: z.boolean().optional(),
});

/**
 * Per-model baseline metadata, loaded from config/models.json. This is the
 * source of truth for KNOWN models' presentation + routing (display name,
 * context window, sdk, capability/tool flags, agentId). Azure discovery does
 * not return any of this — see docs/MODEL_DISCOVERY_DESIGN.md.
 *
 * Validated at load (instead of an unchecked `as unknown as` cast) so the
 * JSON's enum/union/flag fields are guaranteed well-formed. The runtime check
 * in createModelConfigs() additionally guarantees every OpenAIModelID has an
 * entry.
 */
const MODEL_METADATA: Record<string, OpenAIModel> = (() => {
  const parsed = z
    .record(z.string(), openAIModelSchema)
    .safeParse(modelMetadata.models);
  if (!parsed.success) {
    throw new Error(
      `[openai] Invalid config/models.json metadata: ${parsed.error.message}`,
    );
  }
  return parsed.data as Record<string, OpenAIModel>;
})();

/**
 * Top-level pricing provenance from config/models.json — the machine-readable
 * form of the `$pricing-note` prose, so UI disclosures cite the real as-of
 * date instead of a hand-copied one. Parsed separately from the models map so
 * a bad value here cannot masquerade as a model metadata error.
 */
const PRICING_PROVENANCE = (() => {
  const parsed = z
    .object({
      pricingAsOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      pricingAssumptionsVersion: z.string().min(1),
    })
    .safeParse(modelMetadata);
  if (!parsed.success) {
    throw new Error(
      `[openai] Invalid config/models.json pricing provenance: ${parsed.error.message}`,
    );
  }
  return parsed.data;
})();

/** ISO date the `pricing` rates were pulled (config/models.json pricingAsOf). */
export const PRICING_AS_OF: string = PRICING_PROVENANCE.pricingAsOf;

/** Identifier of the pricing pull, bumped alongside price refreshes. */
export const PRICING_ASSUMPTIONS_VERSION: string =
  PRICING_PROVENANCE.pricingAssumptionsVersion;

/**
 * Builds the model configuration map from config/models.json, keyed by
 * OpenAIModelID. Throws at module load if any known model id is missing its
 * metadata entry, so a bad edit fails fast rather than surfacing as an
 * undefined model at runtime.
 */
function createModelConfigs(): Record<OpenAIModelID, OpenAIModel> {
  const configs = {} as Record<OpenAIModelID, OpenAIModel>;
  const knownIds = new Set<string>(Object.values(OpenAIModelID));
  for (const id of Object.values(OpenAIModelID)) {
    const meta = MODEL_METADATA[id];
    if (!meta) {
      throw new Error(
        `[openai] Missing metadata for model "${id}" in config/models.json`,
      );
    }
    configs[id] = meta;
  }
  // Reverse direction: surface stale/orphaned metadata. A models.json key with
  // no matching OpenAIModelID is never used (configs is keyed by enum), which
  // usually means a typo or a model removed from the enum but not the JSON.
  for (const key of Object.keys(MODEL_METADATA)) {
    if (!knownIds.has(key)) {
      console.warn(
        `[openai] config/models.json has metadata for unknown model id "${key}" (not in OpenAIModelID); it will be ignored.`,
      );
    }
  }
  return configs;
}

export const OpenAIModels: Record<OpenAIModelID, OpenAIModel> =
  createModelConfigs();

/**
 * Hosting with its default applied. The single defaulting point: static-list
 * models and synthesized unknowns (both of which omit the field) resolve to
 * 'azure' here instead of every consumer re-implementing the fallback.
 */
export function getModelHosting(
  model: Pick<OpenAIModel, 'hosting'>,
): NonNullable<OpenAIModel['hosting']> {
  return model.hosting ?? 'azure';
}

/**
 * Whether a forced tool call may be sent to this model, with the default
 * applied: only an explicit `supportsForcedToolChoice: false` forbids it.
 *
 * @param model - The model's metadata.
 * @returns False for models that reject `tool_choice` `tool` / `any`.
 */
export function supportsForcedToolChoice(
  model: Pick<OpenAIModel, 'supportsForcedToolChoice'>,
): boolean {
  return model.supportsForcedToolChoice !== false;
}

/** Curation tier with its default applied (see getModelHosting). */
export function getModelTier(
  model: Pick<OpenAIModel, 'tier'>,
): NonNullable<OpenAIModel['tier']> {
  return model.tier ?? 'standard';
}

/** Emissions size class with its default applied (see getModelHosting). */
export function getModelSizeClass(
  model: Pick<OpenAIModel, 'sizeClass'>,
): NonNullable<OpenAIModel['sizeClass']> {
  return model.sizeClass ?? 'standard';
}

/**
 * Provenance of the model list served by /api/models, stored client-side so
 * the UI can adapt (suppress region/hosting chrome on static lists, note
 * partial results). Defined here rather than in the route file so client code
 * never imports from a server route module.
 *  - 'static'            — client-side static seed, before /api/models responds.
 *  - 'static-no-region'  — no regional accounts configured; static list served.
 *  - 'discovery'         — all applicable regions discovered.
 *  - 'discovery-partial' — home region discovered; a foreign region failed.
 *  - 'fallback'          — discovery errored server-side; static list.
 */
export type ModelListSource =
  | 'static'
  | 'static-no-region'
  | 'discovery'
  | 'discovery-partial'
  | 'fallback';

/**
 * Vision-capable model IDs, derived from the `supportsVision` metadata flag.
 *
 * Previously a hand-maintained enum; now built from config/models.json so vision
 * support has a single source of truth and discovered models can declare it via
 * metadata. Shape is a `{ id: id }` map (not an enum) so existing consumers that
 * call `Object.values(OpenAIVisionModelID)` or pass it to `checkIsModelValid`
 * keep working unchanged.
 */
export const OpenAIVisionModelID: Record<string, string> = Object.fromEntries(
  Object.values(OpenAIModels)
    .filter((model) => model.supportsVision)
    .map((model) => [model.id, model.id]),
);
// `OpenAIVisionModelID` is intentionally BOTH a value and a type under one name:
//   - the value (above) is the runtime `{ id: id }` map of vision-capable models,
//     derived from metadata so consumers can enumerate it at runtime.
//   - the type (below) is intentionally widened to `string` rather than a union
//     of those ids. The set is data-driven (discovered models can opt in via
//     metadata), so a narrow union would be wrong/stale; widening to `string`
//     keeps existing `as OpenAIVisionModelID` casts compiling without implying a
//     closed set. They share a name so those casts keep reading naturally.
// TypeScript allows a value and a type to share a name; the base ESLint
// no-redeclare rule doesn't model that, so it's disabled for this line only.
// eslint-disable-next-line no-redeclare
export type OpenAIVisionModelID = string;
