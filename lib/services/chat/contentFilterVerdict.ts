/**
 * Which content filter stopped a response, as the provider reports it.
 *
 * Azure attaches its verdicts to the response object (a `content_filters`
 * list on the Responses API; `content_filter_results` on chat completions
 * and in a blocked prompt's error body): one object per category with
 * `filtered: true` on the one that blocked. The app used to discard them,
 * so a blocked turn could not say what blocked it. This reads the verdict
 * out of whatever shape carries it, as names only, never content.
 */

/** A filter that blocked: its category and what it was judging. */
export interface FilterVerdict {
  /** The provider's category key, such as `protected_material_code`. */
  category: string;
  /** What was judged (`prompt`, `completion`, ...), when the provider says. */
  source?: string;
}

/** How deep, and how many nodes, a payload is searched. */
const MAX_DEPTH = 8;
const MAX_NODES = 2000;

/**
 * Every filter verdict in a provider payload that `matches`.
 *
 * A verdict is an object holding a boolean `filtered`; its category is the
 * key it sits under and its source the nearest enclosing `source_type`.
 *
 * @returns The matching verdicts, each category and source once, in
 *   payload order.
 */
function collectVerdicts(
  payload: unknown,
  matches: (verdict: Record<string, unknown>) => boolean,
): FilterVerdict[] {
  const found = new Map<string, FilterVerdict>();
  let visited = 0;
  const visit = (
    node: unknown,
    key: string | null,
    source: string | undefined,
    depth: number,
  ): void => {
    if (typeof node !== 'object' || node === null) return;
    if (depth > MAX_DEPTH || ++visited > MAX_NODES) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, key, source, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    const ownSource =
      typeof record.source_type === 'string' ? record.source_type : source;
    if (typeof record.filtered === 'boolean' && key && matches(record)) {
      const verdict = {
        category: key,
        ...(ownSource && { source: ownSource }),
      };
      found.set(`${verdict.category} ${verdict.source ?? ''}`, verdict);
    }
    for (const [name, value] of Object.entries(record)) {
      visit(value, name, ownSource, depth + 1);
    }
  };
  visit(payload, null, undefined, 0);
  return [...found.values()];
}

/**
 * The filters that blocked, found anywhere in a provider payload.
 *
 * @param payload - A response object, stream event or error body.
 */
export function blockingFilters(payload: unknown): FilterVerdict[] {
  return collectVerdicts(payload, (verdict) => verdict.filtered === true);
}

/**
 * The filters that fired, whether or not they blocked: a policy set to
 * annotate reports `detected: true` with `filtered: false`. This is what
 * WOULD block under a stricter policy, so it is how a filter's behaviour
 * is measured without being blocked by it (evals/contentFilterProbe).
 *
 * @param payload - A response object, stream event or error body.
 */
export function firedFilters(payload: unknown): FilterVerdict[] {
  return collectVerdicts(
    payload,
    (verdict) => verdict.filtered === true || verdict.detected === true,
  );
}

/** A verdict as a short label: "protected material code (completion)". */
export function describeFilter({ category, source }: FilterVerdict): string {
  const name = category.replace(/[_-]+/g, ' ').trim();
  return source ? `${name} (${source})` : name;
}

/**
 * Sentences a provider writes into the answer itself when its filter
 * stops a response. Azure's Responses API ends a blocked answer with the
 * first; it is the provider's notice, not the model's words, so it is
 * taken off the answer the user keeps (the failure is reported properly
 * beside it). Matched only at the very end of the text.
 */
export const PROVIDER_BLOCK_NOTICES: readonly string[] = [
  "I'm sorry, but I cannot assist with that request.",
];

/**
 * The provider's block notice a text ends with, exactly as it appears
 * there (with the whitespace before it), or undefined.
 *
 * @param text - The answer as streamed so far.
 */
export function trailingBlockNotice(text: string): string | undefined {
  const trimmed = text.trimEnd();
  for (const notice of PROVIDER_BLOCK_NOTICES) {
    if (!trimmed.endsWith(notice)) continue;
    const start = trimmed.length - notice.length;
    // Take the gap before the notice with it, so nothing dangles.
    return text.slice(trimmed.slice(0, start).trimEnd().length);
  }
  return undefined;
}

/**
 * A filter label as describeFilter writes it. Labels travel to the client
 * with a stopped turn and come back with its one retry, where they are
 * written into the model's instructions, so anything else is refused.
 */
export const FILTER_LABEL_PATTERN =
  /^[a-z0-9][a-z0-9 ]{0,48}( \([a-z0-9 ]{1,24}\))?$/i;

/** Most labels a retry may carry. */
export const MAX_FILTER_LABELS = 8;

/**
 * What to tell the model on the one retry of a turn a content filter
 * stopped. The model cannot see the filter, so a standing instruction to
 * avoid it does little (measured with evals/contentFilterProbe: a
 * protected-code control still fired in 2 of 3 runs). Told AFTER the stop
 * which filter fired, it takes another route (0 of 4).
 *
 * @param filters - The labels of the filters that stopped the attempt;
 *   empty when the provider named none.
 * @returns The instruction section for the retry.
 */
export function filterRetryNote(filters: readonly string[]): string {
  const named =
    filters.length > 0
      ? ` The filter was: ${filters.join(', ')}.`
      : ' The provider did not say which filter.';
  return (
    '## Previous attempt stopped by a content filter\n' +
    `A content filter stopped your previous attempt at this turn before the user saw any of it.${named}\n` +
    'It reads what you write and what your code prints. A filter for protected material fires on code or text that matches published sources, whether you run it or show it; other filters fire on the content of what is printed or written.\n' +
    'This time take another route to the same goal: write different code of your own design, call a library rather than re-creating its code, print only what the next step needs rather than whole files, or explain the result and what the user can do themselves in plain language. ' +
    'Do not repeat what was stopped, in the interpreter or in your answer. Finish the task, and say briefly that you took another route.'
  );
}
