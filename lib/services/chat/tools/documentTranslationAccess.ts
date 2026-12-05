/**
 * Whether a turn can offer the `translate_document` chat tool, and for
 * which files. ONE gate, read by everything that must agree about it: the
 * handler that lists the tool (StandardChatHandler) and the pre-model tool
 * router that is told the tool exists, or is asked whether the turn wants
 * it (ToolRouterEnricher). documentTranslationOffer is the rule; the
 * handler's yes/no (documentTranslationToolAvailable) and the router's
 * hint (documentTranslationRouterHint) are both read off it.
 *
 * The gate is derived on the server from the chat context alone. The
 * browser cannot ask for the tool by name: a `builtin-translation` entry
 * in the request's MCP entries builds no server (it is dropped like every
 * unknown id), and the tool still needs a translatable file in reach.
 *
 * What the browser's MCP entries do decide is whether the router is asked
 * first. The shared condition (toolServerLeavesResponsesPath) reads the
 * entries as sent, before they are resolved, so a request with any entry
 * counts as being on the tool loop already, also when that entry later
 * resolves to no server (an unknown id, a connector an admin revoked). On
 * an Azure Responses-API model such a request gets the tool listed
 * ('always') for a file in reach, without the router's answer. The native
 * code interpreter and the other built-in tool gates read the same
 * condition, so they agree about that turn.
 *
 * Kept free of the translation service's imports (storage, the
 * Translator) on purpose, so the router can read the gate cheaply.
 */
import {
  interpreterRequested,
  nativeInterpreterCapable,
} from '@/lib/services/chat/enrichers/interpreterCapability';
import { shouldExecuteAsAgent } from '@/lib/services/chat/pipeline/ChatContext';
import type { ChatContext } from '@/lib/services/chat/pipeline/ChatContext';
import {
  builtinToolsRunnable,
  toolServerLeavesResponsesPath,
} from '@/lib/services/chat/processors/attachmentAccess';

import {
  DOCUMENT_TRANSLATION_SERVER_ID,
  TRANSLATE_DOCUMENT_TOOL,
  fileNameForModel,
  parseTranslateDocumentArguments,
} from '@/lib/utils/shared/chat/documentTranslationToolCalls';
import { uploadSource } from '@/lib/utils/shared/documents/documentSource';

import type { Message, ToolRouterRequest } from '@/types/chat';
import { InterpreterMode } from '@/types/interpreterMode';

import { isDocumentTranslatableFile } from '@/lib/constants/fileTypes';

/**
 * Most files the tool names in one turn. Each one costs a line of the tool
 * definition on every model call of the turn, so the list is kept short;
 * the newest attachments come first and are the ones kept.
 */
export const MAX_TRANSLATION_CANDIDATES = 8;

/**
 * How far back a file may have arrived for the tool to be offered, counted
 * in user messages: the current message and the follow-ups right after it
 * ("now put it in French"). Past that the tool is withdrawn, so a long
 * conversation that once held a spreadsheet does not carry the tool's
 * definition on every later turn. The person attaches the file again (or
 * uses the translation dialog) to translate it then.
 */
export const TRANSLATION_FILE_RECENT_USER_MESSAGES = 3;

/** A file the tool can translate this turn. */
export interface TranslatableAttachment {
  /** Its 1-based place in the tool's list; how the model may refer to it. */
  number: number;
  /** The name the person knows it by, with its extension. */
  filename: string;
  /** Its upload address, `/api/file/<id>.<ext>`. */
  url: string;
}

/** The parts of the context the candidate list is read from. */
export type TranslationCandidateSource = Pick<
  ChatContext,
  'messages' | 'activeFiles'
>;

/**
 * The recent part of a conversation: everything from the
 * TRANSLATION_FILE_RECENT_USER_MESSAGES-th newest user message to the end
 * (the whole conversation when it has fewer user messages than that).
 */
function recentMessages(messages: Message[]): Message[] {
  let userMessagesSeen = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role !== 'user') continue;
    userMessagesSeen += 1;
    if (userMessagesSeen === TRANSLATION_FILE_RECENT_USER_MESSAGES) {
      return messages.slice(index);
    }
  }
  return messages;
}

/** A file as a message names it: its address and, when sent, its name. */
interface FoundFile {
  url: string;
  filename: string;
}

/** The files a user message attached, in the order it lists them. */
function attachedFiles(message: Message): FoundFile[] {
  if (message.role !== 'user' || !Array.isArray(message.content)) return [];
  return message.content.flatMap((part) =>
    part.type === 'file_url'
      ? [
          {
            url: part.url,
            filename: part.originalFilename || nameFromUrl(part.url),
          },
        ]
      : [],
  );
}

/** The addresses of the files an assistant message's tool calls generated. */
function generatedFileUrls(message: Message): string[] {
  if (message.role !== 'assistant') return [];
  return (message.toolCalls ?? []).flatMap((call) =>
    (call.generated_files ?? []).map((file) => file.url),
  );
}

/** The last path segment of an address, for a file sent without a name. */
function nameFromUrl(url: string): string {
  return url.split('/').pop() ?? url;
}

/**
 * The files in reach of this turn that can be translated as whole files,
 * each once: those of the newest RECENT user message with files, then the
 * conversation's active files that arrived recently.
 *
 * "Recent" is the last TRANSLATION_FILE_RECENT_USER_MESSAGES user messages
 * and the replies between them. A file arrived there when a user message
 * of that span attached it, or a reply of that span generated it (so
 * "write the report as a Word file", then "now in French", works). An
 * active file from further back is not in reach: it stays in the
 * conversation, but it does not keep the tool listed on every later turn.
 *
 * A file counts when its name passes the translatable-format check
 * (isDocumentTranslatableFile) and its address is one of the person's own
 * uploads, the only thing the tool can read back.
 *
 * @param source - The turn's messages and active files.
 * @returns At most MAX_TRANSLATION_CANDIDATES files, numbered from 1.
 *   Empty when nothing in reach is translatable. The numbers hold for THIS
 *   request only: a later request (a resume after an approval pause
 *   included) may list other files or another order, which is why a held
 *   call names its file by address, not by number (heldTranslationFileRefs).
 */
export function translatableAttachments(
  source: TranslationCandidateSource,
): TranslatableAttachment[] {
  const recent = recentMessages(source.messages ?? []);
  const found: FoundFile[] = [];
  // The newest message with files leads the list: it is what "this file"
  // means.
  for (let index = recent.length - 1; index >= 0; index--) {
    const attached = attachedFiles(recent[index]);
    if (attached.length === 0) continue;
    found.push(...attached);
    break;
  }
  const arrivedRecently = new Set<string>(
    recent.flatMap((message) => [
      ...attachedFiles(message).map((file) => file.url),
      ...generatedFileUrls(message),
    ]),
  );
  for (const file of source.activeFiles ?? []) {
    if (!arrivedRecently.has(file.url)) continue;
    found.push({
      url: file.url,
      filename: file.originalFilename || nameFromUrl(file.url),
    });
  }

  const seen = new Set<string>();
  const candidates: TranslatableAttachment[] = [];
  for (const file of found) {
    if (candidates.length >= MAX_TRANSLATION_CANDIDATES) break;
    if (seen.has(file.url)) continue;
    seen.add(file.url);
    if (!isDocumentTranslatableFile(file.filename)) continue;
    if (!uploadSource(file.url)) continue;
    candidates.push({ ...file, number: candidates.length + 1 });
  }
  return candidates;
}

/**
 * The upload addresses of the translations this request resumes: every
 * `translate_document` call that was held for approval carries its file's
 * address (the server wrote it when it paused the call).
 *
 * The pending calls are echoed by the browser, so an address here is a
 * request, not a proof: it is only ever read back from the signed-in
 * person's own uploads.
 *
 * @param pendingCalls - The request's pending tool calls, if any.
 * @returns The addresses, each once, in call order; only well-formed
 *   upload addresses. Empty when the request resumes no translation.
 */
export function heldTranslationFileRefs(
  pendingCalls: ChatContext['mcpPendingToolCalls'],
): string[] {
  const refs = new Set<string>();
  for (const call of pendingCalls ?? []) {
    if (
      call.serverId !== DOCUMENT_TRANSLATION_SERVER_ID ||
      call.toolName !== TRANSLATE_DOCUMENT_TOOL
    ) {
      continue;
    }
    const { fileRef } = parseTranslateDocumentArguments(call.argumentsJson);
    if (fileRef && uploadSource(fileRef)) refs.add(fileRef);
  }
  return [...refs];
}

/**
 * How a turn stands towards the `translate_document` tool:
 *  - 'never': the tool is not listed, whatever the user asks;
 *  - 'always': the tool is listed, as one more tool the model may use;
 *  - 'on-request': listing it would move the turn off the Responses path,
 *    so it is listed only when the pre-model router finds that the turn
 *    asks for a whole-file translation
 *    (ChatContext.documentTranslationRequested).
 */
export type DocumentTranslationOffer = 'never' | 'always' | 'on-request';

/**
 * The rule for the `translate_document` tool on this turn.
 *
 * 'never' when any of these holds:
 *  - the model or the turn cannot run built-in tools (builtinToolsRunnable:
 *    not streaming, no tool calling, a custom-source model);
 *  - the turn is a structured extraction (`context.extraction`): the
 *    handler answers it with one JSON call and lists no tool at all;
 *  - the turn is handed to a Foundry agent, not the standard handler (a
 *    request that resumes a held call never is: shouldExecuteAsAgent);
 *  - no file in reach is translatable (translatableAttachments) and the
 *    request resumes no held translation.
 *
 * 'always' when the request resumes a translation that was held for
 * approval (heldTranslationFileRefs), on every model: an approved call
 * must find its tool even when the message window has moved on, and that
 * turn is on the tool loop already. Otherwise 'always' when a translatable
 * file is in reach and listing the tool moves nothing: a model that is not
 * on the Responses path, or a turn the browser sent connectors for
 * (toolServerLeavesResponsesPath is false).
 *
 * 'on-request' for what is left: a translatable file in reach on an Azure
 * Responses-API model with no connector, the native code interpreter turn
 * included. Listing the tool there costs the turn its reasoning summaries,
 * its deployment fallback and its code interpreter, so the router decides
 * per turn. Two such turns stay 'never' because there is nothing to ask:
 * one the person forced to run code (InterpreterMode.ALWAYS on a native
 * interpreter turn: their choice of tool stands), and one whose last
 * message is not the user's (a resumed tool-loop round).
 *
 * @param context - The chat context, at any stage after content analysis.
 * @returns The offer. Pure: no I/O; the same answer at every stage.
 */
export function documentTranslationOffer(
  context: ChatContext,
): DocumentTranslationOffer {
  if (!builtinToolsRunnable(context)) return 'never';
  if (context.extraction) return 'never';
  if (context.executionStrategy === 'agent' || shouldExecuteAsAgent(context)) {
    return 'never';
  }
  if (heldTranslationFileRefs(context.mcpPendingToolCalls).length > 0) {
    return 'always';
  }
  if (translatableAttachments(context).length === 0) return 'never';
  if (!toolServerLeavesResponsesPath(context)) return 'always';

  const codeRunForced =
    context.interpreterMode === InterpreterMode.ALWAYS &&
    nativeInterpreterCapable(context) &&
    interpreterRequested(context);
  if (codeRunForced) return 'never';
  const messages = context.messages ?? [];
  if (messages[messages.length - 1]?.role !== 'user') return 'never';
  return 'on-request';
}

/**
 * Whether this turn offers the `translate_document` tool: the handler's
 * reading of documentTranslationOffer.
 *
 * True when the offer is 'always', or when it is 'on-request' and the
 * pre-model router found that the turn asks for a whole-file translation
 * (`context.documentTranslationRequested === true`). An 'on-request' turn
 * with no decision (the router has not run yet, or its call failed) reads
 * as false: the turn stays on the Responses path.
 *
 * @param context - The chat context, at any stage after content analysis.
 *   Before ToolRouterEnricher has run, an 'on-request' turn answers false.
 * @returns Whether the tool is listed this turn. Pure: no I/O.
 */
export function documentTranslationToolAvailable(
  context: ChatContext,
): boolean {
  const offer = documentTranslationOffer(context);
  if (offer === 'on-request') {
    return context.documentTranslationRequested === true;
  }
  return offer === 'always';
}

/** What the pre-model router is told about the tool on this turn. */
export type DocumentTranslationRouterHint = Pick<
  ToolRouterRequest,
  'hasDocumentTranslationTool' | 'documentTranslationCandidates'
>;

/**
 * The router's reading of documentTranslationOffer, so the router is never
 * told about a tool the model will not have, and is asked about the tool
 * exactly on the turns where its answer decides the listing.
 *
 * @param context - The chat context of the turn being routed.
 * @returns `hasDocumentTranslationTool` is true only for 'always'. For
 *   'on-request' the hint also carries `documentTranslationCandidates`:
 *   the names of the translatable files in reach, made safe for a prompt
 *   (fileNameForModel). For 'never' it carries no names, so the router
 *   prompt does not mention translation tools at all. Pure: no I/O.
 *
 * @example
 * // gpt-5.2, no connector, report.docx attached to the current message
 * documentTranslationRouterHint(context);
 * // { hasDocumentTranslationTool: false,
 * //   documentTranslationCandidates: ['report.docx'] }
 */
export function documentTranslationRouterHint(
  context: ChatContext,
): DocumentTranslationRouterHint {
  const offer = documentTranslationOffer(context);
  if (offer === 'always') return { hasDocumentTranslationTool: true };
  if (offer === 'never') return { hasDocumentTranslationTool: false };
  return {
    hasDocumentTranslationTool: false,
    documentTranslationCandidates: translatableAttachments(context).map(
      (file) => fileNameForModel(file.filename),
    ),
  };
}
