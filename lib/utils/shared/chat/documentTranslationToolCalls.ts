/**
 * The chat tool that translates an attached file as a whole
 * (lib/services/chat/tools/documentTranslationTool.ts), as the browser and
 * the server both name it: the synthetic server's id and label, the tool's
 * name, and the reading of its arguments and records.
 *
 * Also here: the Microsoft 365 twin of the tool (`files_translate`, which
 * translates a OneDrive or SharePoint file) as the consent card reads it,
 * and the one place a stored record's translation is replaced when its
 * batch job ends.
 *
 * Shared (client + server safe): types, plain data and pure functions only.
 */
import { M365_BUILTIN_SERVER_ID } from '@/lib/services/m365/tools/toolCatalog';

import {
  type ConversationEntry,
  type ToolCallRecord,
  isAssistantMessageGroup,
} from '@/types/chat';
import {
  type DocumentTranslationCardReference,
  type DocumentTranslationResultReference,
  isPendingTranslationReference,
} from '@/types/documentTranslation';

/** Id of the synthetic built-in server that carries the tool. */
export const DOCUMENT_TRANSLATION_SERVER_ID = 'builtin-translation';

/** The server's label: shown on the consent card and in the tool summary. */
export const DOCUMENT_TRANSLATION_SERVER_LABEL = 'Document translation';

/** The one tool the server lists. */
export const TRANSLATE_DOCUMENT_TOOL = 'translate_document';

/** What a `translate_document` call was asked to do, as far as it can be read. */
export interface TranslateDocumentArguments {
  /** The file's name, when the call named it. */
  filename?: string;
  /** The file's number in the tool's list, when the call gave a number. */
  fileNumber?: number;
  /**
   * The file's upload address, on a call that was held for approval: the
   * server writes it when it pauses the call (never the model), so the
   * resumed request finds the same file whatever its list looks like.
   */
  fileRef?: string;
  /** The target language as the model wrote it (a name or a code). */
  language?: string;
  /** The source language as the model wrote it, when it gave one. */
  sourceLanguage?: string;
}

/**
 * The argument a held `translate_document` call carries its file's upload
 * address in. Not part of the tool's schema: only the server writes it.
 */
export const TRANSLATE_DOCUMENT_FILE_REF_ARGUMENT = 'file_ref';

/** Longest upload address read from a held call. */
const FILE_REF_MAX_CHARS = 300;

/**
 * Longest file name shown to the model, in a tool definition or a result.
 * Real names are far shorter; the cap bounds what a hostile name can add
 * to every model round of a turn.
 */
export const MODEL_FILE_NAME_MAX_CHARS = 120;

/** Marks where the middle of an over-long name was cut. */
const NAME_ELLIPSIS = '...';

/** Longest extension (with its dot) kept at the end of a shortened name. */
const NAME_EXTENSION_MAX_CHARS = 12;

/**
 * A file name made safe to place in text the model reads (a tool
 * definition, a tool result).
 *
 * A name is DATA written by whoever named the file: the user, or for a
 * shared OneDrive or SharePoint file, somebody else. So that it cannot pass
 * for part of the text around it: control characters (line breaks
 * included) become spaces, quotation marks, backticks and this app's
 * stream-marker brackets are removed, runs of spaces collapse, and the
 * name is capped at MODEL_FILE_NAME_MAX_CHARS, keeping its extension.
 *
 * @param name - The file name as stored.
 * @returns The name to show the model; `file` when nothing is left of it.
 *   Never throws.
 *
 * @example
 * fileNameForModel('Q3 "final"\nreport.docx'); // 'Q3 final report.docx'
 */
export function fileNameForModel(name: string): string {
  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, ' ')
    .replace(/["`\u201C\u201D\u201E\u00AB\u00BB]|<<<|>>>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'file';
  if (cleaned.length <= MODEL_FILE_NAME_MAX_CHARS) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  const extension =
    dot > 0 && cleaned.length - dot <= NAME_EXTENSION_MAX_CHARS
      ? cleaned.slice(dot)
      : '';
  const kept =
    MODEL_FILE_NAME_MAX_CHARS - extension.length - NAME_ELLIPSIS.length;
  return `${cleaned.slice(0, kept).trimEnd()}${NAME_ELLIPSIS}${extension}`;
}

/** A whole number written as `2`, `"2"` or `"#2"`. */
const FILE_NUMBER = /^#?\s*(\d{1,3})$/;

/** A trimmed, non-empty string, or undefined for anything else. */
function textOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/**
 * A call's arguments as a plain record, whether they arrive parsed or as
 * JSON text. Null for anything that is not an object.
 */
function argumentRecord(args: unknown): Record<string, unknown> | null {
  let parsed: unknown = args;
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Reads the arguments of a `translate_document` call, loosely: the model
 * wrote them, so every field may be missing or of another type.
 *
 * @param args - The parsed arguments, or their JSON text (as a consent
 *   request and a tool-call record carry them).
 * @returns The fields that could be read; an empty object when none could.
 *   Never throws.
 *
 * @example
 * parseTranslateDocumentArguments('{"file":"report.docx","language":"French"}');
 * // { filename: 'report.docx', language: 'French' }
 * parseTranslateDocumentArguments({ file: 2, language: 'fr' });
 * // { fileNumber: 2, language: 'fr' }
 */
export function parseTranslateDocumentArguments(
  args: unknown,
): TranslateDocumentArguments {
  const input = argumentRecord(args);
  if (!input) return {};

  const result: TranslateDocumentArguments = {};
  const file = input.file;
  if (typeof file === 'number' && Number.isInteger(file) && file > 0) {
    result.fileNumber = file;
  } else {
    const name = textOf(file);
    const numbered = name ? FILE_NUMBER.exec(name) : null;
    if (numbered) result.fileNumber = Number(numbered[1]);
    else if (name) result.filename = name;
  }
  const language = textOf(input.language);
  if (language) result.language = language;
  const sourceLanguage = textOf(input.source_language);
  if (sourceLanguage) result.sourceLanguage = sourceLanguage;
  const fileRef = textOf(input[TRANSLATE_DOCUMENT_FILE_REF_ARGUMENT]);
  if (fileRef && fileRef.length <= FILE_REF_MAX_CHARS) {
    result.fileRef = fileRef;
  }
  return result;
}

/**
 * Whether a consent request or a tool-call record belongs to the
 * translation tool.
 *
 * @param serverId - The call's `server_id`.
 * @param toolName - The call's tool name.
 * @returns True only for `translate_document` on the built-in server.
 */
export function isTranslateDocumentCall(
  serverId: string | null | undefined,
  toolName: string | null | undefined,
): boolean {
  return (
    serverId === DOCUMENT_TRANSLATION_SERVER_ID &&
    toolName === TRANSLATE_DOCUMENT_TOOL
  );
}

/**
 * The translations a message's tool calls started or finished, for the
 * cards under the reply.
 *
 * @param calls - A message's tool-call records (`Message.toolCalls`).
 * @returns One reference per successful `translate_document` call, in call
 *   order; empty when there were none.
 */
export function documentTranslationsOf(
  calls: readonly ToolCallRecord[] | undefined,
): DocumentTranslationCardReference[] {
  return (calls ?? []).flatMap((call) =>
    call.document_translation ? [call.document_translation] : [],
  );
}

/**
 * The Microsoft 365 tool that translates a OneDrive or SharePoint file
 * (lib/services/m365/tools/filesTranslateTool.ts).
 */
export const FILES_TRANSLATE_TOOL = 'files_translate';

/**
 * Whether a consent request or a tool-call record belongs to the
 * Microsoft 365 file translation tool.
 *
 * @param serverId - The call's `server_id`.
 * @param toolName - The call's tool name.
 * @returns True only for `files_translate` on the Microsoft 365 server.
 */
export function isFilesTranslateCall(
  serverId: string | null | undefined,
  toolName: string | null | undefined,
): boolean {
  return (
    serverId === M365_BUILTIN_SERVER_ID && toolName === FILES_TRANSLATE_TOOL
  );
}

/**
 * Reads the arguments of a `files_translate` call for the consent card,
 * loosely. The file is named by `fileName` (the opaque `fileId` means
 * nothing to a person), so there is never a file number.
 *
 * @param args - The parsed arguments, or their JSON text.
 * @returns The file name and languages that could be read; an empty object
 *   when none could. Never throws.
 *
 * @example
 * parseFilesTranslateArguments(
 *   '{"fileId":"b!x/01ABC","fileName":"Budget.xlsx","language":"es"}',
 * );
 * // { filename: 'Budget.xlsx', language: 'es' }
 */
export function parseFilesTranslateArguments(
  args: unknown,
): TranslateDocumentArguments {
  const input = argumentRecord(args);
  if (!input) return {};
  const result: TranslateDocumentArguments = {};
  const filename = textOf(input.fileName);
  if (filename) result.filename = filename;
  const language = textOf(input.language);
  if (language) result.language = language;
  const sourceLanguage = textOf(input.source_language);
  if (sourceLanguage) result.sourceLanguage = sourceLanguage;
  return result;
}

/**
 * The line a tool summary shows the person for a translation that started
 * or finished. The sentence the model gets also tells it how to word its
 * reply, which is not for the person to read.
 *
 * @param started - The reference the tool's result carried.
 * @returns "Translated ..." for a finished file, "Started translating ..."
 *   for a batch job.
 */
export function describeStartedTranslation(
  started: DocumentTranslationResultReference,
): string {
  return isPendingTranslationReference(started)
    ? `Started translating "${started.originalFilename}" into ${started.targetLanguageName}`
    : `Translated "${started.originalFilename}" into ${started.targetLanguageName}`;
}

/**
 * Replaces the pending translation of one batch job in a conversation's
 * messages with what the job ended as (the finished reference, or the
 * failure), so a reload shows the outcome and the card does not poll again.
 *
 * Every version of a regenerated reply is searched, not only the one
 * shown. Only a PENDING reference is replaced: a job that already has an
 * outcome keeps it.
 *
 * @param messages - A conversation's entries (`Conversation.messages`).
 * @param jobId - The batch job whose outcome is known.
 * @param outcome - The reference to store in place of the pending one.
 * @returns The entries with the record replaced, or the SAME array when no
 *   pending record of that job was found (callers compare by identity).
 *
 * @example
 * const next = settleDocumentTranslation(conversation.messages, jobId, finished);
 * if (next !== conversation.messages) save({ messages: next });
 */
export function settleDocumentTranslation(
  messages: ConversationEntry[],
  jobId: string,
  outcome: DocumentTranslationCardReference,
): ConversationEntry[] {
  /** The records with the job's pending reference replaced, or the same array. */
  const settleCalls = (
    calls: ToolCallRecord[] | undefined,
  ): ToolCallRecord[] | undefined => {
    if (!calls) return calls;
    const isTarget = (call: ToolCallRecord): boolean =>
      !!call.document_translation &&
      call.document_translation.jobId === jobId &&
      isPendingTranslationReference(call.document_translation);
    return calls.some(isTarget)
      ? calls.map((call) =>
          isTarget(call) ? { ...call, document_translation: outcome } : call,
        )
      : calls;
  };

  let changed = false;
  const next = messages.map((entry) => {
    if (isAssistantMessageGroup(entry)) {
      let versionChanged = false;
      const versions = entry.versions.map((version) => {
        const toolCalls = settleCalls(version.toolCalls);
        if (toolCalls === version.toolCalls) return version;
        versionChanged = true;
        return { ...version, toolCalls };
      });
      if (!versionChanged) return entry;
      changed = true;
      return { ...entry, versions };
    }
    const toolCalls = settleCalls(entry.toolCalls);
    if (toolCalls === entry.toolCalls) return entry;
    changed = true;
    return { ...entry, toolCalls };
  });
  return changed ? next : messages;
}
