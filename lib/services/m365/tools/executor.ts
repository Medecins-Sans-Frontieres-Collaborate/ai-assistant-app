/**
 * In-process executor for the builtin Microsoft 365 toolset (fourth pass
 * B1/B2). The tool loop dispatches `builtin`-provenance servers here instead
 * of opening an MCP connection; everything else in the loop (naming,
 * consent, plan tracking, rounds, usage) is provider-agnostic.
 *
 * Auth: a delegated Graph token is minted per call with the tool's minimum
 * scope set (`getGraphAccessToken` via graphApi) — never persisted, never
 * client-relayed. Listing is consent-filtered: each distinct scope is
 * probed once per user (cached ~15 min) and tools missing any granted
 * scope are omitted, so the model never sees tools that can only fail.
 *
 * Failure posture: `callTool` NEVER throws — every failure returns an
 * isError result that becomes a TOOL_CALL_RECORD; Graph throttling (429)
 * maps to a retry-later message, never to a streamError.
 */
import { Session } from 'next-auth';
import { NextRequest } from 'next/server';

import {
  calendarCreateEvent,
  calendarGetSchedule,
  calendarListEvents,
} from '@/lib/services/m365/tools/calendarTools';
import {
  mailAwaitingMyReply,
  mailAwaitingTheirReply,
  mailCommitments,
  mailDeepSearch,
  mailDigest,
  mailThreadBrief,
} from '@/lib/services/m365/tools/mailCompositeTools';
import {
  mailAddDraftAttachment,
  mailCreateDraft,
  mailCreateReplyDraft,
  mailUpdateDraft,
} from '@/lib/services/m365/tools/mailDraftTools';
import {
  mailGetMessage,
  mailGetThread,
  mailSearch,
} from '@/lib/services/m365/tools/mailReadTools';
import {
  personLookup,
  personResolve,
} from '@/lib/services/m365/tools/peopleTools';
import {
  type ScopeProbeResult,
  probeScopes,
} from '@/lib/services/m365/tools/scopeProbe';
import {
  M365ToolInputError,
  asRecord,
  truncateText,
} from '@/lib/services/m365/tools/shared';
import { tasksCreate, tasksList } from '@/lib/services/m365/tools/tasksTools';
import {
  channelMessages,
  channelsList,
  chatsSearch,
  teamsList,
} from '@/lib/services/m365/tools/teamsTools';
import {
  M365ToolSpec,
  M365_TOOLSET_INSTRUCTIONS,
  M365_TOOL_SPECS,
} from '@/lib/services/m365/tools/toolCatalog';
import {
  type M365Group,
  M365_GROUPS,
  groupOfTool,
} from '@/lib/services/m365/tools/toolGroups';

import { sanitizeForLog } from '@/lib/utils/server/log/logSanitization';
import { describeStartedTranslation } from '@/lib/utils/shared/chat/documentTranslationToolCalls';

import type { DocumentTranslationResultReference } from '@/types/documentTranslation';

export interface M365ToolDefinitionLike {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/**
 * A policy/user-facing refusal whose message is already complete prose —
 * mapped VERBATIM into the tool result (no "request failed" prefix, no
 * 160-char clip), so flag reasons and configuration hints survive intact.
 */
export class M365ToolUserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'M365ToolUserFacingError';
  }
}

export interface M365ToolCallResult {
  /** Rendered result text (the tool loop truncates and records it). */
  resultText: string;
  isError: boolean;
  /**
   * A whole-file translation the call started or finished (files_translate).
   * Never shown to the model: the loop copies it onto the browser's
   * TOOL_CALL_RECORD, where the chat renders its card. Only on success.
   */
  documentTranslation?: DocumentTranslationResultReference;
}

/**
 * What a tool implementation may return instead of plain text, when the
 * browser needs more than the model does.
 */
export interface M365ToolOutput {
  /** The result text, exactly as a plain-string return would give it. */
  text: string;
  /** See {@link M365ToolCallResult.documentTranslation}. */
  documentTranslation?: DocumentTranslationResultReference;
}

export interface M365BuiltinExecutor {
  /** Consent-filtered tool listing (probe cached per user). */
  listTools(): Promise<M365ToolDefinitionLike[]>;
  /** Executes one tool. Never throws; failures are isError results. */
  callTool(
    toolName: string,
    args: unknown,
    callContext?: { emitActivity?: (detail: string) => void },
  ): Promise<M365ToolCallResult>;
  /** Connector-instructions text for the system addendum. */
  readonly instructions: string;
  /** The listing follows the opened groups; list again before every round. */
  readonly dynamicTools?: boolean;
  /** Every tool the user's consent allows, whichever groups are open. */
  listAvailableTools?(): Promise<M365ToolDefinitionLike[]>;
  /**
   * The groups that have no usable tool only because a permission could
   * not be verified just now (see {@link classifyToolAvailability}).
   */
  listUncheckedGroups?(): Promise<M365Group[]>;
  /**
   * The line the browser's tool summary shows for a result, when it should
   * differ from the model's text (same hook as BuiltinExecutor.recordOutput).
   */
  recordOutput?(
    toolName: string,
    args: unknown,
    result: M365ToolCallResult,
  ): string;
}

export interface CreateM365ToolExecutorOptions {
  /**
   * Per-key daily budget hook — receives the tool's budgetKey (or the
   * generic feature.m365.toolCallsPerDay); false means the limit is
   * exhausted and the call returns a friendly isError result.
   */
  consumeBudget?: (limitKey: string) => Promise<boolean>;
  /** Mail-screen override ids from the request payload (explicit UI action). */
  screenOverrideIds?: string[];
  /** Shared mailbox addresses the user configured (fifth pass tier 3). */
  sharedMailboxes?: string[];
  /**
   * The groups opened so far in this turn (toolGroups.ts). When given, only
   * their tools are listed and the toolset rules travel with the opening
   * instead of the system prompt. Absent: every consented tool is listed.
   */
  openedGroups?: ReadonlySet<M365Group>;
}

/** Per-call context threaded to tool implementations. */
export interface M365ToolExecutionContext {
  /** Streams an AGENT_ACTIVITY progress line ("scanning 214 messages…"). */
  emitActivity?: (detail: string) => void;
  screenOverrideIds: ReadonlySet<string>;
  sharedMailboxes: readonly string[];
}

export function specByName(name: string): M365ToolSpec | undefined {
  return M365_TOOL_SPECS.find((spec) => spec.name === name);
}

type ToolImplementation = (
  req: NextRequest,
  session: Session,
  args: Record<string, unknown>,
  ctx: M365ToolExecutionContext,
) => Promise<string | M365ToolOutput>;

const TOOL_IMPLEMENTATIONS: Record<string, ToolImplementation> = {
  calendar_list_events: calendarListEvents,
  calendar_get_schedule: calendarGetSchedule,
  calendar_create_event: calendarCreateEvent,
  person_resolve: personResolve,
  person_lookup: personLookup,
  tasks_list: tasksList,
  tasks_create: tasksCreate,
  chats_search: chatsSearch,
  teams_list: teamsList,
  channels_list: channelsList,
  channel_messages: channelMessages,
  mail_search: mailSearch,
  mail_get_message: mailGetMessage,
  mail_get_thread: mailGetThread,
  mail_create_draft: mailCreateDraft,
  mail_create_reply_draft: mailCreateReplyDraft,
  mail_update_draft: mailUpdateDraft,
  mail_add_draft_attachment: mailAddDraftAttachment,
  mail_deep_search: mailDeepSearch,
  mail_awaiting_my_reply: mailAwaitingMyReply,
  mail_awaiting_their_reply: mailAwaitingTheirReply,
  mail_digest: mailDigest,
  mail_thread_brief: mailThreadBrief,
  mail_commitments: mailCommitments,
  // Loaded on first use: these reach the Graph client, the digest
  // collectors and the document text extractors, none of which a chat
  // turn that never calls them should have to load.
  comms_triage: async (...call) =>
    (await import('@/lib/services/m365/triage/commsTriage')).commsTriage(
      ...call,
    ),
  files_search: async (req, session, args) =>
    (await import('@/lib/services/m365/tools/filesTools')).filesSearch(
      req,
      session,
      args,
    ),
  files_read: async (req, session, args) =>
    (await import('@/lib/services/m365/tools/filesTools')).filesRead(
      req,
      session,
      args,
    ),
  // Also loads the document translation service.
  files_translate: async (req, session, args) =>
    (
      await import('@/lib/services/m365/tools/filesTranslateTool')
    ).filesTranslate(req, session, args),
  meetings_find: async (req, session, args) =>
    (await import('@/lib/services/m365/tools/meetingTools')).meetingsFind(
      req,
      session,
      args,
    ),
  meetings_transcript: async (req, session, args) =>
    (await import('@/lib/services/m365/tools/meetingTools')).meetingsTranscript(
      req,
      session,
      args,
    ),
};

/**
 * The names that have an implementation. Exposed so a test can hold the
 * catalog and this map to each other: a catalog tool without an
 * implementation is listed to the model and then fails when called.
 */
export const M365_IMPLEMENTED_TOOL_NAMES: readonly string[] =
  Object.keys(TOOL_IMPLEMENTATIONS);

const BUDGET_MESSAGE =
  'Daily Microsoft 365 tool limit reached — try again tomorrow.';
const THROTTLE_MESSAGE =
  'Microsoft 365 is throttling requests — try again in a minute.';

/**
 * Pre-dispatch shape check straight off the catalog inputSchema: required
 * keys present, declared primitive/array types sane. Tool implementations
 * do the semantic validation (date formats, email shapes) themselves.
 */
function validateArgsAgainstSpec(
  spec: M365ToolSpec,
  args: Record<string, unknown>,
): string | null {
  const required = (spec.inputSchema.required as string[] | undefined) ?? [];
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) {
      return `Missing required argument: ${key}`;
    }
  }
  const properties =
    (spec.inputSchema.properties as
      | Record<string, { type?: string }>
      | undefined) ?? {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const expected = properties[key]?.type;
    if (!expected) continue;
    const valid =
      expected === 'array'
        ? Array.isArray(value)
        : expected === 'number'
          ? typeof value === 'number' && Number.isFinite(value)
          : typeof value === expected;
    if (!valid) {
      return `Argument ${key} must be a ${expected}`;
    }
  }
  return null;
}

/**
 * Maps any thrown failure to concise user-readable text. M365Error is
 * detected structurally (name + kind) — a static graphApi import here would
 * drag next-auth into every consumer of the executor module graph.
 */
function mapFailureToText(error: unknown): string {
  if (error instanceof M365ToolInputError) {
    return `Invalid arguments: ${error.message}`;
  }
  if (error instanceof M365ToolUserFacingError) {
    return truncateText(error.message, 600);
  }
  const err = error as { name?: string; kind?: string; message?: string };
  const message = typeof err?.message === 'string' ? err.message : '';
  // graphFetch collapses HTTP status into the message — 429 bodies surface
  // as '429' / 'throttled' / 'TooManyRequests' text, so match on those.
  if (/429|throttl|TooManyRequests/i.test(message)) {
    return THROTTLE_MESSAGE;
  }
  if (err?.name === 'M365Error') {
    switch (err.kind) {
      case 'not_connected':
        return 'Microsoft 365 is not connected for this account.';
      case 'consent_missing':
        return 'Your organization has not granted access for this Microsoft 365 capability.';
      case 'not_found':
        return 'The requested Microsoft 365 item was not found.';
      case 'forbidden':
        return 'Access to this Microsoft 365 resource was denied.';
      default:
        break;
    }
  }
  return message
    ? `Microsoft 365 request failed: ${truncateText(message, 160)}`
    : 'Microsoft 365 request failed — please try again.';
}

/** Which catalog tools a user can use, and which could not be settled. */
export interface M365ToolAvailability {
  /** Tools whose every scope is granted (and whose `needsTool` is too). */
  available: M365ToolSpec[];
  /**
   * Groups without any available tool, of which at least one tool is held
   * back only by scopes that could not be verified: no scope it needs was
   * refused. Such a group may well be usable; "not granted" would be a
   * guess.
   */
  uncheckedGroups: M365Group[];
}

/**
 * Sorts the catalog by what a consent probe learned. This is the one place
 * that decides whether a tool is listed.
 *
 * A tool is available when every scope it needs is granted and the tool it
 * names in `needsTool`, if any, is available. It is unchecked when it is
 * not available but nothing it needs was refused: every scope is granted
 * or unverified, and so is its `needsTool`.
 *
 * @param specs - The catalog (a `needsTool` must name an earlier or later
 *   entry; one level of dependency is resolved).
 * @param probe - The granted and the unverified scopes.
 * @returns The available tools in catalog order, and the unchecked groups
 *   in list order.
 */
export function classifyToolAvailability(
  specs: readonly M365ToolSpec[],
  probe: ScopeProbeResult,
): M365ToolAvailability {
  const byName = new Map(specs.map((spec) => [spec.name, spec]));
  const scopesGranted = (spec: M365ToolSpec): boolean =>
    spec.scopes.every((scope) => probe.granted.has(scope));
  const nothingRefused = (spec: M365ToolSpec): boolean =>
    spec.scopes.every(
      (scope) => probe.granted.has(scope) || probe.unverified.has(scope),
    );
  /** `check` holds for the tool and for the tool it cannot do without. */
  const withNeededTool = (
    spec: M365ToolSpec,
    check: (candidate: M365ToolSpec) => boolean,
  ): boolean => {
    if (!check(spec)) return false;
    if (!spec.needsTool) return true;
    const needed = byName.get(spec.needsTool);
    return needed !== undefined && check(needed);
  };

  const available = specs.filter((spec) => withNeededTool(spec, scopesGranted));
  const usableGroups = new Set(available.map((spec) => groupOfTool(spec.name)));
  const uncheckedGroups = new Set(
    specs
      .filter((spec) => withNeededTool(spec, nothingRefused))
      .map((spec) => groupOfTool(spec.name))
      .filter((group) => !usableGroups.has(group)),
  );
  return {
    available,
    uncheckedGroups: M365_GROUPS.filter((group) => uncheckedGroups.has(group)),
  };
}

export function createM365ToolExecutor(
  req: NextRequest,
  session: Session,
  options: CreateM365ToolExecutorOptions = {},
): M365BuiltinExecutor {
  const { openedGroups } = options;
  const availability = async (): Promise<M365ToolAvailability> => {
    try {
      return classifyToolAvailability(
        M365_TOOL_SPECS,
        await probeScopes(req, session),
      );
    } catch {
      // Probe failure ⇒ empty listing; the loop reports the server label
      // unavailable rather than exposing tools that can only fail.
      return { available: [], uncheckedGroups: [] };
    }
  };
  const listAvailableTools = async (): Promise<M365ToolDefinitionLike[]> =>
    (await availability()).available.map((spec) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
    }));

  return {
    instructions: openedGroups ? '' : M365_TOOLSET_INSTRUCTIONS,
    ...(openedGroups && { dynamicTools: true }),
    listAvailableTools,
    listUncheckedGroups: async () => (await availability()).uncheckedGroups,

    // A started translation is summarised in plain words for the person;
    // the model's text also tells it how to word its reply.
    recordOutput(_toolName, _args, result): string {
      return result.isError || !result.documentTranslation
        ? result.resultText
        : describeStartedTranslation(result.documentTranslation);
    },

    async listTools(): Promise<M365ToolDefinitionLike[]> {
      if (openedGroups?.size === 0) return [];
      const available = await listAvailableTools();
      if (!openedGroups) return available;
      return available.filter((tool) =>
        openedGroups.has(groupOfTool(tool.name)),
      );
    },

    async callTool(
      toolName: string,
      args: unknown,
      callContext: { emitActivity?: (detail: string) => void } = {},
    ): Promise<M365ToolCallResult> {
      const spec = specByName(toolName);
      if (!spec) {
        return { resultText: `Unknown tool: ${toolName}`, isError: true };
      }

      let record: Record<string, unknown>;
      try {
        record = asRecord(args);
      } catch (error) {
        return { resultText: mapFailureToText(error), isError: true };
      }
      const shapeError = validateArgsAgainstSpec(spec, record);
      if (shapeError) {
        return {
          resultText: `Invalid arguments: ${shapeError}`,
          isError: true,
        };
      }

      try {
        const budgetKey = spec.budgetKey ?? 'feature.m365.toolCallsPerDay';
        if (
          options.consumeBudget &&
          !(await options.consumeBudget(budgetKey))
        ) {
          return { resultText: BUDGET_MESSAGE, isError: true };
        }
        const ctx: M365ToolExecutionContext = {
          ...(callContext.emitActivity && {
            emitActivity: callContext.emitActivity,
          }),
          screenOverrideIds: new Set(options.screenOverrideIds ?? []),
          sharedMailboxes: options.sharedMailboxes ?? [],
        };
        const output = await TOOL_IMPLEMENTATIONS[toolName](
          req,
          session,
          record,
          ctx,
        );
        // Most tools return their text; a few return what the browser
        // needs beside it (M365ToolOutput).
        if (typeof output === 'string') {
          return { resultText: output, isError: false };
        }
        return {
          resultText: output.text,
          isError: false,
          ...(output.documentTranslation && {
            documentTranslation: output.documentTranslation,
          }),
        };
      } catch (error) {
        // A wrong argument is the model's to fix and is reported to it; any
        // other failure is ours to see. Tool name, error kind and a short
        // message only: never arguments or results.
        if (!(error instanceof M365ToolInputError)) {
          const failure = error as { name?: string; kind?: string };
          console.warn(
            `[m365-tools] ${toolName} failed:`,
            sanitizeForLog(
              `${failure?.name ?? 'Error'}${failure?.kind ? `/${failure.kind}` : ''}: ${
                error instanceof Error ? error.message.slice(0, 200) : ''
              }`,
            ),
          );
        }
        return { resultText: mapFailureToText(error), isError: true };
      }
    },
  };
}
