/**
 * The files_translate tool: translates ONE OneDrive or SharePoint file as a
 * whole file, keeping its layout, with the same service that translates an
 * attached file (`translate_document`) and the translation dialog.
 *
 * WHAT IT READS AND WRITES. The file is read through the user's own
 * delegated access, exactly like files_read. The translation is kept in
 * the app (the user's translation storage), not in Microsoft 365: nothing
 * is created or changed there. The reference keeps the file's folder
 * (`m365Source`), so the card under the reply can offer "save next to
 * original" as an explicit action of the user.
 *
 * WHAT COMES BACK. The model gets a short sentence. The browser gets the
 * translation's reference on the tool-call record and renders the card
 * from it. A PDF or a presentation returns as soon as its batch job is
 * submitted; the card follows the job.
 *
 * WHAT THE USER CONFIRMED. The consent card names the file by the
 * `fileName` the model wrote, while the file that is read is the one
 * `fileId` points at. So the name is checked against the file's real name
 * before anything is translated or charged: a call whose name is not the
 * file's is refused, and the model has to ask again under the right name.
 *
 * ALLOWANCES. The Microsoft 365 daily tool budget is charged by the
 * executor like any other tool. The translation allowances (jobs per day,
 * and pages per day for a PDF or a presentation) are the service's: when a
 * translation does not start, what was reserved has been given back.
 *
 * Kept apart from filesTools.ts because it loads the translation service,
 * which a turn that only searches or reads files should not have to load.
 */
import { Session } from 'next-auth';
import { NextRequest } from 'next/server';

import {
  resolveTranslationLanguageArgument,
  translateFileForChat,
} from '@/lib/services/chat/tools/documentTranslationTool';
import {
  M365ImportError,
  fetchDriveItemBuffer,
} from '@/lib/services/m365/m365ImportService';
import {
  type M365ToolOutput,
  M365ToolUserFacingError,
} from '@/lib/services/m365/tools/executor';
import { parseFileId } from '@/lib/services/m365/tools/filesTools';
import {
  M365ToolInputError,
  optionalString,
  requireString,
} from '@/lib/services/m365/tools/shared';

import { fileNameForModel } from '@/lib/utils/shared/chat/documentTranslationToolCalls';

import { MAX_DOCUMENT_SIZE } from '@/types/documentTranslation';

const BYTES_PER_MEGABYTE = 1024 * 1024;

/**
 * Whether the name a call gave is the file's real name. Compared as the
 * model is shown names (fileNameForModel), case ignored: that is the form
 * it copies from a files_search result.
 */
function isSameFileName(given: string, actual: string): boolean {
  return (
    fileNameForModel(given).toLowerCase() ===
    fileNameForModel(actual).toLowerCase()
  );
}

/**
 * The files_translate tool.
 *
 * @param req - The chat request; carries the user's delegated Graph access.
 * @param session - The signed-in person: storage region and allowances.
 * @param args.fileId - The id files_search returned (required).
 * @param args.language - Target language, an English name or a code
 *   (required).
 * @param args.source_language - Source language, when the user stated it.
 * @param args.fileName - The name the consent card showed the user. Never
 *   used as the file's name (that comes from Microsoft Graph), but it must
 *   BE the file's name: a call that names another file is refused.
 * @returns The sentence for the model and the translation's reference
 *   (finished, or pending for a PDF or a presentation).
 * @throws M365ToolInputError for a bad id, a missing or unknown language,
 *   a folder, a file over the translation size limit, or a `fileName` that
 *   is not the name of the file `fileId` points at: the model can fix
 *   these or pass them on.
 * @throws M365ToolUserFacingError when the translation did not start
 *   (unsupported format, a daily allowance used up, the service failing);
 *   its message is complete prose for the model to pass on.
 * @throws M365Error when Microsoft Graph refuses the read (not connected,
 *   consent missing, not found, forbidden); the executor words it.
 */
export async function filesTranslate(
  req: NextRequest,
  session: Session,
  args: Record<string, unknown>,
): Promise<M365ToolOutput> {
  const startedAt = Date.now();
  const target = parseFileId(requireString(args, 'fileId'));

  // Languages first: a call that cannot run must not download anything.
  const targetLanguage = resolveTranslationLanguageArgument(
    requireString(args, 'language'),
    'target',
  );
  if ('problem' in targetLanguage) {
    throw new M365ToolInputError(targetLanguage.problem);
  }
  const sourceLabel = optionalString(args, 'source_language');
  const sourceLanguage = sourceLabel
    ? resolveTranslationLanguageArgument(sourceLabel, 'source')
    : undefined;
  if (sourceLanguage && 'problem' in sourceLanguage) {
    throw new M365ToolInputError(sourceLanguage.problem);
  }

  let file;
  try {
    file = await fetchDriveItemBuffer(req, target, {
      maxBytes: MAX_DOCUMENT_SIZE,
    });
  } catch (error) {
    if (error instanceof M365ImportError) {
      throw new M365ToolInputError(
        error.code === 'M365_IS_FOLDER'
          ? 'That is a folder, not a file.'
          : `That file is larger than the ${MAX_DOCUMENT_SIZE / BYTES_PER_MEGABYTE} MB limit for file translation.`,
      );
    }
    throw error;
  }

  // The user confirmed a card that named a file. If that is not this file,
  // nothing they agreed to is about to happen: stop before any charge.
  const confirmedName = optionalString(args, 'fileName');
  if (confirmedName && !isSameFileName(confirmedName, file.name)) {
    throw new M365ToolInputError(
      `The file with that id is named "${fileNameForModel(file.name)}", not "${fileNameForModel(confirmedName)}", so the user confirmed another file. Nothing was translated. Call again with fileName set to the real name so the user can confirm it.`,
    );
  }

  const result = await translateFileForChat({
    session,
    document: { data: file.data, filename: file.name },
    target: targetLanguage.language,
    source: sourceLanguage?.language,
    ...(file.parentFolder && {
      m365Source: {
        driveId: file.parentFolder.driveId,
        parentItemId: file.parentFolder.itemId,
      },
    }),
    request: req,
    // An abandoned request stops the translation and its charge.
    signal: req.signal,
    startedAt,
  });
  if (result.isError) throw new M365ToolUserFacingError(result.resultText);
  return {
    text: result.resultText,
    ...(result.documentTranslation && {
      documentTranslation: result.documentTranslation,
    }),
  };
}
