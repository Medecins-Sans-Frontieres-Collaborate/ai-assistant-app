'use client';

import { IconAlertTriangle } from '@tabler/icons-react';
import { useId, useState } from 'react';

import { useTranslations } from 'next-intl';

import {
  TranscriptionLanguageMetadata,
  getTranscriptionLanguageByCode,
  toSpeakerSeparationUnavailableReason,
} from '@/lib/constants/transcriptionLanguages';

interface CautionProps {
  title: string;
  body: string;
  id?: string;
  compact: boolean;
}

/** One caution: a status box, or in compact mode a disclosure button. */
function Caution({ title, body, id, compact }: CautionProps) {
  const [expanded, setExpanded] = useState(false);
  const disclosureId = useId();

  if (compact) {
    return (
      <div
        id={id}
        className="min-w-0 max-w-full text-xs text-amber-950 dark:text-amber-100"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && expanded) {
            event.stopPropagation();
            setExpanded(false);
          }
        }}
      >
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={disclosureId}
          onClick={() => setExpanded((value) => !value)}
          className="flex min-h-11 min-w-11 max-w-full items-center gap-1 rounded-sm bg-amber-100 px-2 py-1 text-start focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-950 dark:bg-amber-950 dark:focus-visible:outline-amber-100"
        >
          <IconAlertTriangle
            size={14}
            aria-hidden="true"
            className="shrink-0"
          />
          <span>{title}</span>
        </button>
        <p
          id={disclosureId}
          hidden={!expanded}
          className="mt-1 w-72 max-w-full whitespace-normal break-words rounded-md border border-amber-200 bg-amber-50 p-2 dark:border-amber-800 dark:bg-amber-950"
        >
          {body}
        </p>
      </div>
    );
  }

  return (
    <div
      id={id}
      role="status"
      className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
    >
      <IconAlertTriangle size={16} aria-hidden="true" className="shrink-0" />
      <div className="min-w-0">
        <p className="font-semibold">{title}</p>
        <p>{body}</p>
      </div>
    </div>
  );
}

/**
 * Cautions about how a recording was transcribed. They live outside the
 * transcript, including when it is collapsed or translated.
 *
 * Two cautions exist: the language is not officially supported by the engine,
 * and (on a finished transcript) the user asked for speaker separation but the
 * transcript came from a path that cannot provide it. The second one words
 * itself by the recorded reason, and advises sending the recording again only
 * where that can succeed (and says it counts against the allowance).
 *
 * @param metadata - The transcript's language metadata; nothing renders
 *   without it.
 * @param id - Element id of the language caution, for `aria-describedby`.
 * @param result - True on a finished transcript, false on the upload options.
 * @param compact - Render each caution as a disclosure button.
 * @returns The cautions that apply, or null when none does.
 */
export function TranscriptionLanguageWarning({
  metadata,
  id,
  result = false,
  compact = false,
}: {
  metadata?: TranscriptionLanguageMetadata;
  id?: string;
  result?: boolean;
  compact?: boolean;
}) {
  const t = useTranslations();
  if (!metadata) return null;
  const languageCaution = !metadata.officiallySupported;
  const speakerCaution = !!metadata.speakerSeparationUnavailable;
  // Metadata stored before reasons existed, or by a newer build, gets the
  // general wording.
  const speakerReason = toSpeakerSeparationUnavailableReason(
    metadata.speakerSeparationUnavailable,
  );
  if (!languageCaution && !speakerCaution) return null;

  const config = getTranscriptionLanguageByCode(metadata.language);
  const language = config ? t(config.labelKey) : metadata.language;

  const languageNode = languageCaution ? (
    <Caution
      id={id}
      compact={compact}
      title={t(
        result
          ? 'transcription.experimentalTranscriptTitle'
          : 'transcription.unsupportedLanguageTitle',
      )}
      body={t('transcription.unsupportedLanguageWarning', { language })}
    />
  ) : null;
  const speakerNode = speakerCaution ? (
    <Caution
      compact={compact}
      title={t('transcription.speakersNotSeparatedTitle')}
      body={t(
        speakerReason
          ? `transcription.speakersNotSeparatedReasons.${speakerReason}`
          : 'transcription.speakersNotSeparatedWarning',
      )}
    />
  ) : null;

  // A single caution renders bare, exactly as before the second one existed.
  if (!languageNode || !speakerNode) return languageNode ?? speakerNode;
  return (
    <div className="min-w-0 max-w-full space-y-1">
      {languageNode}
      {speakerNode}
    </div>
  );
}
