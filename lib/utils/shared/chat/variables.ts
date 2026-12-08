/**
 * Regular expression to match variables in the format {{variableName}} or {{variableName:defaultValue}}
 */
const VARIABLE_REGEX = /{{(.*?)}}/g;

/**
 * Interface for variable definitions with optional default values
 */
export interface VariableDefinition {
  name: string;
  defaultValue?: string;
  isOptional: boolean;
}

/**
 * Parses a variable string to extract name and default value
 * Supports syntax: {{variableName}} or {{variableName:defaultValue}}
 *
 * @param variableString - The variable content (without {{ }})
 * @returns Variable definition object
 *
 * @example
 * parseVariableDefinition('name')
 * // Returns: { name: 'name', defaultValue: undefined, isOptional: false }
 *
 * parseVariableDefinition('language:English')
 * // Returns: { name: 'language', defaultValue: 'English', isOptional: true }
 */
export const parseVariableDefinition = (
  variableString: string,
): VariableDefinition => {
  const colonIndex = variableString.indexOf(':');

  if (colonIndex === -1) {
    // No default value - required variable
    return {
      name: variableString.trim(),
      defaultValue: undefined,
      isOptional: false,
    };
  }

  // Has default value - optional variable
  const name = variableString.substring(0, colonIndex).trim();
  const defaultValue = variableString.substring(colonIndex + 1).trim();

  return {
    name,
    defaultValue,
    isOptional: true,
  };
};

/**
 * Parses variables from a string in the format {{variableName}} or {{variableName:default}}
 * Shared utility used by ChatInput and PromptDashboard
 *
 * @param content - The content string to parse
 * @returns Array of unique variable names found in the content
 *
 * @example
 * parseVariables('Hello {{name}}, welcome to {{place:Home}}!')
 * // Returns: ['name', 'place']
 */
export const parseVariables = (content: string): string[] => {
  const foundVariables: string[] = [];
  let match: RegExpExecArray | null;

  // Create a new regex instance for each parse to reset lastIndex
  const regex = new RegExp(VARIABLE_REGEX.source, VARIABLE_REGEX.flags);

  while ((match = regex.exec(content)) !== null) {
    const varDef = parseVariableDefinition(match[1]);
    foundVariables.push(varDef.name);
  }

  return foundVariables;
};

/**
 * Extracts variable definitions from content (includes default values and optional status)
 *
 * @param content - The content string to parse
 * @returns Array of unique variable definitions
 *
 * @example
 * getVariableDefinitions('Hello {{name}}, language is {{lang:English}}!')
 * // Returns: [
 * //   { name: 'name', defaultValue: undefined, isOptional: false },
 * //   { name: 'lang', defaultValue: 'English', isOptional: true }
 * // ]
 */
export const getVariableDefinitions = (
  content: string,
): VariableDefinition[] => {
  const definitionsMap = new Map<string, VariableDefinition>();
  let match: RegExpExecArray | null;

  const regex = new RegExp(VARIABLE_REGEX.source, VARIABLE_REGEX.flags);

  while ((match = regex.exec(content)) !== null) {
    const varDef = parseVariableDefinition(match[1]);

    // Only add if not already present (avoid duplicates)
    if (!definitionsMap.has(varDef.name)) {
      definitionsMap.set(varDef.name, varDef);
    }
  }

  return Array.from(definitionsMap.values());
};

/**
 * Extracts unique variables from text (deduplicates)
 * Used by PromptDashboard to show variable list
 *
 * @param text - The text to extract variables from
 * @returns Array of unique variable names
 *
 * @example
 * extractVariables('{{name}} and {{age}}, {{name}} again')
 * // Returns: ['name', 'age']
 */
export const extractVariables = (text: string): string[] => {
  const regex = new RegExp(VARIABLE_REGEX.source, VARIABLE_REGEX.flags);
  const matches = text.matchAll(regex);
  const vars = Array.from(matches, (m) => m[1]).filter(
    (v, i, arr) => arr.indexOf(v) === i, // Remove duplicates
  );
  return vars;
};

/**
 * Replaces variables in content with provided values
 * Supports default values: {{variableName:defaultValue}}
 *
 * @param content - The content containing variables
 * @param variables - Array of variable names
 * @param values - Array of values to replace variables with (same order as variables)
 * @returns Content with variables replaced (uses defaults for empty values)
 *
 * @example
 * replaceVariables('Hello {{name}}!', ['name'], ['World'])
 * // Returns: 'Hello World!'
 *
 * @example
 * replaceVariables('Hello {{name:Guest}}!', ['name'], [''])
 * // Returns: 'Hello Guest!'
 */
export const replaceVariables = (
  content: string,
  variables: string[],
  values: string[],
): string => {
  return content.replace(VARIABLE_REGEX, (match, variableString) => {
    const varDef = parseVariableDefinition(variableString);
    const index = variables.indexOf(varDef.name);

    if (index !== -1) {
      const value = values[index];
      // If value is empty and there's a default, use default
      if (!value && varDef.defaultValue) {
        return varDef.defaultValue;
      }
      // If value exists, use it
      if (value) {
        return value;
      }
    }

    // If no value provided and there's a default, use default
    if (varDef.defaultValue) {
      return varDef.defaultValue;
    }

    // Otherwise keep original (for required variables)
    return match;
  });
};

/**
 * Replaces variables using a variable map (key-value pairs)
 * Supports default values: {{variableName:defaultValue}}
 *
 * @param content - The content containing variables
 * @param variableMap - Object mapping variable names to their values
 * @returns Content with variables replaced (uses defaults for empty/missing values)
 *
 * @example
 * replaceVariablesWithMap('Hello {{name}}!', { name: 'World' })
 * // Returns: 'Hello World!'
 *
 * @example
 * replaceVariablesWithMap('Hello {{name:Guest}}!', {})
 * // Returns: 'Hello Guest!'
 *
 * @example
 * replaceVariablesWithMap('Language: {{lang:English}}', { lang: '' })
 * // Returns: 'Language: English'
 */
export const replaceVariablesWithMap = (
  content: string,
  variableMap: { [key: string]: string },
): string => {
  return content.replace(VARIABLE_REGEX, (match, variableString) => {
    const varDef = parseVariableDefinition(variableString);
    const value = variableMap[varDef.name];

    // If value exists and is not empty, use it
    if (value) {
      return value;
    }

    // If value is empty or missing and there's a default, use default
    if (varDef.defaultValue) {
      return varDef.defaultValue;
    }

    // Otherwise keep original (for required variables without values)
    return match;
  });
};

/**
 * A variable name as a person would write it: `example_values`,
 * `exampleValues` and `example-values` all read "Example values".
 *
 * @param name - The variable's name, as written between the braces.
 * @returns The name in words, first letter capitalised; the name itself
 *   when it has no letters to split (e.g. `x1`).
 */
export const humanizeVariableName = (name: string): string => {
  const words = name
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .trim()
    .toLowerCase();
  if (!words) return name;
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** One piece of a prompt: plain text, or a variable and what fills it. */
export type PromptSegment =
  | { kind: 'text'; text: string }
  | {
      kind: 'variable';
      name: string;
      /** What the message will hold here: the value, else the default. */
      text: string;
      /** The value is empty and the default stands in. */
      usesDefault: boolean;
      /** The value is empty and there is no default: it must be filled. */
      missing: boolean;
    };

/**
 * A prompt cut into text and variables, with each variable filled from
 * `values` (or its default), so a preview can show what will be sent and
 * mark what is still missing. Joining every segment's `text` gives the same
 * message replaceVariablesWithMap makes, except that a missing variable's
 * text is empty.
 *
 * @param content - The prompt, with {{name}} or {{name:default}} variables.
 * @param values - Variable name to the value typed for it.
 */
export const promptSegments = (
  content: string,
  values: Record<string, string>,
): PromptSegment[] => {
  const segments: PromptSegment[] = [];
  const regex = new RegExp(VARIABLE_REGEX.source, VARIABLE_REGEX.flags);
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    if (match.index > last) {
      segments.push({ kind: 'text', text: content.slice(last, match.index) });
    }
    const definition = parseVariableDefinition(match[1]);
    const value = values[definition.name] ?? '';
    const usesDefault = !value && !!definition.defaultValue;
    segments.push({
      kind: 'variable',
      name: definition.name,
      text: value || definition.defaultValue || '',
      usesDefault,
      missing: !value && !definition.defaultValue,
    });
    last = match.index + match[0].length;
  }
  if (last < content.length) {
    segments.push({ kind: 'text', text: content.slice(last) });
  }
  return segments;
};

/** Longest stretch kept either side of a variable in its context. */
const CONTEXT_SIDE_CHARS = 60;

/**
 * Ends a sentence. In order: a mark that always does (CJK); a mark that does
 * before a space or the end; a full stop, only when what follows starts a
 * sentence (a capital, a letter of a script without capitals, an opening
 * quote or bracket); a line break.
 *
 * A full stop before a small letter, a digit or a variable is taken for an
 * abbreviation ("e.g. nurses", "approx. 200", "Dr. {{name}}"): cutting
 * there leaves a fragment. See also TITLE_BEFORE_STOP.
 */
const SENTENCE_END =
  /[。！？]|[!?؟।။።](?=\s|$)|\.(?=\s+(?:\p{Lu}|\p{Lo}|["'“«([]))|\n/gu;

/**
 * A short capitalised word at the end of a text: before a full stop it is
 * taken for a title or an abbreviation ("Dr. Smith", "Mme. Diallo",
 * "No. 5"), not the end of a sentence. Words all in capitals ("the UN.")
 * do end one.
 */
const TITLE_BEFORE_STOP = /(?:^|[^\p{L}])\p{Lu}\p{Ll}{0,2}$/u;

/** Where the sentences of a text end (SENTENCE_END), in order. */
function sentenceEnds(text: string): { index: number; mark: string }[] {
  return [...text.matchAll(SENTENCE_END)]
    .map((end) => ({ index: end.index ?? 0, mark: end[0] }))
    .filter(
      (end) =>
        end.mark !== '.' || !TITLE_BEFORE_STOP.test(text.slice(0, end.index)),
    );
}

/** The end of a line that introduces what is on the next one. */
const LABEL_LINE_END = /[:：]\s*$/;

/** Markdown that opens a line: a heading, a list item, a quote. */
const LINE_MARKER = /^\s*(?:#{1,6}|[-*+>]|\d+[.)])\s+/;

/** Markdown emphasis and code marks. */
const INLINE_MARKS = /\*\*|`/g;

/** A variable as a context shows it: its name in words, in brackets. */
export const variablePlaceholder = (name: string): string =>
  `[${humanizeVariableName(name)}]`;

/** Length of the segments as a context shows them. */
const shownLength = (segments: PromptSegment[]): number =>
  segments.reduce(
    (sum, segment) =>
      sum +
      (segment.kind === 'text'
        ? segment.text.length
        : variablePlaceholder(segment.name).length),
    0,
  );

/**
 * Where a variable sits in its prompt: the sentence (or line) around it, as
 * segments (see promptSegments). This is what tells a person what a
 * variable is for.
 *
 * - Variables are meant to be shown by name (variablePlaceholder), not by
 *   value, so the context is the same whatever has been typed.
 * - Of several uses of the variable, the one whose sentence says the most
 *   (contextWords) is taken; the first of equals.
 * - A variable alone on its line takes the line above when that line ends
 *   with a colon ("Text to summarise:").
 * - Either side longer than CONTEXT_SIDE_CHARS is shortened at a word, or
 *   mid-text where there are no spaces, with an ellipsis.
 * - Markdown marks are removed: "- **Audience**: {{who}}" reads
 *   "Audience: [Who]".
 *
 * @param content - The prompt.
 * @param name - The variable.
 * @returns The segments around the variable, or an empty list when the
 *   prompt does not use it.
 * @example
 * variableContext('Hi. Write to {{who}}. Be brief.', 'who')
 * // text 'Write to ', variable who, text '.'
 */
export const variableContext = (
  content: string,
  name: string,
): PromptSegment[] => {
  const segments = promptSegments(content, {});
  let best: PromptSegment[] = [];
  let bestWords = -1;
  segments.forEach((segment, at) => {
    if (segment.kind !== 'variable' || segment.name !== name) return;
    const context = contextAt(segments, at);
    const words = contextWords(context, name).length;
    if (words > bestWords) {
      best = context;
      bestWords = words;
    }
  });
  return best;
};

/** The context of the variable at one position of the prompt's segments. */
function contextAt(segments: PromptSegment[], at: number): PromptSegment[] {
  // Back to the start of the sentence.
  let before: PromptSegment[] = [];
  for (let i = at - 1; i >= 0; i -= 1) {
    const segment = segments[i];
    if (segment.kind === 'variable') {
      before.unshift(segment);
      continue;
    }
    const ends = sentenceEnds(segment.text);
    const last = ends[ends.length - 1];
    if (!last) {
      before.unshift(segment);
      continue;
    }
    const sentence = segment.text.slice(last.index + last.mark.length);
    const aboveLine = segment.text.slice(0, last.index);
    const aloneOnLine =
      last.mark === '\n' && !sentence.trim() && before.length === 0;
    if (aloneOnLine && LABEL_LINE_END.test(aboveLine)) {
      const aboveEnds = sentenceEnds(aboveLine);
      const aboveLast = aboveEnds[aboveEnds.length - 1];
      const label = aboveLast
        ? aboveLine.slice(aboveLast.index + aboveLast.mark.length)
        : aboveLine;
      before = [{ kind: 'text', text: `${label.trimEnd()} ` }];
    } else {
      before.unshift({ kind: 'text', text: sentence });
    }
    break;
  }
  // On to the end of the sentence, its mark included.
  const after: PromptSegment[] = [];
  for (let i = at + 1; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment.kind === 'variable') {
      after.push(segment);
      continue;
    }
    const end = sentenceEnds(segment.text)[0];
    if (!end) {
      after.push(segment);
      continue;
    }
    const stop = end.mark === '\n' ? end.index : end.index + end.mark.length;
    after.push({ kind: 'text', text: segment.text.slice(0, stop) });
    break;
  }

  return withoutMarkdown([
    ...shortenStart(before),
    segments[at],
    ...shortenEnd(after),
  ]);
}

/** The context without the Markdown that opens its line or marks emphasis. */
function withoutMarkdown(context: PromptSegment[]): PromptSegment[] {
  return context
    .map((segment, index): PromptSegment => {
      if (segment.kind !== 'text') return segment;
      const text = segment.text.replace(INLINE_MARKS, '');
      return {
        kind: 'text',
        text: index === 0 ? text.replace(LINE_MARKER, '') : text,
      };
    })
    .filter((segment) => segment.kind !== 'text' || segment.text !== '');
}

/** A letter of a script written right to left. */
const RTL_LETTER =
  /\p{Script=Arabic}|\p{Script=Hebrew}|\p{Script=Syriac}|\p{Script=Thaana}|\p{Script=Nko}|\p{Script=Adlam}/u;

/**
 * The direction a prompt is written in: that of the first letter of its
 * own text, variables left out (the rule the browser's dir="auto" follows).
 * For laying out a part of the prompt that has no text of its own to take
 * a direction from.
 *
 * @param content - The prompt.
 * @returns 'rtl' or 'ltr'; undefined when the prompt has no letters
 *   outside its variables.
 * @example
 * promptDirection('{{name}} مرحبا') // 'rtl'
 */
export const promptDirection = (content: string): 'rtl' | 'ltr' | undefined => {
  const text = content.replace(VARIABLE_REGEX, ' ');
  const first = /\p{L}/u.exec(text)?.[0];
  if (!first) return undefined;
  return RTL_LETTER.test(first) ? 'rtl' : 'ltr';
};

/**
 * The words a variable's context (see variableContext) adds to the
 * variable's own name: the words of its text that the name, read in words,
 * does not already hold. Other variables are not counted.
 *
 * @param context - The segments variableContext returned.
 * @param name - The variable the context is for.
 * @returns The words, lower-cased, in order; repeated words repeated.
 * @example
 * contextWords(variableContext('Target audience: {{audience}}', 'audience'), 'audience')
 * // ['target']
 */
export const contextWords = (
  context: PromptSegment[],
  name: string,
): string[] => {
  const inName = new Set(wordsOf(humanizeVariableName(name)));
  const text = context
    .filter((segment) => segment.kind === 'text')
    .map((segment) => segment.text)
    .join(' ');
  return wordsOf(text).filter((word) => !inName.has(word));
};

/**
 * Whether a variable's context is worth showing under the variable's name:
 * it says something the name does not (contextWords is not empty). A prompt
 * laid out as a form ("Audience: {{audience}}") gives a context that only
 * repeats the name.
 *
 * @param context - The segments variableContext returned.
 * @param name - The variable the context is for.
 * @example
 * contextExplains(variableContext('Audience: {{audience}}', 'audience'), 'audience') // false
 * contextExplains(variableContext('Translate to {{language}}.', 'language'), 'language') // true
 */
export const contextExplains = (
  context: PromptSegment[],
  name: string,
): boolean => contextWords(context, name).length > 0;

/** Made on first use and kept: a form asks once per field per render. */
let wordSegmenter: Intl.Segmenter | null | undefined;

/**
 * The words of a text, lower-cased, split the way its language separates
 * them (so Japanese and Thai, written without spaces, give words too).
 * Without Intl.Segmenter: runs of letters and digits between spaces.
 */
function wordsOf(text: string): string[] {
  if (wordSegmenter === undefined) {
    wordSegmenter =
      typeof Intl !== 'undefined' && 'Segmenter' in Intl
        ? new Intl.Segmenter(undefined, { granularity: 'word' })
        : null;
  }
  const words = wordSegmenter
    ? [...wordSegmenter.segment(text)]
        .filter((part) => part.isWordLike)
        .map((part) => part.segment)
    : text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.map((word) => word.toLowerCase());
}

/**
 * The part of a context before its variable, no longer than
 * CONTEXT_SIDE_CHARS as shown: cut from its start at a word (mid-text when
 * there are no spaces), marked with an ellipsis, leading space removed.
 */
function shortenStart(before: PromptSegment[]): PromptSegment[] {
  const pieces = [...before];
  let cut = false;
  while (pieces.length > 0 && shownLength(pieces) > CONTEXT_SIDE_CHARS) {
    cut = true;
    const first = pieces[0];
    const excess = shownLength(pieces) - CONTEXT_SIDE_CHARS;
    if (first.kind === 'variable' || first.text.length <= excess) {
      pieces.shift();
      continue;
    }
    const space = first.text.indexOf(' ', excess);
    const from = space === -1 ? excess : space + 1;
    pieces[0] = { kind: 'text', text: first.text.slice(from) };
    break;
  }
  const first = pieces[0];
  if (first?.kind === 'text') {
    pieces[0] = { kind: 'text', text: first.text.trimStart() };
  }
  return cut ? [{ kind: 'text', text: '…' }, ...pieces] : pieces;
}

/**
 * The part of a context after its variable, no longer than
 * CONTEXT_SIDE_CHARS as shown: cut at a word (mid-text when there are no
 * spaces), marked with an ellipsis, trailing space removed.
 */
function shortenEnd(after: PromptSegment[]): PromptSegment[] {
  const pieces = [...after];
  let cut = false;
  while (pieces.length > 0 && shownLength(pieces) > CONTEXT_SIDE_CHARS) {
    cut = true;
    const last = pieces[pieces.length - 1];
    const excess = shownLength(pieces) - CONTEXT_SIDE_CHARS;
    if (last.kind === 'variable' || last.text.length <= excess) {
      pieces.pop();
      continue;
    }
    const keep = last.text.length - excess;
    const space = last.text.lastIndexOf(' ', keep);
    const to = space <= 0 ? keep : space;
    pieces[pieces.length - 1] = { kind: 'text', text: last.text.slice(0, to) };
    break;
  }
  const last = pieces[pieces.length - 1];
  if (last?.kind === 'text') {
    pieces[pieces.length - 1] = { kind: 'text', text: last.text.trimEnd() };
  }
  return cut ? [...pieces, { kind: 'text', text: '…' }] : pieces;
}
