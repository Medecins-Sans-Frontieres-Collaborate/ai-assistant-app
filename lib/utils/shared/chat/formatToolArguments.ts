/**
 * Pretty-prints a tool-call `arguments` value for display. Foundry sends these
 * as a JSON string; we re-indent valid JSON and fall back to the raw string
 * when it isn't parseable. Returns null when there's nothing meaningful to show.
 */
export function formatToolArguments(raw: unknown): string | null {
  if (!raw || typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || parsed === undefined) return null;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return raw;
  }
}

/**
 * A string argument at least this long is shown as its own block of text on
 * a consent card instead of inside the one-line JSON rendering.
 */
export const LONG_TEXT_ARGUMENT_MIN_CHARS = 120;

/** One argument whose whole text is shown on its own. */
export interface LongTextArgument {
  /** The argument's name, as the tool declares it. */
  name: string;
  /** The complete value, with its real line breaks. Never shortened. */
  value: string;
}

/** A tool call's arguments, split for display. */
export interface ToolArgumentsDisplay {
  /** Long or multi-line string arguments, in the call's own order. */
  longTexts: LongTextArgument[];
  /** The remaining arguments as indented JSON, or null when none remain. */
  rest: string | null;
}

/**
 * Splits a tool call's arguments into the long texts a person has to be able
 * to read in full (a SQL statement, a prompt, a message body) and the rest.
 *
 * Inside JSON a long string is a single line with its line breaks written
 * as `\n`, which is unreadable in a consent card. A top-level string
 * argument that contains a line break, or is at least
 * `LONG_TEXT_ARGUMENT_MIN_CHARS` long, is therefore taken out and returned
 * whole. Nothing is dropped: every argument is in exactly one of the two
 * parts, and arguments that are not a JSON object come back unchanged in
 * `rest`.
 *
 * @param raw - The call's `arguments` value (a JSON string from the model).
 * @returns The long texts and the remaining arguments. Never throws.
 *
 * @example
 * splitLongTextArguments('{"query":"SELECT 1\\nFROM t","limit":5}');
 * // { longTexts: [{ name: 'query', value: 'SELECT 1\nFROM t' }],
 * //   rest: '{\n  "limit": 5\n}' }
 */
export function splitLongTextArguments(raw: unknown): ToolArgumentsDisplay {
  const whole: ToolArgumentsDisplay = {
    longTexts: [],
    rest: formatToolArguments(raw),
  };
  if (typeof raw !== 'string') return whole;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return whole;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return whole;
  }

  const longTexts: LongTextArgument[] = [];
  // No prototype: an argument named `__proto__` must stay an ordinary key.
  const remaining: Record<string, unknown> = Object.create(null);
  for (const [name, value] of Object.entries(parsed)) {
    const isLongText =
      typeof value === 'string' &&
      (value.includes('\n') || value.length >= LONG_TEXT_ARGUMENT_MIN_CHARS);
    if (isLongText) {
      longTexts.push({ name, value });
    } else {
      remaining[name] = value;
    }
  }
  if (longTexts.length === 0) return whole;
  return {
    longTexts,
    rest:
      Object.keys(remaining).length > 0
        ? JSON.stringify(remaining, null, 2)
        : null,
  };
}
