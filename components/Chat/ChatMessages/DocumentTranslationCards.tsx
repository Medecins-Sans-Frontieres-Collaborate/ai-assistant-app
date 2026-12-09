'use client';

import { FC } from 'react';

import { documentTranslationsOf } from '@/lib/utils/shared/chat/documentTranslationToolCalls';

import type { ToolCallRecord } from '@/types/chat';

import { DocumentTranslationViewer } from '@/components/Chat/DocumentTranslationViewer';

interface DocumentTranslationCardsProps {
  /** The reply's tool-call records (stored, or live while it streams). */
  toolCalls: readonly ToolCallRecord[] | undefined;
}

/**
 * The cards of the whole-file translations a reply's tool calls started or
 * finished (`translate_document`, `files_translate`), one per call, in call
 * order. They belong under the reply's text, like the files a tool
 * produced: the translated file is the turn's deliverable, so it is never
 * left inside the collapsed "Used N tools" strip.
 *
 * @param props.toolCalls - The reply's tool-call records.
 * @returns One card per record that carries a translation; nothing when
 *   none does.
 *
 * @example
 * <DocumentTranslationCards toolCalls={message.toolCalls} />
 */
export const DocumentTranslationCards: FC<DocumentTranslationCardsProps> = ({
  toolCalls,
}) => {
  const translations = documentTranslationsOf(toolCalls);
  if (translations.length === 0) return null;
  return (
    <>
      {translations.map((reference) => (
        // Keyed by job: a card keeps its state (and its status line) while
        // its record goes from pending to finished.
        <DocumentTranslationViewer
          key={reference.jobId}
          reference={reference}
        />
      ))}
    </>
  );
};

export default DocumentTranslationCards;
