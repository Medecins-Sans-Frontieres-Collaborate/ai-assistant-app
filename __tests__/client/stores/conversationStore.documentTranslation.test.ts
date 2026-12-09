/**
 * settleDocumentTranslation: how the outcome of a batch translation is
 * written onto the stored tool-call record of its job, wherever that
 * record is, and what must be left alone.
 */
import {
  type Conversation,
  type ConversationEntry,
  type ToolCallRecord,
  isAssistantMessageGroup,
} from '@/types/chat';
import type {
  DocumentTranslationCardReference,
  DocumentTranslationFailedReference,
  DocumentTranslationPendingReference,
  DocumentTranslationReference,
} from '@/types/documentTranslation';

import { useConversationStore } from '@/client/stores/conversationStore';
import { beforeEach, describe, expect, it } from 'vitest';

const JOB_ID = '5b0c1d7e-9a42-4f3b-8c6d-1e2f3a4b5c6d';
const OTHER_JOB_ID = '0e9d8c7b-6a5f-4e3d-9c2b-1a0f9e8d7c6b';
const USER_ID = '7c1d2f0a-4b3e-4c8d-9a6f-2e5b8d1c0f37';
const SEEDED_AT = '2026-12-01T08:00:00.000Z';

function pending(jobId: string): DocumentTranslationPendingReference {
  return {
    async: true,
    jobId,
    originalFilename: 'Contract.pdf',
    originalFileUrl: `/api/document-translation/content/${jobId}?filename=Contract.pdf&ext=pdf&original=true`,
    translatedFilename: 'Contract_fr.pdf',
    targetLanguage: 'fr',
    targetLanguageName: 'French',
    fileExtension: 'pdf',
    submittedAt: '2026-12-04T10:15:00.000Z',
  };
}

function finished(jobId: string): DocumentTranslationReference {
  return {
    originalFilename: 'Contract.pdf',
    originalFileUrl: `/api/document-translation/content/${jobId}?filename=Contract.pdf&ext=pdf&original=true`,
    translatedFilename: 'Contract_fr.pdf',
    jobId,
    blobPath: `${USER_ID}/translations/${jobId}.pdf`,
    expiresAt: '2026-12-11T10:15:00.000Z',
    targetLanguage: 'fr',
    targetLanguageName: 'French',
    fileExtension: 'pdf',
  };
}

function failed(jobId: string): DocumentTranslationFailedReference {
  return {
    failed: true,
    jobId,
    originalFilename: 'Contract.pdf',
    translatedFilename: 'Contract_fr.pdf',
    targetLanguage: 'fr',
    targetLanguageName: 'French',
    fileExtension: 'pdf',
    failureCode: 'job_failed',
    failureDetail: 'The document is password protected.',
  };
}

function call(
  id: string,
  translation?: DocumentTranslationCardReference,
): ToolCallRecord {
  return {
    id,
    name: 'translate_document',
    server_label: 'Document translation',
    arguments: '{"file":"Contract.pdf","language":"French"}',
    status: 'completed',
    output: 'Started translating "Contract.pdf" into French',
    error: null,
    ...(translation && { document_translation: translation }),
  };
}

function conversation(id: string, messages: unknown[]): Conversation {
  return {
    id,
    name: id,
    messages,
    model: { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
    prompt: '',
    temperature: 0.5,
    folderId: null,
    updatedAt: SEEDED_AT,
  } as never as Conversation;
}

function group(activeIndex: number, ...versions: ToolCallRecord[][]): unknown {
  return {
    type: 'assistant_group',
    activeIndex,
    versions: versions.map((toolCalls, index) => ({
      content: `Reply ${index + 1}`,
      messageType: 'TEXT',
      createdAt: SEEDED_AT,
      toolCalls,
    })),
  };
}

const user = { role: 'user', content: 'Translate the contract into French' };

/** The translation stored on one record, by where it is. */
function storedTranslation(
  conversationId: string,
  messageIndex: number,
  versionIndex: number,
  callIndex: number,
): DocumentTranslationCardReference | undefined {
  const entry: ConversationEntry | undefined = useConversationStore
    .getState()
    .conversations.find((c) => c.id === conversationId)?.messages[messageIndex];
  if (!entry) return undefined;
  const calls = isAssistantMessageGroup(entry)
    ? entry.versions[versionIndex].toolCalls
    : entry.toolCalls;
  return calls?.[callIndex].document_translation;
}

const settle = (
  jobId: string,
  outcome: DocumentTranslationCardReference,
): boolean =>
  useConversationStore.getState().settleDocumentTranslation(jobId, outcome);

beforeEach(() => {
  useConversationStore.setState({
    conversations: [],
    selectedConversationId: null,
  });
});

describe('settleDocumentTranslation', () => {
  it('replaces the pending reference of the job with the finished one', () => {
    useConversationStore.setState({
      conversations: [
        conversation('conv-1', [
          user,
          group(0, [call('call_0'), call('call_1', pending(JOB_ID))]),
        ]),
      ],
      selectedConversationId: 'conv-1',
    });

    expect(settle(JOB_ID, finished(JOB_ID))).toBe(true);

    expect(storedTranslation('conv-1', 1, 0, 1)).toEqual(finished(JOB_ID));
    // The record itself and its neighbour are otherwise as they were.
    const entry = useConversationStore.getState().conversations[0].messages[1];
    if (!isAssistantMessageGroup(entry)) throw new Error('not a group');
    expect(entry.versions[0].toolCalls).toEqual([
      call('call_0'),
      call('call_1', finished(JOB_ID)),
    ]);
    expect(entry.versions[0].content).toBe('Reply 1');
  });

  it('stores a failure the same way', () => {
    useConversationStore.setState({
      conversations: [
        conversation('conv-1', [user, group(0, [call('c', pending(JOB_ID))])]),
      ],
    });
    expect(settle(JOB_ID, failed(JOB_ID))).toBe(true);
    expect(storedTranslation('conv-1', 1, 0, 0)).toEqual(failed(JOB_ID));
  });

  it('finds the record in a conversation that is not the selected one', () => {
    useConversationStore.setState({
      conversations: [
        conversation('conv-open', [user, group(0, [call('a')])]),
        conversation('conv-other', [
          user,
          group(0, [call('b', pending(JOB_ID))]),
        ]),
      ],
      selectedConversationId: 'conv-open',
    });

    expect(settle(JOB_ID, finished(JOB_ID))).toBe(true);

    expect(storedTranslation('conv-other', 1, 0, 0)).toEqual(finished(JOB_ID));
    const [open, other] = useConversationStore.getState().conversations;
    // Only the conversation that changed is marked as changed.
    expect(open.updatedAt).toBe(SEEDED_AT);
    expect(other.updatedAt).not.toBe(SEEDED_AT);
  });

  it('stores an expired job without marking the conversation as updated', () => {
    useConversationStore.setState({
      conversations: [
        conversation('conv-old', [
          user,
          group(0, [call('c', pending(JOB_ID))]),
        ]),
      ],
    });
    const expired = {
      ...failed(JOB_ID),
      failureCode: 'job_not_found' as const,
    };

    expect(settle(JOB_ID, expired)).toBe(true);

    expect(storedTranslation('conv-old', 1, 0, 0)).toEqual(expired);
    expect(useConversationStore.getState().conversations[0].updatedAt).toBe(
      SEEDED_AT,
    );
  });

  it('marks the conversation as updated for any other failure', () => {
    useConversationStore.setState({
      conversations: [
        conversation('conv-1', [user, group(0, [call('c', pending(JOB_ID))])]),
      ],
    });
    const failure = failed(JOB_ID);
    expect(failure.failureCode).not.toBe('job_not_found');

    expect(settle(JOB_ID, failure)).toBe(true);

    expect(useConversationStore.getState().conversations[0].updatedAt).not.toBe(
      SEEDED_AT,
    );
  });

  it('finds the record in a reply version that is not the one shown', () => {
    useConversationStore.setState({
      conversations: [
        conversation('conv-1', [
          user,
          // Version 2 is shown; the job was started by version 1.
          group(1, [call('v1', pending(JOB_ID))], [call('v2')]),
        ]),
      ],
    });

    expect(settle(JOB_ID, finished(JOB_ID))).toBe(true);
    expect(storedTranslation('conv-1', 1, 0, 0)).toEqual(finished(JOB_ID));
    expect(storedTranslation('conv-1', 1, 1, 0)).toBeUndefined();
  });

  it('finds the record on a legacy flat assistant message', () => {
    useConversationStore.setState({
      conversations: [
        conversation('conv-1', [
          user,
          {
            role: 'assistant',
            content: 'The translation has started.',
            toolCalls: [call('flat', pending(JOB_ID))],
          },
        ]),
      ],
    });

    expect(settle(JOB_ID, finished(JOB_ID))).toBe(true);
    expect(storedTranslation('conv-1', 1, 0, 0)).toEqual(finished(JOB_ID));
  });

  it('leaves another job alone, even a pending one', () => {
    useConversationStore.setState({
      conversations: [
        conversation('conv-1', [
          user,
          group(0, [
            call('mine', pending(JOB_ID)),
            call('theirs', pending(OTHER_JOB_ID)),
          ]),
        ]),
      ],
    });

    settle(JOB_ID, finished(JOB_ID));
    expect(storedTranslation('conv-1', 1, 0, 1)).toEqual(pending(OTHER_JOB_ID));
  });

  it('writes nothing and says so when no record of the job is pending', () => {
    useConversationStore.setState({
      conversations: [
        conversation('conv-1', [
          user,
          group(0, [call('other', pending(OTHER_JOB_ID))]),
        ]),
      ],
    });
    const before = useConversationStore.getState().conversations;

    expect(settle(JOB_ID, finished(JOB_ID))).toBe(false);

    // Same objects: nothing to persist, nothing re-rendered.
    expect(useConversationStore.getState().conversations).toBe(before);
    expect(before[0].updatedAt).toBe(SEEDED_AT);
  });

  it('never overwrites an outcome that is already stored', () => {
    useConversationStore.setState({
      conversations: [
        conversation('conv-1', [
          user,
          group(0, [call('done', finished(JOB_ID))]),
        ]),
        conversation('conv-2', [
          user,
          group(0, [call('lost', failed(OTHER_JOB_ID))]),
        ]),
      ],
    });

    // A late poll of an already finished job must not turn it into a failure,
    // nor a failed one into a success.
    expect(settle(JOB_ID, failed(JOB_ID))).toBe(false);
    expect(settle(OTHER_JOB_ID, finished(OTHER_JOB_ID))).toBe(false);
    expect(storedTranslation('conv-1', 1, 0, 0)).toEqual(finished(JOB_ID));
    expect(storedTranslation('conv-2', 1, 0, 0)).toEqual(failed(OTHER_JOB_ID));
  });
});
