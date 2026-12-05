/**
 * A cheap guess at whether a message asks about the user's own Microsoft
 * 365 account ("did Ana reply to my email?", "what's on my calendar?").
 *
 * It decides one thing only: whether to show the "Microsoft 365 is off"
 * hint beside the composer when the user has switched the toolset off. It
 * runs in the browser on text the user just typed, costs no tokens, and is
 * allowed to be wrong in both directions: a missed hint loses nothing, and
 * a stray one is a muted bubble the user can dismiss or turn off for good.
 * When Microsoft 365 is on, the model decides, not this.
 *
 * A match needs the user's own thing: an account noun the message claims
 * with a possessive ("my inbox"), or a question about someone's reply or
 * the user's availability. A bare product name does not match, so "how do
 * I mute a channel in Teams?" stays quiet.
 *
 * The same rule holds for meetings: a question about what was said in a
 * meeting matches only when the meeting is the user's own, which the
 * message shows by claiming it ("our call"), by dating it as something
 * recent ("yesterday's call", "the briefing this morning") or by placing
 * the user in it ("what did we agree", "the meeting I had"). "What was
 * decided at the Yalta conference?" and "how do I get a transcript of a
 * Zoom call?" stay quiet.
 */

/** What a language calls the things in an account, and how it claims them. */
interface AccountWording {
  /** Possessives that claim the noun: "my", "mi", "mon". */
  possessive: string;
  /** Account nouns, as regex alternatives. */
  nouns: string;
  /** Whole-message cues that need no possessive. */
  cues: RegExp[];
}

/** A gathering that Teams can have a transcript of. */
const MEETING = '(?:meeting|call|sync|briefing|stand-?up)';
const WEEKDAY = '(?:mon|tues|wednes|thurs|fri|satur|sun)day';
/** A recent moment, as people date a meeting they took part in. */
const RECENT = `(?:yesterday|today|tonight|this (?:morning|afternoon|evening|week)|last (?:night|week|month)|(?:last |this )?${WEEKDAY})`;
/**
 * A meeting the message marks as the user's own: claimed ("our budget
 * call") or dated as recent ("yesterday's call", "Monday's Teams meeting").
 * Up to two words may sit between the marker and the noun.
 */
const OWN_MEETING = `(?:my|our|${RECENT}(?:['’]s)?)\\s+(?:[\\w'’-]+\\s+){0,2}${MEETING}`;
/** What one asks about a meeting that took place. */
const ASKED_OF_MEETING =
  '(?:decided?|agreed?|discuss(?:ed)?|said|talk(?:ed)? about|came out of)';

/**
 * Whole-message cues for "what happened in my meeting", answered from its
 * Teams transcript. Every one of them needs the user's own meeting (see
 * the file header), so a question about someone else's meeting, a quote
 * or how a product works does not match.
 */
const OWN_MEETING_CUES: RegExp[] = [
  // "What was decided in yesterday's coordination call?"
  new RegExp(
    `\\b(?:what|who|did)\\b.{0,80}\\b${ASKED_OF_MEETING}\\b.{0,60}\\b${OWN_MEETING}\\b`,
    'i',
  ),
  // "What did we agree in the budget call?"
  new RegExp(
    `\\b(?:what|who|did)\\b.{0,30}\\b(?:we|i)\\b.{0,30}\\b${ASKED_OF_MEETING}\\b.{0,60}\\b${MEETING}\\b`,
    'i',
  ),
  // "What was discussed in the briefing this morning?"
  new RegExp(
    `\\b(?:what|who|did)\\b.{0,80}\\b${ASKED_OF_MEETING}\\b.{0,60}\\b${MEETING}\\b.{0,20}\\b${RECENT}\\b`,
    'i',
  ),
  // "I missed the security sync", "the meeting I had with Fatima".
  new RegExp(`\\bi missed\\b.{1,40}\\b${MEETING}\\b`, 'i'),
  new RegExp(`\\b${MEETING} (?:i|we) (?:had|missed|attended)\\b`, 'i'),
  // "The transcript of Monday's Teams meeting".
  new RegExp(`\\btranscript of\\b.{0,20}\\b${OWN_MEETING}\\b`, 'i'),
];

const WORDINGS: AccountWording[] = [
  {
    possessive: 'my|our',
    nouns:
      'inbox|e-?mails?|mail(?:box)?|messages|calendar|meetings?|schedule|agenda|teams chats?|chats|onedrive|sharepoint|files|to-?do(?: list)?|tasks',
    cues: [
      /\b(?:did|has|have)\b.{1,40}\b(?:repl(?:y|ied)|respond(?:ed)?|answer(?:ed)?|g[eo]t back)\b.{0,20}\b(?:me|us)\b/i,
      /\b(?:when|am) (?:am )?i (?:free|available|busy)\b/i,
      /\bshared with me\b/i,
      /\bwhat did i miss\b/i,
      ...OWN_MEETING_CUES,
    ],
  },
  {
    possessive: 'mi|mis|nuestro|nuestra|nuestros|nuestras',
    nouns:
      'bandeja(?: de entrada)?|correos?|mensajes|calendario|reuni(?:ón|on|ones)|agenda|chats|archivos|tareas',
    cues: [
      /\bme ha(?:n)? (?:respondido|contestado|escrito)\b/i,
      /\bqué (?:reuniones|citas) tengo\b/i,
    ],
  },
  {
    possessive: 'mon|ma|mes|notre|nos',
    nouns:
      'boîte(?: de réception)?|boite(?: de reception)?|courriels?|e-?mails?|mails?|messages|calendrier|agenda|réunions?|reunions?|fichiers|tâches|taches',
    cues: [
      /\bm['’]a(?:-t-(?:il|elle))? (?:répondu|repondu|écrit|ecrit)\b/i,
      /\bqu['’]est-ce que j['’]ai reçu\b/i,
    ],
  },
];

const PATTERNS: RegExp[] = WORDINGS.flatMap((wording) => [
  new RegExp(
    `(?:^|[^\\p{L}])(?:${wording.possessive})\\s+(?:\\p{L}+\\s+){0,2}(?:${wording.nouns})(?:$|[^\\p{L}])`,
    'iu',
  ),
  ...wording.cues,
]);

/** Longer text is a pasted document, not a request about the account. */
const MAX_REQUEST_CHARS = 400;

/**
 * Whether `text` reads as a request about the user's own account.
 *
 * @param text - The message the user typed.
 * @returns true when a hint about Microsoft 365 being off would be relevant.
 */
export function looksLikeAccountRequest(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_REQUEST_CHARS) return false;
  return PATTERNS.some((pattern) => pattern.test(trimmed));
}
