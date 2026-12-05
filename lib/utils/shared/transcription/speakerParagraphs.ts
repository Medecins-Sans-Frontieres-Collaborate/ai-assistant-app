/**
 * The one definition of the app's speaker-attributed transcript text.
 *
 * Convention: a transcript with speakers is a list of paragraphs separated
 * by one blank line. A paragraph spoken by a known speaker starts with the
 * speaker label, a colon and a space ("Ada Lovelace: We should ship."), and
 * holds everything that speaker said until somebody else spoke. A paragraph
 * with no known speaker has no label.
 *
 * Writers (Teams transcripts in lib/services/m365/meetingTranscript.ts, Azure
 * Speech diarization in lib/services/transcription/fastTranscriptionService.ts)
 * build the text with `buildSpeakerParagraphs`. Readers (TranscriptViewer)
 * recognise it with `parseSpeakerParagraphs`. The text stays plain: it is
 * what the model, copy, download and translation all receive.
 */

/** Between a speaker label and what was said. */
export const SPEAKER_LABEL_SEPARATOR = ': ';

/** Between two paragraphs: one blank line. */
export const SPEAKER_PARAGRAPH_SEPARATOR = '\n\n';

/**
 * Longest text accepted as a speaker label when reading. Display names and
 * "Speaker 12" are far shorter; a longer run before a colon is prose.
 */
export const SPEAKER_LABEL_MAX_LENGTH = 80;

/**
 * Fewest labelled paragraphs for a text to count as a speaker transcript.
 * One paragraph that happens to start with "Note: ..." is ordinary prose.
 */
export const MIN_LABELLED_PARAGRAPHS = 2;

/**
 * Share of paragraphs that must carry a label for a text to count as a
 * speaker transcript. Teams leaves the occasional cue unattributed, so not
 * every paragraph has one, but prose with two "Term: definition" lines among
 * many plain paragraphs must not qualify.
 */
export const MIN_LABELLED_PARAGRAPH_SHARE = 0.5;

/**
 * The word of a generic speaker label ("Speaker 1"), used when a recording's
 * speakers are told apart but not named (Azure Speech diarization).
 *
 * The stored transcript always carries this English form: it is what the
 * model reads. `localizeGenericSpeakerLabels` swaps it for the interface
 * language where a person reads, copies or downloads the transcript.
 */
export const GENERIC_SPEAKER_LABEL_PREFIX = 'Speaker';

/** A generic label as stored: the prefix, one space, the speaker number. */
const GENERIC_SPEAKER_LABEL_REGEX = new RegExp(
  `^${GENERIC_SPEAKER_LABEL_PREFIX} (\\d+)$`,
);

/**
 * The stored label of an unnamed speaker.
 *
 * @param speakerNumber - 1 for the first person to speak, 2 for the second...
 * @returns "Speaker 1", "Speaker 2", ...
 */
export function genericSpeakerLabel(speakerNumber: number): string {
  return `${GENERIC_SPEAKER_LABEL_PREFIX} ${speakerNumber}`;
}

/** One uninterrupted stretch of speech. `speaker` is '' when unknown. */
export interface SpeakerTurn {
  speaker: string;
  text: string;
}

/** One paragraph of a speaker transcript, split for display. */
export interface SpeakerParagraph {
  /**
   * The label exactly as written, colon included ("Speaker 1:"), or '' for a
   * paragraph with no speaker.
   */
  label: string;
  /**
   * The rest of the paragraph exactly as written, leading space included, so
   * that `label + body` is the original paragraph.
   */
  body: string;
}

/**
 * A label, then a colon. The label starts with a letter or a digit and has no
 * colon or line break. An ASCII colon must be followed by whitespace, so a
 * time ("10:30 we met") or a URL is not a label. A full-width colon and a
 * space before the colon are accepted because machine translation of a
 * transcript produces both ("Orateur 1 : ...", "发言人 1：...").
 */
const LABELLED_PARAGRAPH_REGEX = new RegExp(
  `^([\\p{L}\\p{N}][^:：\\n]{0,${SPEAKER_LABEL_MAX_LENGTH - 2}}?(?:\\s?:(?=\\s)|：))([\\s\\S]*)$`,
  'u',
);

/**
 * Punctuation that ends a sentence and that a speaker label never contains.
 * A full stop is allowed: names carry them ("Dr. Grace Hopper").
 */
const SENTENCE_END_REGEX = /[!?。！？]/;

/**
 * Joins turns into speaker paragraphs, merging consecutive turns of the same
 * speaker into one paragraph.
 *
 * @param turns - Turns in spoken order. A turn with an empty `speaker` gets no
 *   label. Turns with empty text are skipped.
 * @returns The transcript text: paragraphs separated by one blank line, or ''
 *   when no turn has text.
 */
export function buildSpeakerParagraphs(turns: readonly SpeakerTurn[]): string {
  const paragraphs: string[] = [];
  let currentSpeaker: string | null = null;
  let currentParts: string[] = [];

  const flush = (): void => {
    if (currentParts.length === 0) return;
    const body = currentParts.join(' ');
    paragraphs.push(
      currentSpeaker
        ? `${currentSpeaker}${SPEAKER_LABEL_SEPARATOR}${body}`
        : body,
    );
    currentParts = [];
  };

  for (const turn of turns) {
    const text = turn.text.trim();
    if (!text) continue;
    if (turn.speaker !== currentSpeaker) {
      flush();
      currentSpeaker = turn.speaker;
    }
    currentParts.push(text);
  }
  flush();

  return paragraphs.join(SPEAKER_PARAGRAPH_SEPARATOR);
}

/**
 * Splits one paragraph into its label and body.
 *
 * @param paragraph - A paragraph with no blank line inside.
 * @returns The split paragraph; `label` is '' when it does not start with a
 *   speaker label.
 */
function splitParagraph(paragraph: string): SpeakerParagraph {
  const match = LABELLED_PARAGRAPH_REGEX.exec(paragraph);
  if (!match || SENTENCE_END_REGEX.test(match[1])) {
    return { label: '', body: paragraph };
  }
  return { label: match[1], body: match[2] };
}

/**
 * Reads a text as speaker paragraphs, if it is one.
 *
 * @param text - Transcript text, original or translated.
 * @returns The paragraphs in order, or null when the text is not a speaker
 *   transcript (fewer than `MIN_LABELLED_PARAGRAPHS` labelled paragraphs, or
 *   less than `MIN_LABELLED_PARAGRAPH_SHARE` of the paragraphs labelled).
 *   Joining `label + body` of every paragraph with
 *   `SPEAKER_PARAGRAPH_SEPARATOR` gives the trimmed text back, apart from
 *   runs of more than one blank line.
 */
export function parseSpeakerParagraphs(
  text: string,
): SpeakerParagraph[] | null {
  const paragraphs = text
    .trim()
    .split(/\r?\n(?:[ \t]*\r?\n)+/)
    .filter((paragraph) => paragraph.trim().length > 0)
    .map(splitParagraph);

  const labelled = paragraphs.filter((paragraph) => paragraph.label).length;
  if (
    labelled < MIN_LABELLED_PARAGRAPHS ||
    labelled / paragraphs.length < MIN_LABELLED_PARAGRAPH_SHARE
  ) {
    return null;
  }
  return paragraphs;
}

/**
 * Rewrites the generic labels of a speaker transcript ("Speaker 1:") in the
 * reader's language. Named speakers ("Ada Lovelace:") and the speech itself
 * are left exactly as written.
 *
 * @param text - Transcript text as stored.
 * @param formatLabel - Gives the label for a speaker number in the reader's
 *   language, without the colon ("Orateur 1").
 * @returns The text with every generic label replaced, or `text` itself,
 *   untouched, when it is not a speaker transcript, has no generic label, or
 *   the reader's labels are the stored ones (English).
 */
export function localizeGenericSpeakerLabels(
  text: string,
  formatLabel: (speakerNumber: number) => string,
): string {
  const paragraphs = parseSpeakerParagraphs(text);
  if (!paragraphs) return text;

  let changed = false;
  const localized = paragraphs.map((paragraph): string => {
    // The label ends with its colon (possibly after a space, or full-width).
    const colon = /\s?[:：]$/.exec(paragraph.label)?.[0] ?? '';
    const name = paragraph.label.slice(
      0,
      paragraph.label.length - colon.length,
    );
    const match = GENERIC_SPEAKER_LABEL_REGEX.exec(name);
    if (!match) return paragraph.label + paragraph.body;
    const label = formatLabel(Number(match[1]));
    if (label !== name) changed = true;
    return label + colon + paragraph.body;
  });
  return changed ? localized.join(SPEAKER_PARAGRAPH_SEPARATOR) : text;
}
