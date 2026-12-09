/**
 * The translation card under a reply (a tool-call record's
 * `document_translation`): what it offers when finished, how a pending job
 * becomes a finished or a failed card, what is stored so a reload does not
 * poll again, and how it behaves for keyboard and screen reader users.
 *
 * The status route, the content routes and OneDrive are mocked at the
 * network edge; the conversation store, the labels and the cards are real.
 */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import React from 'react';

import { saveToOneDrive } from '@/client/services/m365/m365Client';

import {
  type Conversation,
  type ToolCallRecord,
  isAssistantMessageGroup,
} from '@/types/chat';
import type {
  DocumentTranslationCardReference,
  DocumentTranslationPendingReference,
  DocumentTranslationReference,
} from '@/types/documentTranslation';

import { DocumentTranslationCards } from '@/components/Chat/ChatMessages/DocumentTranslationCards';
import { clearUnsavedTranslationOutcomes } from '@/components/Chat/DocumentTranslationViewer';

import { useConversationStore } from '@/client/stores/conversationStore';
import { useSettingsStore } from '@/client/stores/settingsStore';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m365 = vi.hoisted(() => ({ translationEnabled: false }));
vi.mock('@/client/hooks/useM365Enabled', () => ({
  useM365Enabled: () => ({ translationEnabled: m365.translationEnabled }),
}));
vi.mock('@/client/services/m365/m365Client', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/client/services/m365/m365Client')
  >()),
  saveToOneDrive: vi.fn(),
}));
vi.mock('@/components/Chat/ChatInput/M365FilePickerModal', () => ({
  default: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div role="dialog" aria-label="Choose a folder" /> : null,
}));
/** The preview dialog, reduced to what it was asked to show. */
const preview = vi.hoisted(() => ({ versions: null as unknown }));
vi.mock('@/components/Documents/DocumentPreviewDialog', () => ({
  DocumentPreviewDialog: (props: { isOpen: boolean; versions: unknown }) => {
    if (props.isOpen) preview.versions = props.versions;
    return props.isOpen ? <div role="dialog" aria-label="Preview" /> : null;
  },
}));
vi.mock('react-hot-toast', () => ({
  default: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    loading: vi.fn(() => 'toast-1'),
  }),
}));

const JOB_ID = '5b0c1d7e-9a42-4f3b-8c6d-1e2f3a4b5c6d';
const OTHER_JOB_ID = '0e9d8c7b-6a5f-4e3d-9c2b-1a0f9e8d7c6b';
const USER_ID = '7c1d2f0a-4b3e-4c8d-9a6f-2e5b8d1c0f37';
const DAY_MS = 24 * 60 * 60 * 1000;
/** A SharePoint drive id and a folder's item id, at their real lengths. */
const DRIVE_ID = `b!${'Qm9keV9vZl9hX2RyaXZlX2lk'.repeat(4)}${'x'.repeat(16)}`;
const PARENT_ITEM_ID = `01${'K7QW3ZPLMNOA4RSTUVB2'.repeat(2).slice(0, 32)}`;

const statusUrl = (jobId: string): string =>
  `/api/document-translation/status/${jobId}`;

function finished(
  extension: string,
  extra: Partial<DocumentTranslationReference> = {},
): DocumentTranslationReference {
  return {
    originalFilename: `Annual report 2026.${extension}`,
    originalFileUrl: `/api/document-translation/content/${JOB_ID}?filename=Annual%20report%202026.${extension}&ext=${extension}&original=true`,
    translatedFilename: `Annual report 2026_fr.${extension}`,
    jobId: JOB_ID,
    blobPath: `${USER_ID}/translations/${JOB_ID}.${extension}`,
    expiresAt: new Date(Date.now() + 5 * DAY_MS).toISOString(),
    targetLanguage: 'fr',
    targetLanguageName: 'French',
    fileExtension: extension,
    ...extra,
  };
}

const PENDING: DocumentTranslationPendingReference = {
  async: true,
  jobId: JOB_ID,
  originalFilename: 'Contract.pdf',
  originalFileUrl: `/api/document-translation/content/${JOB_ID}?filename=Contract.pdf&ext=pdf&original=true`,
  translatedFilename: 'Contract_fr.pdf',
  targetLanguage: 'fr',
  targetLanguageName: 'French',
  fileExtension: 'pdf',
  submittedAt: new Date().toISOString(),
};

function record(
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

/** A conversation whose one reply holds `calls`, as the store keeps it. */
function seedConversation(calls: ToolCallRecord[]): void {
  const conversation = {
    id: 'conv-1',
    name: 'Contract',
    messages: [
      { role: 'user', content: 'Translate the contract into French' },
      {
        type: 'assistant_group',
        activeIndex: 0,
        versions: [
          {
            content: 'The translation has started.',
            messageType: 'TEXT',
            createdAt: '2026-12-04T10:15:00.000Z',
            toolCalls: calls,
          },
        ],
      },
    ],
    model: { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
    prompt: '',
    temperature: 0.5,
    folderId: null,
  } as never as Conversation;
  useConversationStore.setState({
    conversations: [conversation],
    selectedConversationId: 'conv-1',
  });
}

/** The reply's tool calls as the store holds them now. */
function storedCalls(): ToolCallRecord[] {
  const entry = useConversationStore.getState().conversations[0].messages[1];
  if (!isAssistantMessageGroup(entry)) throw new Error('not a reply group');
  return entry.versions[0].toolCalls ?? [];
}

/** The cards as the chat renders them: from the stored reply. */
const StoredCards: React.FC = () => {
  const calls = useConversationStore((state) => {
    const entry = state.conversations[0]?.messages[1];
    return entry && isAssistantMessageGroup(entry)
      ? entry.versions[0].toolCalls
      : undefined;
  });
  return <DocumentTranslationCards toolCalls={calls} />;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** Answers the status route for JOB_ID; anything else is a file download. */
function mockStatus(answer: () => Response): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string) =>
    String(url).startsWith('/api/document-translation/status/')
      ? answer()
      : new Response(new Blob(['file'])),
  );
  globalThis.fetch = fetchMock as never;
  return fetchMock;
}

const statusCalls = (fetchMock: ReturnType<typeof vi.fn>): number =>
  fetchMock.mock.calls.filter(([url]) =>
    String(url).startsWith('/api/document-translation/status/'),
  ).length;

const announcement = (): string =>
  screen.getByRole('status', { hidden: true }).textContent ?? '';

beforeEach(() => {
  vi.clearAllMocks();
  clearUnsavedTranslationOutcomes();
  m365.translationEnabled = false;
  preview.versions = null;
  useSettingsStore.setState({ m365Connected: false });
  useConversationStore.setState({
    conversations: [],
    selectedConversationId: null,
  });
  URL.createObjectURL = vi.fn(() => 'blob:translated');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a reply without a translation', () => {
  it('renders no card for records that carry none', () => {
    const { container } = render(
      <DocumentTranslationCards toolCalls={[record('call_1')]} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when there are no records at all', () => {
    const { container } = render(
      <DocumentTranslationCards toolCalls={undefined} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('a finished translation', () => {
  it('offers the download, names the file and the language, and never asks the status route', async () => {
    const fetchMock = mockStatus(() => json({}));
    render(
      <DocumentTranslationCards
        toolCalls={[record('call_1', finished('docx'))]}
      />,
    );

    const card = screen.getByRole('group', {
      name: 'Translation of Annual report 2026.docx',
    });
    expect(
      within(card).getByText('Annual report 2026_fr.docx'),
    ).toBeInTheDocument();
    expect(
      within(card).getByText('Translated to Français (French)'),
    ).toBeInTheDocument();
    expect(within(card).getByText('Available for 5 days')).toBeInTheDocument();

    fireEvent.click(within(card).getByRole('button', { name: 'Download' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/document-translation/content/${JOB_ID}?filename=Annual%20report%202026_fr.docx&ext=docx`,
      ),
    );
    expect(statusCalls(fetchMock)).toBe(0);
  });

  it('offers the text version and the page preview for a PDF', async () => {
    const fetchMock = mockStatus(() => json({}));
    render(
      <DocumentTranslationCards
        toolCalls={[record('call_1', finished('pdf'))]}
      />,
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'Text version (DOCX)' }),
    );
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/document-translation/export/${JOB_ID}?format=docx`,
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByRole('dialog', { name: 'Preview' })).toBeInTheDocument();
    expect(preview.versions).toEqual([
      expect.objectContaining({
        source: { kind: 'translation', id: JOB_ID, type: 'pdf' },
      }),
      expect.objectContaining({
        source: { kind: 'translation-original', id: JOB_ID, type: 'pdf' },
      }),
    ]);
  });

  it('offers neither for a format without pages (the case that must not)', () => {
    mockStatus(() => json({}));
    render(
      <DocumentTranslationCards
        toolCalls={[record('call_1', finished('xlsx'))]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: 'Text version (DOCX)' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Preview' }),
    ).not.toBeInTheDocument();
  });

  it('offers the preview but no text version for a Word file', () => {
    mockStatus(() => json({}));
    render(
      <DocumentTranslationCards
        toolCalls={[record('call_1', finished('docx'))]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: 'Text version (DOCX)' }),
    ).not.toBeInTheDocument();
  });

  it('says in words that an expired translation is gone and disables the download', () => {
    mockStatus(() => json({}));
    render(
      <DocumentTranslationCards
        toolCalls={[
          record(
            'call_1',
            finished('docx', {
              expiresAt: new Date(Date.now() - DAY_MS).toISOString(),
            }),
          ),
        ]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled();
    // The label table has no entry for this key, so the key is shown: what
    // matters is that the state is said in text, not only by colour.
    expect(screen.getByText('documentTranslation.expired')).toBeInTheDocument();
  });

  it('renders one card per translation, in call order', () => {
    mockStatus(() => json({}));
    render(
      <DocumentTranslationCards
        toolCalls={[
          record('call_1', finished('docx')),
          record('call_2'),
          record(
            'call_3',
            finished('xlsx', {
              jobId: OTHER_JOB_ID,
              originalFilename: 'Budget.xlsx',
              translatedFilename: 'Budget_fr.xlsx',
            }),
          ),
        ]}
      />,
    );
    expect(
      screen
        .getAllByRole('group')
        .map((card) => card.getAttribute('aria-label')),
    ).toEqual([
      'Translation of Annual report 2026.docx',
      'Translation of Budget.xlsx',
    ]);
  });
});

describe('saving a finished translation to OneDrive', () => {
  const fromOneDrive = finished('docx', {
    m365Source: { driveId: DRIVE_ID, parentItemId: PARENT_ITEM_ID },
  });

  it('saves next to the original when the file came from Microsoft 365', async () => {
    m365.translationEnabled = true;
    useSettingsStore.setState({ m365Connected: true });
    vi.mocked(saveToOneDrive).mockResolvedValue({
      name: 'Annual report 2026_fr.docx',
    } as never);
    mockStatus(() => json({}));
    render(
      <DocumentTranslationCards toolCalls={[record('call_1', fromOneDrive)]} />,
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'Save next to original' }),
    );
    await waitFor(() =>
      expect(saveToOneDrive).toHaveBeenCalledWith(
        expect.any(Blob),
        'Annual report 2026_fr.docx',
        { driveId: DRIVE_ID, parentId: PARENT_ITEM_ID },
      ),
    );
  });

  it('opens the folder picker from "Save to OneDrive"', () => {
    m365.translationEnabled = true;
    useSettingsStore.setState({ m365Connected: true });
    mockStatus(() => json({}));
    render(
      <DocumentTranslationCards
        toolCalls={[record('call_1', finished('docx'))]}
      />,
    );
    // An upload has no folder to save next to.
    expect(
      screen.queryByRole('button', { name: 'Save next to original' }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save to OneDrive' }));
    expect(
      screen.getByRole('dialog', { name: 'Choose a folder' }),
    ).toBeInTheDocument();
  });

  it.each([
    { name: 'the feature is off', enabled: false, connected: true },
    { name: 'Microsoft 365 is not connected', enabled: true, connected: false },
  ])('offers no save when $name', ({ enabled, connected }) => {
    m365.translationEnabled = enabled;
    useSettingsStore.setState({ m365Connected: connected });
    mockStatus(() => json({}));
    render(
      <DocumentTranslationCards toolCalls={[record('call_1', fromOneDrive)]} />,
    );
    expect(
      screen.queryByRole('button', { name: 'Save to OneDrive' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Save next to original' }),
    ).not.toBeInTheDocument();
  });
});

describe('a pending translation', () => {
  it('shows the progress in words and keeps asking while the job runs', async () => {
    const fetchMock = mockStatus(() =>
      json({ success: true, data: { status: 'Running' } }),
    );
    seedConversation([record('call_1', PENDING)]);
    render(<StoredCards />);

    expect(screen.getByText('Translating Contract.pdf…')).toBeInTheDocument();
    expect(announcement()).toBe(
      'Translating Contract.pdf into French. This can take a few minutes.',
    );
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(statusUrl(JOB_ID)),
    );
    // Still running: nothing is stored and nothing is offered yet.
    expect(storedCalls()[0].document_translation).toEqual(PENDING);
    expect(
      screen.queryByRole('button', { name: 'Download' }),
    ).not.toBeInTheDocument();
  });

  it('becomes the finished card, stores the finished reference and does not poll again after a reload', async () => {
    const reference = finished('pdf', {
      originalFilename: 'Contract.pdf',
      translatedFilename: 'Contract_fr.pdf',
      m365Source: { driveId: DRIVE_ID, parentItemId: PARENT_ITEM_ID },
    });
    const fetchMock = mockStatus(() =>
      json({ success: true, data: { status: 'Succeeded', reference } }),
    );
    seedConversation([record('call_0'), record('call_1', PENDING)]);
    const { unmount } = render(<StoredCards />);

    expect(
      await screen.findByRole('button', { name: 'Download' }),
    ).toBeEnabled();
    expect(screen.getByText('Contract_fr.pdf')).toBeInTheDocument();
    expect(announcement()).toBe(
      'The translation of Contract.pdf is ready to download.',
    );

    // The stored record now holds the finished reference, save-back folder
    // included; its neighbour is untouched. The card is drawn from its own
    // state first and the store is written in an effect after it, so the
    // write can land a moment after the button appears.
    await waitFor(() =>
      expect(storedCalls()[1].document_translation).not.toHaveProperty('async'),
    );
    const [neighbour, settled] = storedCalls();
    expect(neighbour).toEqual(record('call_0'));
    // Everything the card uses; not the storage path the status route also
    // returns, which starts with the person's directory id.
    const { blobPath, ...forCard } = reference;
    expect(blobPath).toContain(USER_ID);
    expect(settled.document_translation).toEqual(forCard);
    expect(JSON.stringify(storedCalls())).not.toContain(USER_ID);
    expect(settled.id).toBe('call_1');

    // "Reload": a fresh card drawn from the store never asks again.
    const pollsBefore = statusCalls(fetchMock);
    expect(pollsBefore).toBe(1);
    unmount();
    render(<StoredCards />);
    expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled();
    // A card that is already finished when it appears announces nothing.
    expect(announcement()).toBe('');
    await act(async () => {
      await Promise.resolve();
    });
    expect(statusCalls(fetchMock)).toBe(pollsBefore);
  });

  it('keeps the outcome on screen when the reply is not stored yet (still streaming)', async () => {
    const reference = finished('pdf', {
      originalFilename: 'Contract.pdf',
      translatedFilename: 'Contract_fr.pdf',
    });
    const fetchMock = mockStatus(() =>
      json({ success: true, data: { status: 'Succeeded', reference } }),
    );
    // Nothing in the store: the record only exists in the live stream.
    render(
      <DocumentTranslationCards toolCalls={[record('call_1', PENDING)]} />,
    );

    expect(
      await screen.findByRole('button', { name: 'Download' }),
    ).toBeEnabled();
    await act(async () => {
      await Promise.resolve();
    });
    expect(statusCalls(fetchMock)).toBe(1);
  });

  describe('when the job ends before the reply is stored', () => {
    const reference = finished('pdf', {
      originalFilename: 'Contract.pdf',
      translatedFilename: 'Contract_fr.pdf',
    });

    /** Draws the streaming reply's card and waits for the job to end. */
    async function settleWhileStreaming(answer: () => Response) {
      const fetchMock = mockStatus(answer);
      // The conversation exists, but the reply's record is only in the
      // live stream: nothing to write the outcome to yet.
      seedConversation([]);
      const view = render(
        <DocumentTranslationCards toolCalls={[record('call_1', PENDING)]} />,
      );
      await waitFor(() => expect(statusCalls(fetchMock)).toBe(1));
      await act(async () => {
        await Promise.resolve();
      });
      return { fetchMock, ...view };
    }

    it('stores the outcome as soon as the record appears, without asking the status route again', async () => {
      const { fetchMock } = await settleWhileStreaming(() =>
        json({ success: true, data: { status: 'Succeeded', reference } }),
      );
      expect(
        await screen.findByRole('button', { name: 'Download' }),
      ).toBeEnabled();
      expect(storedCalls()).toEqual([]);

      // The stream ends: the reply is stored with the reference it carried,
      // which is still the pending one.
      act(() => seedConversation([record('call_1', PENDING)]));

      const { blobPath: _path, ...forCard } = reference;
      await waitFor(() =>
        expect(storedCalls()[0].document_translation).toEqual(forCard),
      );
      expect(statusCalls(fetchMock)).toBe(1);
    });

    it('does not poll or announce again when the card is drawn again from the stored reply', async () => {
      const { fetchMock, unmount } = await settleWhileStreaming(() =>
        json({ success: true, data: { status: 'Succeeded', reference } }),
      );
      await screen.findByRole('button', { name: 'Download' });
      expect(announcement()).toBe(
        'The translation of Contract.pdf is ready to download.',
      );

      // The streamed card goes away and the stored reply draws a new one,
      // from a record that still says "pending" at that moment.
      unmount();
      seedConversation([record('call_1', PENDING)]);
      render(<StoredCards />);

      expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled();
      expect(screen.queryByText('Translating Contract.pdf…')).toBeNull();
      // Already said once: not a second "Translating", not a second "ready".
      expect(announcement()).toBe('');
      await act(async () => {
        await Promise.resolve();
      });
      expect(statusCalls(fetchMock)).toBe(1);
      await waitFor(() =>
        expect(storedCalls()[0].document_translation).not.toHaveProperty(
          'async',
        ),
      );
    });

    it('does the same for a job that failed fast', async () => {
      const { fetchMock } = await settleWhileStreaming(() =>
        json({
          success: true,
          data: { status: 'Failed', error: 'The file is password protected.' },
        }),
      );
      act(() => seedConversation([record('call_1', PENDING)]));
      expect(storedCalls()[0].document_translation).toMatchObject({
        failed: true,
        jobId: JOB_ID,
        failureCode: 'job_failed',
      });
      expect(statusCalls(fetchMock)).toBe(1);
    });

    it('leaves the record of another job alone', async () => {
      await settleWhileStreaming(() =>
        json({ success: true, data: { status: 'Succeeded', reference } }),
      );
      const other = { ...PENDING, jobId: OTHER_JOB_ID };
      act(() => seedConversation([record('call_2', other)]));
      expect(storedCalls()[0].document_translation).toEqual(other);
    });
  });

  it('says it is translating, for any format, while the job runs', async () => {
    mockStatus(() => json({ success: true, data: { status: 'Running' } }));
    const deck = {
      ...PENDING,
      originalFilename: 'Board deck.pptx',
      translatedFilename: 'Board deck_fr.pptx',
      fileExtension: 'pptx',
    };
    render(<DocumentTranslationCards toolCalls={[record('call_1', deck)]} />);

    expect(
      await screen.findByText('Translating into Français (French)'),
    ).toBeInTheDocument();
    // Not "Translated to" while the spinner turns, and not "PDF" for a deck.
    expect(screen.queryByText(/Translated to/)).toBeNull();
    expect(
      screen.getByText(
        'This translation runs in the background and can take a few minutes. You can keep working. This card updates when the file is ready, even after a reload.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/PDF/)).toBeNull();
  });

  it('stops after repeated failures to reach the server, says so, and resumes on "Check again"', async () => {
    vi.useFakeTimers();
    const fetchMock = mockStatus(() => json({}, 502));
    seedConversation([record('call_1', PENDING)]);
    render(<StoredCards />);

    // 15 failed polls in a row, 2 seconds apart in the first half minute.
    for (let poll = 0; poll < 15; poll += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
    }
    expect(statusCalls(fetchMock)).toBe(15);
    const retry = screen.getByRole('button', { name: 'Check again' });
    expect(announcement()).toBe(
      "We couldn't reach the server to check progress. The translation may still be running.",
    );
    // One short of the ceiling would still be polling: the pending
    // reference is untouched, so a reload starts over.
    expect(storedCalls()[0].document_translation).toEqual(PENDING);

    await act(async () => {
      fireEvent.click(retry);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(statusCalls(fetchMock)).toBe(16);
    expect(announcement()).toBe(
      'Translating Contract.pdf into French. This can take a few minutes.',
    );
  });
});

describe('a translation that fails', () => {
  it('shows why in words, stores the failure and does not poll again after a reload', async () => {
    const fetchMock = mockStatus(() =>
      json({
        success: true,
        data: {
          status: 'Failed',
          error: 'The document is password protected.',
        },
      }),
    );
    seedConversation([record('call_1', PENDING)]);
    const { unmount } = render(<StoredCards />);

    expect(
      await screen.findByText('Contract.pdf could not be translated'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('The document is password protected.'),
    ).toBeInTheDocument();
    expect(announcement()).toBe('The translation of Contract.pdf failed.');
    expect(
      screen.queryByRole('button', { name: 'Download' }),
    ).not.toBeInTheDocument();

    await waitFor(() =>
      expect(storedCalls()[0].document_translation).toHaveProperty('failed'),
    );
    expect(storedCalls()[0].document_translation).toEqual({
      failed: true,
      jobId: JOB_ID,
      originalFilename: 'Contract.pdf',
      translatedFilename: 'Contract_fr.pdf',
      targetLanguage: 'fr',
      targetLanguageName: 'French',
      fileExtension: 'pdf',
      failureCode: 'job_failed',
      failureDetail: 'The document is password protected.',
    });

    unmount();
    render(<StoredCards />);
    expect(
      screen.getByText('Contract.pdf could not be translated'),
    ).toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
    });
    expect(statusCalls(fetchMock)).toBe(1);
  });

  it('treats a lost job record (404) as final', async () => {
    mockStatus(() => json({}, 404));
    seedConversation([record('call_1', PENDING)]);
    render(<StoredCards />);

    expect(
      await screen.findByText(
        'The translation job is no longer available. Ask for the translation again.',
      ),
    ).toBeInTheDocument();
    // The card shows the failure from its own state first; the stored
    // record follows in an effect, so wait for it instead of reading it in
    // the same tick.
    await waitFor(() =>
      expect(storedCalls()[0].document_translation).toMatchObject({
        failed: true,
        failureCode: 'job_not_found',
      }),
    );
    expect(storedCalls()[0].document_translation).not.toHaveProperty(
      'failureDetail',
    );
  });

  it('says so when the service gave no reason', async () => {
    mockStatus(() => json({ success: true, data: { status: 'Failed' } }));
    seedConversation([record('call_1', PENDING)]);
    render(<StoredCards />);

    expect(
      await screen.findByText(
        'The translation service gave no reason. You can ask for the translation again.',
      ),
    ).toBeInTheDocument();
  });

  it('keeps a long reason bounded in what it stores', async () => {
    mockStatus(() =>
      json({
        success: true,
        data: { status: 'Failed', error: 'x'.repeat(501) },
      }),
    );
    seedConversation([record('call_1', PENDING)]);
    render(<StoredCards />);

    await screen.findByText('Contract.pdf could not be translated');
    await waitFor(() =>
      expect(storedCalls()[0].document_translation).toHaveProperty('failed'),
    );
    const stored = storedCalls()[0].document_translation as {
      failureDetail: string;
    };
    expect(stored.failureDetail).toHaveLength(500);
  });
});

describe('keyboard and focus', () => {
  it('reaches every control with Tab, in order, each with a visible focus ring', async () => {
    m365.translationEnabled = true;
    useSettingsStore.setState({ m365Connected: true });
    mockStatus(() => json({}));
    const user = userEvent.setup();
    render(
      <DocumentTranslationCards
        toolCalls={[
          record(
            'call_1',
            finished('pdf', {
              m365Source: { driveId: DRIVE_ID, parentItemId: PARENT_ITEM_ID },
            }),
          ),
        ]}
      />,
    );

    const expected = [
      'Save next to original',
      'Save to OneDrive',
      'Preview',
      'Text version (DOCX)',
      'Download',
    ];
    for (const name of expected) {
      await user.tab();
      const focused = document.activeElement as HTMLElement;
      expect(focused).toBe(screen.getByRole('button', { name }));
      expect(focused.tagName).toBe('BUTTON');
      expect(focused.className).toContain('focus-visible:ring-2');
    }
    // Nothing else in the card takes a tab stop.
    await user.tab();
    expect(document.activeElement).toBe(document.body);
  });

  it('runs the download from the keyboard', async () => {
    const fetchMock = mockStatus(() => json({}));
    const user = userEvent.setup();
    // A spreadsheet's card has one control: the download.
    render(
      <DocumentTranslationCards
        toolCalls={[record('call_1', finished('xlsx'))]}
      />,
    );
    await user.tab();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Download' }),
    );
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/document-translation/content/${JOB_ID}?filename=Annual%20report%202026_fr.xlsx&ext=xlsx`,
      ),
    );
  });

  it('gives the retry control a tab stop and a focus ring', async () => {
    vi.useFakeTimers();
    mockStatus(() => json({}, 502));
    seedConversation([record('call_1', PENDING)]);
    render(<StoredCards />);
    for (let poll = 0; poll < 15; poll += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
    }
    const retry = screen.getByRole('button', { name: 'Check again' });
    expect(retry.tabIndex).toBe(0);
    expect(retry.className).toContain('focus-visible:ring-2');
  });

  it('does not take focus when the card appears or when the job completes', async () => {
    mockStatus(() =>
      json({
        success: true,
        data: {
          status: 'Succeeded',
          reference: finished('pdf', {
            originalFilename: 'Contract.pdf',
            translatedFilename: 'Contract_fr.pdf',
          }),
        },
      }),
    );
    seedConversation([record('call_1', PENDING)]);
    render(
      <>
        <textarea aria-label="Message" />
        <StoredCards />
      </>,
    );
    // The person is typing the next message while the card works.
    const composer = screen.getByRole('textbox', { name: 'Message' });
    composer.focus();
    expect(document.activeElement).toBe(composer);

    await screen.findByRole('button', { name: 'Download' });
    expect(document.activeElement).toBe(composer);
  });

  it('does not take focus when a finished card is drawn', () => {
    mockStatus(() => json({}));
    const { rerender } = render(<textarea aria-label="Message" />);
    const composer = screen.getByRole('textbox', { name: 'Message' });
    composer.focus();
    rerender(
      <>
        <textarea aria-label="Message" />
        <DocumentTranslationCards
          toolCalls={[record('call_1', finished('docx'))]}
        />
      </>,
    );
    expect(
      screen.getByRole('button', { name: 'Download' }),
    ).toBeInTheDocument();
    expect(document.activeElement).toBe(composer);
  });
});

describe('screen reader status', () => {
  it('is one polite, atomic status line per card', () => {
    mockStatus(() => json({ success: true, data: { status: 'Running' } }));
    render(
      <DocumentTranslationCards toolCalls={[record('call_1', PENDING)]} />,
    );
    const status = screen.getByRole('status', { hidden: true });
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toHaveClass('sr-only');
  });

  it('hides the decorative icons from assistive technology', () => {
    mockStatus(() => json({}));
    const { container } = render(
      <DocumentTranslationCards
        toolCalls={[record('call_1', finished('pdf'))]}
      />,
    );
    const icons = Array.from(container.querySelectorAll('svg'));
    expect(icons.length).toBeGreaterThan(0);
    for (const icon of icons) {
      expect(icon).toHaveAttribute('aria-hidden', 'true');
    }
  });
});
