/**
 * Deterministic signs that a message is an attempt to deceive, read from
 * what a mail listing already carries (sender, reply-to, subject, preview,
 * folder). No body is fetched and no model is asked, so screening a whole
 * period costs nothing beyond the listing itself.
 *
 * Convention, stated once: a STRONG sign is enough on its own; WEAK signs
 * are each common in honest mail (newsletters set a different reply-to,
 * finance teams write about invoices), so it takes WEAK_SIGNS_NEEDED of
 * them together. The deeper per-message screen that reads bodies and
 * headers is mailScreen.ts; this one decides what a triage points out.
 */
import {
  extractDomain,
  lookalikeDomainReason,
} from '@/lib/services/m365/tools/mailScreen';

export type SuspicionKind =
  | 'lookalike'
  | 'nameSpoof'
  | 'replyTo'
  | 'credentials'
  | 'payment'
  | 'junkFolder';

export interface SuspicionSign {
  kind: SuspicionKind;
  strength: 'strong' | 'weak';
  /** One short clause for the user; quotes domains only, never content. */
  reason: string;
}

/** How many weak signs together make a message suspicious. */
export const WEAK_SIGNS_NEEDED = 2;

/** What the screen reads about one message. */
export interface SuspicionFacts {
  fromName: string;
  fromAddress: string;
  replyToAddress?: string;
  subject: string;
  preview: string;
  /** Outlook filed the message in Junk Email. */
  inJunk: boolean;
}

/**
 * Wording that asks the reader to sign in, confirm or unlock an account.
 * English, French and Spanish, like the rest of the mail heuristics.
 */
const CREDENTIALS_RE =
  /\b(verify|confirm|validate|update|re-?activate|unlock)\s+(your|the)\s+(account|password|identity|mailbox|credentials)\b|\bpassword\s+(expires?|expired|will expire|reset required)\b|\b(mailbox|storage)\s+(is\s+)?(full|almost full|suspended)\b|\baccount\s+(has been\s+|is\s+|will be\s+)?(suspended|locked|deactivated|disabled)\b|\b(v[ée]rifiez|confirmez|validez)\s+votre\s+(compte|mot de passe|identit[ée])\b|\bvotre\s+(compte|bo[îi]te)\s+(a [ée]t[ée]|sera|est)\s+(suspendue?|bloqu[ée]e?|d[ée]sactiv[ée]e?)\b|\b(verifique|confirme|valide|actualice)\s+su\s+(cuenta|contrase[ñn]a|identidad)\b|\bsu\s+(cuenta|buz[óo]n)\s+(ha sido|ser[áa]|est[áa])\s+(suspendid[ao]|bloquead[ao]|desactivad[ao])\b/i;

/** Wording that moves money somewhere new or asks for it urgently. */
const PAYMENT_RE =
  /\bgift\s*cards?\b|\b(wire|bank)\s+transfer\b.{0,40}\b(urgent|today|immediately|asap)\b|\b(urgent|immediate|overdue)\s+(payment|invoice|transfer)\b|\b(new|changed|updated)\s+(bank|banking|account|payment)\s+(details|information)\b|\bcartes?\s+cadeaux?\b|\b(nouvelles?|changement de)\s+coordonn[ée]es\s+bancaires\b|\b(paiement|virement)\s+urgent\b|\btarjetas?\s+de\s+regalo\b|\b(nuevos?|cambio de)\s+datos\s+bancarios\b|\b(pago|transferencia)\s+urgente\b/i;

/** `news.example.org` and `example.org` are the same sender for our purposes. */
function relatedDomains(a: string, b: string): boolean {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/**
 * Every sign of deception on one message.
 *
 * @param facts - Sender, reply-to, subject, preview and folder.
 * @param userDomain - The user's own mail domain (lowercased), or null
 *   when unknown; the imitation check is skipped without it.
 * @returns The signs found, strongest first; empty when there are none.
 */
export function suspicionSigns(
  facts: SuspicionFacts,
  userDomain: string | null,
): SuspicionSign[] {
  const signs: SuspicionSign[] = [];
  const fromDomain = extractDomain(facts.fromAddress);

  const lookalike = lookalikeDomainReason(fromDomain, userDomain);
  if (lookalike) {
    signs.push({ kind: 'lookalike', strength: 'strong', reason: lookalike });
  }

  // "ceo@example.org" as a display name over a different real address.
  const namedDomain = extractDomain(facts.fromName);
  if (namedDomain && fromDomain && !relatedDomains(namedDomain, fromDomain)) {
    signs.push({
      kind: 'nameSpoof',
      strength: 'strong',
      reason: `sender name shows ${namedDomain} but the mail comes from ${fromDomain}`,
    });
  }

  const replyToDomain = extractDomain(facts.replyToAddress);
  if (
    replyToDomain &&
    fromDomain &&
    !relatedDomains(replyToDomain, fromDomain)
  ) {
    signs.push({
      kind: 'replyTo',
      strength: 'weak',
      reason: `replies go to ${replyToDomain}, not the sender's ${fromDomain}`,
    });
  }

  const text = `${facts.subject} ${facts.preview}`;
  if (CREDENTIALS_RE.test(text)) {
    signs.push({
      kind: 'credentials',
      strength: 'weak',
      reason: 'asks you to confirm or unlock an account',
    });
  }
  if (PAYMENT_RE.test(text)) {
    signs.push({
      kind: 'payment',
      strength: 'weak',
      reason: 'pushes a payment or changed bank details',
    });
  }
  if (facts.inJunk) {
    signs.push({
      kind: 'junkFolder',
      strength: 'weak',
      reason: 'Outlook filed it as junk',
    });
  }
  return signs.sort(
    (a, b) => Number(b.strength === 'strong') - Number(a.strength === 'strong'),
  );
}

/** Whether a set of signs amounts to a suspicious message (see the convention above). */
export function isSuspicious(signs: readonly SuspicionSign[]): boolean {
  return (
    signs.some((sign) => sign.strength === 'strong') ||
    signs.filter((sign) => sign.strength === 'weak').length >= WEAK_SIGNS_NEEDED
  );
}

/**
 * The reasons to show for a message, or an empty list when it is not
 * suspicious. A junk-folder sign alone is "spam", not "suspicious".
 */
export function suspicionReasons(
  facts: SuspicionFacts,
  userDomain: string | null,
): string[] {
  const signs = suspicionSigns(facts, userDomain);
  return isSuspicious(signs) ? signs.map((sign) => sign.reason) : [];
}
