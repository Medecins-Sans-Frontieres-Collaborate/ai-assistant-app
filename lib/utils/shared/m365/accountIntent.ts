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
