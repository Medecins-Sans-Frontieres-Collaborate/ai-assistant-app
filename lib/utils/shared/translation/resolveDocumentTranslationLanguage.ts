/**
 * From what a person calls a language ("French", "français", "fr",
 * "pt-BR") to its code in the document translation catalog
 * (lib/constants/documentTranslationLanguages.ts).
 *
 * THE RULE: never guess. A label that fits several catalog languages
 * ("Chinese", "Portuguese", "Mandarin") comes back as `ambiguous` with the
 * candidates to choose from, and one that fits none as `unknown`.
 *
 * How a label is matched, first hit wins:
 *  1. A catalog code, any case, `_` or `-` (`FR`, `pt_PT`, `zh-hans`).
 *  2. A whole name: English name, autonym, alias, or the name in one of
 *     the given locales. Case, accents and punctuation are ignored, so
 *     "portuguese brazil" is "Portuguese (Brazil)".
 *  3. Words of a name, in any order ("Simplified Chinese", "Haitian").
 *  4. A language tag the catalog spells differently, compared after the
 *     tag's likely script and region are filled in (`pt-BR` is `pt`,
 *     `zh-TW` is `zh-Hant`, `en-GB` is `en`).
 */
import { normalizeForSearch } from '@/lib/utils/shared/string/normalizeDiacritics';

import {
  DOCUMENT_TRANSLATION_LANGUAGES,
  DocumentTranslationLanguage,
  getDocumentTranslationLanguageByCode,
} from '@/lib/constants/documentTranslationLanguages';

/** What {@link resolveDocumentTranslationLanguage} found. */
export type DocumentTranslationLanguageResolution =
  | {
      status: 'resolved';
      /** The one catalog language the label names. */
      language: DocumentTranslationLanguage;
    }
  | {
      status: 'ambiguous';
      /** Every catalog language the label fits, in catalog order. */
      candidates: DocumentTranslationLanguage[];
    }
  | { status: 'unknown' };

/** A language tag: a 2 or 3 letter language, then optional subtags. */
const LANGUAGE_TAG = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i;

/** Lowercase, no accents, punctuation as spaces, single spaces. */
function normalizeLabel(label: string): string {
  return normalizeForSearch(label)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** The resolution for the languages a step matched; null for none. */
function outcomeOf(
  matches: DocumentTranslationLanguage[],
): DocumentTranslationLanguageResolution | null {
  if (matches.length === 0) return null;
  if (matches.length === 1) return { status: 'resolved', language: matches[0] };
  return { status: 'ambiguous', candidates: matches };
}

/** Display-name lookups for the locales that are valid, in order. */
function displayNamesFor(locales: readonly string[]): Intl.DisplayNames[] {
  const lookups: Intl.DisplayNames[] = [];
  for (const locale of locales) {
    try {
      lookups.push(new Intl.DisplayNames([locale], { type: 'language' }));
    } catch {
      // An unknown locale adds no names.
    }
  }
  return lookups;
}

/** Every normalized name a language answers to. */
function namesOf(
  language: DocumentTranslationLanguage,
  lookups: readonly Intl.DisplayNames[],
): string[] {
  const names = [
    language.englishName,
    language.nativeName,
    ...(language.aliases ?? []),
  ];
  for (const lookup of lookups) {
    try {
      const localized = lookup.of(language.code);
      // DisplayNames echoes a code it has no name for.
      if (localized && localized !== language.code) names.push(localized);
    } catch {
      // A code DisplayNames rejects has no localized name.
    }
  }
  return names.map(normalizeLabel).filter(Boolean);
}

/** Whether every word of `label` is a word of `name`. */
function hasEveryWord(name: string, labelWords: readonly string[]): boolean {
  const words = new Set(name.split(' '));
  return labelWords.every((word) => words.has(word));
}

/** A tag with its likely script and region filled in; null if malformed. */
function maximized(tag: string): Intl.Locale | null {
  try {
    return new Intl.Locale(tag).maximize();
  } catch {
    return null;
  }
}

/**
 * Matches a language tag the catalog does not list under that spelling.
 *
 * With a subtag (`pt-BR`, `zh-TW`) the catalog entry that fills in to the
 * same language, script and region wins, then the only entry sharing its
 * language and script. A bare language (`zh`) names every entry of that
 * language, so one with several scripts or regions stays ambiguous.
 */
function matchLanguageTag(tag: string): DocumentTranslationLanguage[] {
  const wanted = maximized(tag);
  if (!wanted) return [];
  const sameLanguage = DOCUMENT_TRANSLATION_LANGUAGES.map((language) => ({
    language,
    locale: maximized(language.code),
  })).filter(({ locale }) => locale?.language === wanted.language);

  if (tag.includes('-')) {
    const identical = sameLanguage.filter(
      ({ locale }) =>
        locale?.script === wanted.script && locale?.region === wanted.region,
    );
    if (identical.length === 1) return [identical[0].language];
    const sameScript = sameLanguage.filter(
      ({ locale }) => locale?.script === wanted.script,
    );
    if (sameScript.length > 0) return sameScript.map((entry) => entry.language);
  }
  return sameLanguage.map((entry) => entry.language);
}

/**
 * Resolves what a person calls a language to a document translation
 * language, without guessing.
 *
 * @param label - A language name in English, in the language itself or in
 *   one of `locales`, an alias ("Farsi"), or a code ("fr", "pt-BR").
 * @param locales - Locales whose language names are also accepted (the
 *   person's UI locale, so "francés" works for a Spanish speaker). Unknown
 *   locales are ignored.
 * @returns `resolved` with the language, `ambiguous` with every language
 *   the label fits, or `unknown`. Never throws.
 *
 * @example
 * resolveDocumentTranslationLanguage('français'); // resolved: fr
 * resolveDocumentTranslationLanguage('pt-BR'); // resolved: pt
 * resolveDocumentTranslationLanguage('Chinese'); // ambiguous: lzh, zh-Hans, zh-Hant
 * resolveDocumentTranslationLanguage('Klingonese'); // unknown
 */
export function resolveDocumentTranslationLanguage(
  label: string,
  locales: readonly string[] = [],
): DocumentTranslationLanguageResolution {
  const trimmed = label.trim();
  if (!trimmed) return { status: 'unknown' };

  const tag = trimmed.replace(/_/g, '-');
  const byCode = getDocumentTranslationLanguageByCode(tag);
  if (byCode) return { status: 'resolved', language: byCode };

  const wanted = normalizeLabel(trimmed);
  if (wanted) {
    const lookups = displayNamesFor(locales);
    const named = DOCUMENT_TRANSLATION_LANGUAGES.map((language) => ({
      language,
      names: namesOf(language, lookups),
    }));
    const wholeName = outcomeOf(
      named
        .filter(({ names }) => names.includes(wanted))
        .map(({ language }) => language),
    );
    if (wholeName) return wholeName;

    const wantedWords = wanted.split(' ');
    const words = outcomeOf(
      named
        .filter(({ names }) =>
          names.some((name) => hasEveryWord(name, wantedWords)),
        )
        .map(({ language }) => language),
    );
    if (words) return words;
  }

  if (LANGUAGE_TAG.test(tag)) {
    const tagged = outcomeOf(matchLanguageTag(tag));
    if (tagged) return tagged;
  }
  return { status: 'unknown' };
}
