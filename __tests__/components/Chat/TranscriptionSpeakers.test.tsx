/**
 * Speaker separation in the UI: the per-file upload option, the "speakers
 * could not be separated" caution, and speaker paragraphs in the viewer.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React, { useState } from 'react';

import { NextIntlClientProvider } from 'next-intl';

import { FilePreview } from '@/types/chat';

import { TranscriptionOptions } from '@/components/Chat/ChatInput/ChatFileUploadPreviews';
import { TranscriptViewer } from '@/components/Chat/TranscriptViewer';
import { TranscriptionLanguageWarning } from '@/components/Chat/TranscriptionLanguageWarning';

import {
  SPEAKER_SEPARATION_UNAVAILABLE_REASONS,
  TranscriptionLanguageMetadata,
} from '@/lib/constants/transcriptionLanguages';
import english from '@/messages/en.json';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('next-intl');
vi.mock('@/client/hooks/settings/useSettings', () => ({
  useSettings: () => ({ ttsSettings: {} }),
}));
vi.mock('@/client/hooks/useM365Enabled', () => ({
  useM365Enabled: () => ({ transcriptionEnabled: false }),
}));
vi.mock('@/client/stores/artifactStore', () => ({
  useArtifactStore: () => ({ openArtifact: vi.fn(), openDocument: vi.fn() }),
}));
vi.mock('@/client/stores/settingsStore', () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) =>
    selector({ m365Connected: false }),
}));
vi.mock('@/components/Chat/ChatInput/M365FilePickerModal', () => ({
  default: () => null,
}));
vi.mock('@/components/Markdown/StreamdownWithCodeButtons', () => ({
  StreamdownWithCodeButtons: ({ children }: { children: React.ReactNode }) =>
    children,
}));
vi.mock('@/components/Markdown/CitationStreamdown', () => ({
  CitationStreamdown: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/components/Chat/ChatMessages/TranslationDropdown', () => ({
  TranslationDropdown: ({
    isOpen,
    onSelectLanguage,
  }: {
    isOpen: boolean;
    onSelectLanguage: (locale: string) => void;
  }) =>
    isOpen ? (
      <button onClick={() => onSelectLanguage('fr')}>Choose French</button>
    ) : null,
}));
const translateTextMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/translation/translationService', () => ({
  translateText: translateTextMock,
}));

const HINT =
  'Choose the recording language above. Speakers can only be separated when it is set.';

/** jsdom's Blob has no text(); FileReader reads it. */
function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <NextIntlClientProvider locale="en" messages={english}>
      {children}
    </NextIntlClientProvider>
  );
}

/** Holds one file's options and reports every state to `onState`. */
function OptionsHarness({
  initial,
  onState,
}: {
  initial?: Partial<FilePreview>;
  onState: (preview: FilePreview) => void;
}) {
  const [files, setFiles] = useState<FilePreview[]>([
    {
      name: 'Weekly sync (2026-11-30).mp4',
      previewUrl: '',
      type: 'video/mp4',
      status: 'completed',
      ...initial,
    } as FilePreview,
  ]);
  onState(files[0]);
  return (
    <TranscriptionOptions filePreview={files[0]} setFilePreviews={setFiles} />
  );
}

function renderOptions(initial?: Partial<FilePreview>) {
  const onState = vi.fn();
  render(<OptionsHarness initial={initial} onState={onState} />, {
    wrapper: Wrapper,
  });
  const latest = (): FilePreview => onState.mock.lastCall![0];
  return { latest };
}

describe('Separate speakers upload option', () => {
  it('is off by default and leaves the engine alone', () => {
    const { latest } = renderOptions();
    const checkbox = screen.getByRole('checkbox', {
      name: 'Separate speakers',
    });
    expect(checkbox).not.toBeChecked();
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    expect(latest().separateSpeakers).toBeUndefined();
    expect(latest().transcriptionEngine).toBeUndefined();
  });

  it('is operable from the keyboard and says a language is needed', async () => {
    const user = userEvent.setup();
    const { latest } = renderOptions();
    const checkbox = screen.getByRole('checkbox', {
      name: 'Separate speakers',
    });

    await user.tab(); // language selector
    await user.tab();
    expect(checkbox).toHaveFocus();
    await user.keyboard(' ');

    expect(checkbox).toBeChecked();
    expect(latest().separateSpeakers).toBe(true);
    // The engine selection is the user's own and is never written here.
    expect(latest().transcriptionEngine).toBeUndefined();
    // The hint is visible, announced, and tied to the checkbox.
    const hint = screen.getByRole('status');
    expect(hint).toHaveTextContent(HINT);
    expect(checkbox).toHaveAccessibleDescription(HINT);

    // Space again turns it off.
    await user.keyboard(' ');
    expect(checkbox).not.toBeChecked();
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    expect(latest().separateSpeakers).toBeUndefined();
    expect(latest().transcriptionEngine).toBeUndefined();
  });

  it('shows Azure Speech while checked and gives Whisper back when unchecked', async () => {
    const user = userEvent.setup();
    // English, engine left on Whisper, instructions typed for it.
    const { latest } = renderOptions({
      transcriptionLanguage: 'en',
      transcriptionPrompt: 'Names: Ada Lovelace, Grace Hopper',
    });
    const engine = screen.getByRole('combobox', {
      name: 'Transcription service',
    });
    const checkbox = screen.getByRole('checkbox', {
      name: 'Separate speakers',
    });
    expect(engine).toHaveValue('whisper');

    await user.click(checkbox);
    // The selector tells the truth about what will transcribe...
    expect(engine).toHaveValue('azureSpeech');
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    expect(latest()).toMatchObject({
      transcriptionLanguage: 'en',
      separateSpeakers: true,
    });
    // ...without overwriting the user's selection.
    expect(latest().transcriptionEngine).toBeUndefined();

    // Changing their mind puts them back exactly where they were: Whisper,
    // which receives the typed instructions.
    await user.click(checkbox);
    expect(checkbox).not.toBeChecked();
    expect(engine).toHaveValue('whisper');
    expect(latest().separateSpeakers).toBeUndefined();
    expect(latest().transcriptionEngine).toBeUndefined();
    expect(latest().transcriptionPrompt).toBe(
      'Names: Ada Lovelace, Grace Hopper',
    );
  });

  it('keeps an Azure Speech selection the user made themselves when unchecked', async () => {
    const user = userEvent.setup();
    const { latest } = renderOptions({
      transcriptionLanguage: 'en',
      transcriptionEngine: 'azureSpeech',
    });
    const engine = screen.getByRole('combobox', {
      name: 'Transcription service',
    });
    const checkbox = screen.getByRole('checkbox', {
      name: 'Separate speakers',
    });

    await user.click(checkbox);
    await user.click(checkbox);
    expect(checkbox).not.toBeChecked();
    expect(engine).toHaveValue('azureSpeech');
    expect(latest().transcriptionEngine).toBe('azureSpeech');
  });

  describe('suggested for a Teams recording', () => {
    it('stays unchecked, with the hint, until a language is chosen', () => {
      const { latest } = renderOptions({ speakerSeparationSuggested: true });
      const checkbox = screen.getByRole('checkbox', {
        name: 'Separate speakers',
      });
      // Sent as it is, the recording is transcribed exactly as usual.
      expect(checkbox).not.toBeChecked();
      expect(latest().separateSpeakers).toBeUndefined();
      expect(latest().transcriptionEngine).toBeUndefined();
      expect(screen.getByRole('status')).toHaveTextContent(HINT);
      expect(checkbox).toHaveAccessibleDescription(HINT);
    });

    it('switches on with a covered language and not with an uncovered one', () => {
      const { latest } = renderOptions({ speakerSeparationSuggested: true });
      const language = screen.getByRole('combobox', {
        name: 'Recording language',
      });

      // Haitian Creole has no Azure Speech locale: nothing to switch on.
      fireEvent.change(language, { target: { value: 'ht' } });
      expect(latest().separateSpeakers).toBeUndefined();
      expect(
        screen.queryByRole('checkbox', { name: 'Separate speakers' }),
      ).not.toBeInTheDocument();

      fireEvent.change(language, { target: { value: 'en' } });
      expect(
        screen.getByRole('checkbox', { name: 'Separate speakers' }),
      ).toBeChecked();
      expect(latest().separateSpeakers).toBe(true);
      expect(screen.queryByText(HINT)).not.toBeInTheDocument();
      expect(
        screen.getByRole('combobox', { name: 'Transcription service' }),
      ).toHaveValue('azureSpeech');
    });

    it('is not switched back on once the user turned it off', async () => {
      const user = userEvent.setup();
      const { latest } = renderOptions({ speakerSeparationSuggested: true });
      const language = screen.getByRole('combobox', {
        name: 'Recording language',
      });
      fireEvent.change(language, { target: { value: 'en' } });
      await user.click(
        screen.getByRole('checkbox', { name: 'Separate speakers' }),
      );
      expect(latest().separateSpeakers).toBeUndefined();
      expect(latest().speakerSeparationSuggested).toBeUndefined();

      fireEvent.change(language, { target: { value: 'fr' } });
      expect(
        screen.getByRole('checkbox', { name: 'Separate speakers' }),
      ).not.toBeChecked();
      expect(latest().separateSpeakers).toBeUndefined();
    });

    it('is not suggested on an ordinary upload', () => {
      const { latest } = renderOptions();
      fireEvent.change(
        screen.getByRole('combobox', { name: 'Recording language' }),
        { target: { value: 'en' } },
      );
      expect(latest().separateSpeakers).toBeUndefined();
      expect(
        screen.getByRole('checkbox', { name: 'Separate speakers' }),
      ).not.toBeChecked();
    });
  });

  it('keeps the choice across covered languages and drops it with the engine', () => {
    const { latest } = renderOptions({ separateSpeakers: true });
    const language = screen.getByRole('combobox', {
      name: 'Recording language',
    });
    const checkbox = (): HTMLElement =>
      screen.getByRole('checkbox', { name: 'Separate speakers' });
    // Checked before a language was chosen: checked, with the hint.
    expect(checkbox()).toBeChecked();
    expect(screen.getByText(HINT)).toBeInTheDocument();

    fireEvent.change(language, { target: { value: 'fr' } });
    expect(checkbox()).toBeChecked();
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
    expect(
      screen.getByRole('combobox', { name: 'Transcription service' }),
    ).toHaveValue('azureSpeech');

    // Back to automatic detection: still chosen, hint returns.
    fireEvent.change(language, { target: { value: '' } });
    expect(checkbox()).toBeChecked();
    expect(screen.getByText(HINT)).toBeInTheDocument();
    expect(latest().transcriptionEngine).toBeUndefined();

    // Choosing Whisper in the engine selector gives the choice up.
    fireEvent.change(language, { target: { value: 'fr' } });
    fireEvent.change(
      screen.getByRole('combobox', { name: 'Transcription service' }),
      { target: { value: 'whisper' } },
    );
    expect(checkbox()).not.toBeChecked();
    expect(latest().separateSpeakers).toBeUndefined();
    expect(latest().transcriptionEngine).toBeUndefined();
  });

  it('is not offered for a language Azure Speech does not cover', () => {
    const { latest } = renderOptions({
      separateSpeakers: true,
      transcriptionEngine: 'azureSpeech',
    });
    // Haitian Creole has no Azure Speech locale.
    fireEvent.change(
      screen.getByRole('combobox', { name: 'Recording language' }),
      { target: { value: 'ht' } },
    );
    expect(
      screen.queryByRole('checkbox', { name: 'Separate speakers' }),
    ).not.toBeInTheDocument();
    expect(latest().separateSpeakers).toBeUndefined();
    expect(latest().transcriptionEngine).toBeUndefined();
  });
});

describe('speakers-not-separated caution', () => {
  it('shows on a finished transcript, alone or next to the language caution', () => {
    const { rerender } = render(
      <TranscriptionLanguageWarning
        metadata={{
          language: '',
          officiallySupported: true,
          speakerSeparationUnavailable: 'noLanguage',
        }}
        result
      />,
      { wrapper: Wrapper },
    );
    const only = screen.getByRole('status');
    expect(only).toHaveTextContent('Speakers not separated');
    expect(only).toHaveTextContent('transcribed without speaker labels');

    rerender(
      <TranscriptionLanguageWarning
        metadata={{
          language: 'so',
          officiallySupported: false,
          speakerSeparationUnavailable: 'notConfigured',
        }}
        result
      />,
    );
    const both = screen.getAllByRole('status');
    expect(both).toHaveLength(2);
    expect(both[0]).toHaveTextContent('Experimental language');
    expect(both[1]).toHaveTextContent('Speakers not separated');
  });

  const renderCaution = (
    speakerSeparationUnavailable: unknown,
  ): HTMLElement => {
    render(
      <TranscriptionLanguageWarning
        metadata={
          {
            language: 'en',
            officiallySupported: true,
            speakerSeparationUnavailable,
          } as TranscriptionLanguageMetadata
        }
        result
      />,
      { wrapper: Wrapper },
    );
    return screen.getByRole('status');
  };

  it('has its own wording for every reason', () => {
    const bodies = SPEAKER_SEPARATION_UNAVAILABLE_REASONS.map(
      (reason) => english.transcription.speakersNotSeparatedReasons[reason],
    );
    expect(new Set(bodies).size).toBe(bodies.length);
    for (const body of bodies) {
      expect(body).toMatch(
        /^This recording was transcribed without speaker labels because /,
      );
      // Copy rules: no em dashes.
      expect(body).not.toMatch(/\u2014/);
    }
  });

  it('advises choosing a language only when none was chosen, and says a resend is charged', () => {
    const caution = renderCaution('noLanguage');
    expect(caution).toHaveTextContent(
      'choose the language and send the recording again',
    );
    expect(caution).toHaveTextContent(
      'counts against your transcription allowance a second time',
    );
  });

  it.each(['notConfigured', 'unsupportedLanguage'])(
    'does not advise sending again when that cannot help (%s)',
    (reason) => {
      const caution = renderCaution(reason);
      expect(caution).toHaveTextContent(
        'Sending it again will not change this',
      );
      expect(caution).not.toHaveTextContent(/choose the language/i);
    },
  );

  it.each(['tooLarge', 'tooLong'])(
    'advises a shorter part, not a language, for %s',
    (reason) => {
      const caution = renderCaution(reason);
      expect(caution).toHaveTextContent('send a shorter part of the recording');
      expect(caution).toHaveTextContent('transcription allowance');
      expect(caution).not.toHaveTextContent(/choose the language/i);
    },
  );

  it('uses the general wording for metadata stored before reasons existed', () => {
    const caution = renderCaution(true);
    expect(caution).toHaveTextContent('Speakers not separated');
    expect(caution).toHaveTextContent(
      english.transcription.speakersNotSeparatedWarning,
    );
    expect(caution).not.toHaveTextContent(/send the recording again/i);
  });

  it('stays silent when separation ran or was never asked for', () => {
    render(
      <TranscriptionLanguageWarning
        metadata={{
          language: 'en',
          officiallySupported: true,
          engine: 'azureSpeech',
        }}
        result
      />,
      { wrapper: Wrapper },
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('opens from the keyboard in the compact file panel form', async () => {
    const user = userEvent.setup();
    render(
      <TranscriptionLanguageWarning
        metadata={{
          language: 'en',
          officiallySupported: true,
          speakerSeparationUnavailable: 'tooLong',
        }}
        compact
        result
      />,
      { wrapper: Wrapper },
    );
    const trigger = screen.getByRole('button', {
      name: 'Speakers not separated',
    });
    await user.tab();
    expect(trigger).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(
      document.getElementById(trigger.getAttribute('aria-controls')!),
    ).toBeVisible();
  });
});

describe('TranscriptViewer speaker paragraphs', () => {
  const clipboardWrite = vi.fn().mockResolvedValue(undefined);
  const DIARIZED =
    'Speaker 1: Good afternoon. Shall we start?\n\nSpeaker 2: Yes. The report first! Ready?\n\nSpeaker 1: Agreed.';
  const TEAMS =
    "Ada Lovelace: We should ship the geo report Friday. Before the offsite.\n\nGrace Hopper: Agreed. I'll draft the summary.";

  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWrite },
    });
    clipboardWrite.mockClear();
    translateTextMock.mockReset();
  });

  const paragraphs = (): HTMLElement[] =>
    screen.queryAllByTestId('transcript-speaker-paragraph');

  it.each([
    ['numbered speakers', DIARIZED, ['Speaker 1:', 'Speaker 2:', 'Speaker 1:']],
    ['real names', TEAMS, ['Ada Lovelace:', 'Grace Hopper:']],
  ])(
    'keeps each paragraph whole with a bold label for %s',
    (_name, transcript, labels) => {
      render(
        <TranscriptViewer filename="meeting.mp4" transcript={transcript} />,
        {
          wrapper: Wrapper,
        },
      );
      const rendered = paragraphs();
      const expected = transcript.split('\n\n');
      // One element per paragraph, its text exactly the plain paragraph:
      // nothing is broken at the sentence ends inside it.
      expect(rendered.map((element) => element.textContent)).toEqual(expected);
      rendered.forEach((element, index) => {
        const label = element.querySelector('strong');
        expect(label).toHaveTextContent(labels[index]);
        expect(label).toHaveClass('font-bold');
        // The label comes first in the paragraph, in reading order.
        expect(element.firstElementChild).toBe(label);
        expect(element.textContent).not.toContain('\n');
      });
    },
  );

  it('still breaks ordinary prose after every sentence', () => {
    render(
      <TranscriptViewer
        filename="dictation.mp3"
        transcript="Note: buy a stethoscope. Call the clinic! Is it open? Yes."
      />,
      { wrapper: Wrapper },
    );
    expect(paragraphs()).toHaveLength(0);
    expect(screen.getByText(/buy a stethoscope/).textContent).toBe(
      'Note: buy a stethoscope.\n\nCall the clinic!\n\nIs it open?\n\nYes.',
    );
  });

  it('copies and downloads the plain text, unchanged', async () => {
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:download');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    render(<TranscriptViewer filename="meeting.mp4" transcript={DIARIZED} />, {
      wrapper: Wrapper,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Copy', exact: true }));
    await waitFor(() =>
      expect(clipboardWrite).toHaveBeenLastCalledWith(DIARIZED),
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'Download', exact: true }),
    );
    expect(click).toHaveBeenCalledOnce();
    expect(await readBlobText(createObjectURL.mock.calls[0][0])).toBe(DIARIZED);
    click.mockRestore();
  });

  it('translates the plain text and keeps paragraphs in the translation', async () => {
    translateTextMock.mockResolvedValue({
      success: true,
      data: {
        translatedText:
          'Orateur 1 : Bon après-midi. On commence ?\n\nOrateur 2 : Oui. Le rapport d’abord !',
      },
    });
    render(<TranscriptViewer filename="meeting.mp4" transcript={DIARIZED} />, {
      wrapper: Wrapper,
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'Translate', exact: true }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Choose French' }));
    await screen.findByText(/Translated to/);

    expect(translateTextMock).toHaveBeenCalledWith({
      sourceText: DIARIZED,
      targetLocale: 'fr',
    });
    expect(paragraphs().map((element) => element.textContent)).toEqual([
      'Orateur 1 : Bon après-midi. On commence ?',
      'Orateur 2 : Oui. Le rapport d’abord !',
    ]);
    expect(paragraphs()[0].querySelector('strong')).toHaveTextContent(
      'Orateur 1 :',
    );
  });

  describe('in another interface language', () => {
    const frenchMessages = {
      ...english,
      transcript: { ...english.transcript, speakerLabel: 'Orateur {number}' },
    };
    const FRENCH_MEETING =
      'Speaker 1: Bonjour. On commence ?\n\nSpeaker 2: Oui, le rapport d’abord.';
    const LOCALIZED =
      'Orateur 1: Bonjour. On commence ?\n\nOrateur 2: Oui, le rapport d’abord.';

    const renderFrench = (transcript: string): void => {
      render(
        <TranscriptViewer filename="reunion.mp4" transcript={transcript} />,
        {
          wrapper: ({ children }: { children: React.ReactNode }) => (
            <NextIntlClientProvider locale="fr" messages={frenchMessages}>
              {children}
            </NextIntlClientProvider>
          ),
        },
      );
    };

    it('shows and copies unnamed speakers in that language', async () => {
      renderFrench(FRENCH_MEETING);
      expect(paragraphs().map((element) => element.textContent)).toEqual(
        LOCALIZED.split('\n\n'),
      );
      expect(paragraphs()[0].querySelector('strong')).toHaveTextContent(
        'Orateur 1:',
      );
      // What is copied is what is shown.
      fireEvent.click(
        screen.getByRole('button', { name: 'Copy', exact: true }),
      );
      await waitFor(() =>
        expect(clipboardWrite).toHaveBeenLastCalledWith(LOCALIZED),
      );
    });

    it('leaves the names of real people alone', () => {
      renderFrench(TEAMS);
      expect(paragraphs().map((element) => element.textContent)).toEqual(
        TEAMS.split('\n\n'),
      );
    });
  });
});
