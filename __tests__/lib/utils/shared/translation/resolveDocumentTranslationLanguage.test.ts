import {
  DocumentTranslationLanguageResolution,
  resolveDocumentTranslationLanguage,
} from '@/lib/utils/shared/translation/resolveDocumentTranslationLanguage';

import {
  DOCUMENT_TRANSLATION_LANGUAGES,
  getDocumentTranslationLanguageByCode,
} from '@/lib/constants/documentTranslationLanguages';
import { describe, expect, it } from 'vitest';

/** The code a label resolved to, or the status when it did not. */
function codeOf(label: string, locales?: string[]): string {
  const outcome = resolveDocumentTranslationLanguage(label, locales);
  return outcome.status === 'resolved' ? outcome.language.code : outcome.status;
}

/** The candidate codes of an ambiguous label. */
function candidatesOf(
  outcome: DocumentTranslationLanguageResolution,
): string[] {
  if (outcome.status !== 'ambiguous') {
    throw new Error(`expected ambiguous, received ${JSON.stringify(outcome)}`);
  }
  return outcome.candidates.map((language) => language.code);
}

describe('resolveDocumentTranslationLanguage', () => {
  it.each([
    ['fr', 'fr'],
    ['FR', 'fr'],
    [' es ', 'es'],
    ['pt-pt', 'pt-pt'],
    ['pt_PT', 'pt-pt'],
    ['ZH-HANS', 'zh-Hans'],
    ['fr-CA', 'fr-ca'],
  ])('takes the catalog code "%s" as %s', (label, code) => {
    expect(codeOf(label)).toBe(code);
  });

  it.each([
    ['French', 'fr'],
    ['french', 'fr'],
    ['français', 'fr'],
    ['Francais', 'fr'],
    ['Español', 'es'],
    ['espanol', 'es'],
    ['Deutsch', 'de'],
    ['العربية', 'ar'],
    ['Farsi', 'fa'],
    ['Castilian', 'es'],
    ['Tagalog', 'fil'],
    ['简体中文', 'zh-Hans'],
  ])('takes the name "%s" as %s', (label, code) => {
    expect(codeOf(label)).toBe(code);
  });

  it.each([
    ['Portuguese (Brazil)', 'pt'],
    ['portuguese brazil', 'pt'],
    ['Brazilian Portuguese', 'pt'],
    ['Portuguese - Portugal', 'pt-pt'],
    ['Simplified Chinese', 'zh-Hans'],
    ['Chinese, Traditional', 'zh-Hant'],
    ['Canadian French', 'fr-ca'],
    ['Haitian', 'ht'],
  ])(
    'takes "%s", whatever its punctuation or word order, as %s',
    (label, code) => {
      expect(codeOf(label)).toBe(code);
    },
  );

  it.each([
    ['pt-BR', 'pt'],
    ['pt_br', 'pt'],
    ['zh-CN', 'zh-Hans'],
    ['zh-TW', 'zh-Hant'],
    ['zh-SG', 'zh-Hans'],
    ['en-GB', 'en'],
    ['en-US', 'en'],
    ['es-MX', 'es'],
    ['de-AT', 'de'],
    ['fr-FR', 'fr'],
  ])('takes the regional tag "%s" as %s', (label, code) => {
    expect(codeOf(label)).toBe(code);
  });

  it('prefers a whole name to a name that merely contains it', () => {
    // "French" is also a word of "French (Canada)".
    expect(codeOf('French')).toBe('fr');
    // "Serbian" alone is only ever part of a name: two scripts.
    expect(candidatesOf(resolveDocumentTranslationLanguage('Serbian'))).toEqual(
      ['sr-Cyrl', 'sr-Latn'],
    );
  });

  it('accepts a name in a locale it is given, and not otherwise', () => {
    expect(codeOf('francés')).toBe('unknown');
    expect(codeOf('francés', ['es'])).toBe('fr');
    expect(codeOf('Allemand', ['fr'])).toBe('de');
    expect(codeOf('Englisch', ['not a locale', 'de'])).toBe('en');
  });

  it('says ambiguous, with every candidate, instead of choosing', () => {
    expect(candidatesOf(resolveDocumentTranslationLanguage('Chinese'))).toEqual(
      ['lzh', 'zh-Hans', 'zh-Hant'],
    );
    expect(
      candidatesOf(resolveDocumentTranslationLanguage('Portuguese')),
    ).toEqual(['pt', 'pt-pt']);
    // An alias two languages share.
    expect(
      candidatesOf(resolveDocumentTranslationLanguage('Mandarin')),
    ).toEqual(['zh-Hans', 'zh-Hant']);
    // A bare language code the catalog only has with a script.
    expect(candidatesOf(resolveDocumentTranslationLanguage('zh'))).toEqual([
      'zh-Hans',
      'zh-Hant',
    ]);
    // A region neither Portuguese entry is for.
    expect(candidatesOf(resolveDocumentTranslationLanguage('pt-AO'))).toEqual([
      'pt',
      'pt-pt',
    ]);
  });

  it.each([
    '',
    '   ',
    'Klingonese',
    'the language of my colleagues',
    'xx',
    'xx-YY',
    'Fren',
    'ench',
    '!!!',
    'French German',
  ])('says unknown for "%s"', (label) => {
    expect(resolveDocumentTranslationLanguage(label)).toEqual({
      status: 'unknown',
    });
  });

  it('resolves every catalog language from its own code and names', () => {
    for (const language of DOCUMENT_TRANSLATION_LANGUAGES) {
      expect(codeOf(language.code), language.code).toBe(language.code);
      for (const name of [language.englishName, language.nativeName]) {
        const outcome = resolveDocumentTranslationLanguage(name);
        const codes =
          outcome.status === 'resolved'
            ? [outcome.language.code]
            : outcome.status === 'ambiguous'
              ? outcome.candidates.map((candidate) => candidate.code)
              : [];
        // Its own name never leads away from it: resolved to it, or, when
        // two languages share the name, offered among the candidates.
        expect(codes, `${language.code}: ${name}`).toContain(language.code);
      }
    }
  });

  it('only ever answers with catalog languages', () => {
    for (const label of ['pt-BR', 'Chinese', 'Tagalog', 'tl', 'nb-NO']) {
      const outcome = resolveDocumentTranslationLanguage(label);
      const languages =
        outcome.status === 'resolved'
          ? [outcome.language]
          : outcome.status === 'ambiguous'
            ? outcome.candidates
            : [];
      for (const language of languages) {
        expect(getDocumentTranslationLanguageByCode(language.code)).toBe(
          language,
        );
      }
    }
  });
});
