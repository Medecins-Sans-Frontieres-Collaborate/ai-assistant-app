/**
 * The shared "Name: text" paragraph convention: writing it (Teams transcripts,
 * Azure Speech diarization) and recognising it (TranscriptViewer).
 */
import {
  MIN_LABELLED_PARAGRAPHS,
  MIN_LABELLED_PARAGRAPH_SHARE,
  SPEAKER_LABEL_MAX_LENGTH,
  SPEAKER_PARAGRAPH_SEPARATOR,
  buildSpeakerParagraphs,
  genericSpeakerLabel,
  localizeGenericSpeakerLabels,
  parseSpeakerParagraphs,
} from '@/lib/utils/shared/transcription/speakerParagraphs';

import { describe, expect, it } from 'vitest';

describe('buildSpeakerParagraphs', () => {
  it('merges consecutive turns of one speaker and separates speakers by a blank line', () => {
    expect(
      buildSpeakerParagraphs([
        { speaker: 'Speaker 1', text: 'Good afternoon.' },
        { speaker: 'Speaker 1', text: 'Shall we start?' },
        { speaker: 'Speaker 2', text: 'Yes. The report first.' },
        { speaker: 'Speaker 1', text: 'Agreed.' },
      ]),
    ).toBe(
      'Speaker 1: Good afternoon. Shall we start?\n\nSpeaker 2: Yes. The report first.\n\nSpeaker 1: Agreed.',
    );
  });

  it('leaves a turn with no speaker unlabelled and skips empty turns', () => {
    expect(
      buildSpeakerParagraphs([
        { speaker: 'Ada Lovelace', text: 'First point.' },
        { speaker: 'Ada Lovelace', text: '   ' },
        { speaker: '', text: '(inaudible)' },
        { speaker: 'Ada Lovelace', text: 'Second point.' },
      ]),
    ).toBe(
      'Ada Lovelace: First point.\n\n(inaudible)\n\nAda Lovelace: Second point.',
    );
  });

  it('returns an empty string when nothing was said', () => {
    expect(buildSpeakerParagraphs([])).toBe('');
    expect(buildSpeakerParagraphs([{ speaker: 'Speaker 1', text: '' }])).toBe(
      '',
    );
  });
});

describe('parseSpeakerParagraphs', () => {
  it('reads back what buildSpeakerParagraphs wrote, text unchanged', () => {
    const text = buildSpeakerParagraphs([
      { speaker: 'Speaker 1', text: 'Good afternoon. Shall we start?' },
      { speaker: 'Speaker 2', text: 'Yes. At 10:30: the report.' },
    ]);
    const paragraphs = parseSpeakerParagraphs(text);
    expect(paragraphs).toEqual([
      { label: 'Speaker 1:', body: ' Good afternoon. Shall we start?' },
      { label: 'Speaker 2:', body: ' Yes. At 10:30: the report.' },
    ]);
    expect(
      paragraphs
        ?.map((paragraph) => paragraph.label + paragraph.body)
        .join(SPEAKER_PARAGRAPH_SEPARATOR),
    ).toBe(text);
  });

  it('accepts real display names, including ones with punctuation', () => {
    expect(
      parseSpeakerParagraphs(
        "Dr. Grace Hopper (Navy): Agreed. I'll draft it.\n\nO'Neil, Seán: Thanks.",
      ),
    ).toEqual([
      { label: 'Dr. Grace Hopper (Navy):', body: " Agreed. I'll draft it." },
      { label: "O'Neil, Seán:", body: ' Thanks.' },
    ]);
  });

  it('keeps an unlabelled paragraph among labelled ones', () => {
    expect(
      parseSpeakerParagraphs(
        'Ada Lovelace: One.\n\n(inaudible)\n\nGrace Hopper: Two.',
      ),
    ).toEqual([
      { label: 'Ada Lovelace:', body: ' One.' },
      { label: '', body: '(inaudible)' },
      { label: 'Grace Hopper:', body: ' Two.' },
    ]);
  });

  it('recognises translated labels (space before the colon, full-width colon)', () => {
    expect(
      parseSpeakerParagraphs('Orateur 1 : Bonjour.\n\nOrateur 2 : Merci.'),
    ).toEqual([
      { label: 'Orateur 1 :', body: ' Bonjour.' },
      { label: 'Orateur 2 :', body: ' Merci.' },
    ]);
    expect(
      parseSpeakerParagraphs('发言人 1：你好。\n\n发言人 2：谢谢。'),
    ).toEqual([
      { label: '发言人 1：', body: '你好。' },
      { label: '发言人 2：', body: '谢谢。' },
    ]);
  });

  it('does not treat ordinary prose as a speaker transcript', () => {
    // No blank lines at all (a Whisper transcript).
    expect(
      parseSpeakerParagraphs('Hello there. This is a dictation. Thank you.'),
    ).toBeNull();
    // One paragraph that merely starts like a label.
    expect(
      parseSpeakerParagraphs('Note: the meeting moved. See you there.'),
    ).toBeNull();
    // A time, a URL and a question are not labels.
    expect(
      parseSpeakerParagraphs(
        '10:30 we met.\n\nhttps://example.org/a is the link.\n\nReally? Yes: it is.',
      ),
    ).toBeNull();
    expect(parseSpeakerParagraphs('')).toBeNull();
  });

  it('brackets the minimum number of labelled paragraphs', () => {
    const labelled = (count: number): string =>
      Array.from(
        { length: count },
        (_, index) => `Speaker ${index + 1}: Words.`,
      ).join('\n\n');
    expect(
      parseSpeakerParagraphs(labelled(MIN_LABELLED_PARAGRAPHS - 1)),
    ).toBeNull();
    expect(
      parseSpeakerParagraphs(labelled(MIN_LABELLED_PARAGRAPHS)),
    ).toHaveLength(MIN_LABELLED_PARAGRAPHS);
  });

  it('brackets the labelled share of paragraphs', () => {
    expect(MIN_LABELLED_PARAGRAPH_SHARE).toBe(0.5);
    const two = 'Speaker 1: One.\n\nSpeaker 2: Two.';
    // Exactly half labelled qualifies; one paragraph more of prose does not.
    expect(
      parseSpeakerParagraphs(`${two}\n\nPlain one.\n\nPlain two.`),
    ).toHaveLength(4);
    expect(
      parseSpeakerParagraphs(
        `${two}\n\nPlain one.\n\nPlain two.\n\nPlain three.`,
      ),
    ).toBeNull();
  });

  it('brackets the label length limit', () => {
    const fits = 'N'.repeat(SPEAKER_LABEL_MAX_LENGTH - 1);
    const tooLong = 'N'.repeat(SPEAKER_LABEL_MAX_LENGTH);
    expect(
      parseSpeakerParagraphs(`${fits}: One.\n\n${fits}: Two.`)?.[0].label,
    ).toBe(`${fits}:`);
    expect(
      parseSpeakerParagraphs(`${tooLong}: One.\n\n${tooLong}: Two.`),
    ).toBeNull();
  });
});

describe('localizeGenericSpeakerLabels', () => {
  const french = (speakerNumber: number): string => `Orateur ${speakerNumber}`;
  const DIARIZED = [
    `${genericSpeakerLabel(1)}: Bonjour. On commence ?`,
    `${genericSpeakerLabel(2)}: Oui, le rapport d'abord.`,
    `${genericSpeakerLabel(1)}: D'accord.`,
  ].join(SPEAKER_PARAGRAPH_SEPARATOR);

  it('writes the stored label as "Speaker N"', () => {
    expect(genericSpeakerLabel(1)).toBe('Speaker 1');
    expect(genericSpeakerLabel(12)).toBe('Speaker 12');
  });

  it('rewrites every generic label and nothing of the speech', () => {
    expect(localizeGenericSpeakerLabels(DIARIZED, french)).toBe(
      "Orateur 1: Bonjour. On commence ?\n\nOrateur 2: Oui, le rapport d'abord.\n\nOrateur 1: D'accord.",
    );
  });

  it('leaves named speakers alone, including ones that only resemble the label', () => {
    const teams =
      'Ada Lovelace: Speaker 1: is how the recording labels me.\n\nSpeaker Jones: Noted.\n\nSpeaker 2 (guest): Hello.';
    expect(localizeGenericSpeakerLabels(teams, french)).toBe(teams);
  });

  it('rewrites generic labels next to named and unlabelled paragraphs', () => {
    expect(
      localizeGenericSpeakerLabels(
        'Speaker 1: Hello.\n\n(applause)\n\nGrace Hopper: Thank you.',
        french,
      ),
    ).toBe('Orateur 1: Hello.\n\n(applause)\n\nGrace Hopper: Thank you.');
  });

  it('returns the very same text when the labels are already the stored ones', () => {
    const spaced = DIARIZED.replace('\n\n', '\n\n\n');
    expect(localizeGenericSpeakerLabels(spaced, genericSpeakerLabel)).toBe(
      spaced,
    );
  });

  it('does not touch prose that is not a speaker transcript', () => {
    const prose = 'Speaker 1: is a label. This is one paragraph of notes.';
    expect(localizeGenericSpeakerLabels(prose, french)).toBe(prose);
  });
});
