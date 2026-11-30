/**
 * Text helpers for anything that quotes mailbox, Teams or file content
 * into model-readable text. Dependency-free on purpose: tools import it
 * without pulling in the digest job's storage and auth.
 */

/**
 * Untrusted text (subjects, sender names, model output) on one markdown
 * line: no line breaks, no leading list/heading/quote syntax, no link
 * syntax, bounded length. The twin is read by the chat model on follow-up
 * turns, so a subject line must stay a quoted string, not an instruction
 * or a link.
 */
export function inlineQuoted(text: string, max = 160): string {
  const flat = text
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/[[\]()<>`]/g, ' ')
    .replace(/^[\s#>*+\-_=|!]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
