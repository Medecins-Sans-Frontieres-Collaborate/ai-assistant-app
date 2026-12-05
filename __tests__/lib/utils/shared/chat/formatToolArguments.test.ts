import {
  LONG_TEXT_ARGUMENT_MIN_CHARS,
  splitLongTextArguments,
} from '@/lib/utils/shared/chat/formatToolArguments';

import { describe, expect, it } from 'vitest';

describe('splitLongTextArguments', () => {
  it('takes a multi-line statement out whole and keeps the other arguments', () => {
    const query =
      'SELECT region, SUM(total)\nFROM sales.orders\nGROUP BY region';
    const result = splitLongTextArguments(
      JSON.stringify({ query, row_limit: 100 }),
    );

    expect(result.longTexts).toEqual([{ name: 'query', value: query }]);
    expect(result.rest).toBe('{\n  "row_limit": 100\n}');
  });

  it('brackets the length threshold on a single-line value', () => {
    const below = 'x'.repeat(LONG_TEXT_ARGUMENT_MIN_CHARS - 1);
    const at = 'x'.repeat(LONG_TEXT_ARGUMENT_MIN_CHARS);

    expect(
      splitLongTextArguments(JSON.stringify({ query: below })).longTexts,
    ).toEqual([]);
    const split = splitLongTextArguments(JSON.stringify({ query: at }));
    expect(split.longTexts).toEqual([{ name: 'query', value: at }]);
    // Nothing else was passed, so no empty JSON object is shown.
    expect(split.rest).toBeNull();
  });

  it('never shortens: a 50,000 character statement comes back whole', () => {
    const query = `SELECT 1 /* ${'a'.repeat(50_000)} */`;
    const [text] = splitLongTextArguments(JSON.stringify({ query })).longTexts;
    expect(text.value).toBe(query);
  });

  it('leaves short arguments as indented JSON', () => {
    expect(splitLongTextArguments('{"title":"Bug"}')).toEqual({
      longTexts: [],
      rest: '{\n  "title": "Bug"\n}',
    });
  });

  it('keeps every argument in exactly one part, whatever its name', () => {
    const long = 'line one\nline two';
    const result = splitLongTextArguments(
      `{"__proto__":"kept","constructor":"also kept","note":${JSON.stringify(long)}}`,
    );

    expect(result.longTexts).toEqual([{ name: 'note', value: long }]);
    expect(JSON.parse(result.rest ?? 'null')).toEqual(
      JSON.parse('{"__proto__":"kept","constructor":"also kept"}'),
    );
    expect(result.rest).toContain('"__proto__": "kept"');
  });

  it('only looks at top-level strings', () => {
    const nested = { filter: { text: 'a\nb' }, lines: ['a\nb'] };
    expect(splitLongTextArguments(JSON.stringify(nested))).toEqual({
      longTexts: [],
      rest: JSON.stringify(nested, null, 2),
    });
  });

  it.each([
    ['not JSON', 'SELECT 1\nFROM t', 'SELECT 1\nFROM t'],
    ['a JSON array', '["a\\nb"]', '[\n  "a\\nb"\n]'],
    ['a JSON string', '"a\\nb"', '"a\\nb"'],
  ])('returns %s unchanged in the JSON part', (_what, raw, rest) => {
    expect(splitLongTextArguments(raw)).toEqual({ longTexts: [], rest });
  });

  it.each([null, undefined, '', '   ', 42])(
    'has nothing to show for %j',
    (raw) => {
      expect(splitLongTextArguments(raw)).toEqual({
        longTexts: [],
        rest: null,
      });
    },
  );
});
