import { CATEGORY_DICTIONARY } from './categoryDictionary';

/**
 * Normalizes text for deterministic keyword matching:
 * - lowercases
 * - replaces punctuation (except letters, digits, spaces) with spaces
 * - collapses multiple spaces
 */
export function normalizeForMatching(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Checks whether `phrase` appears in `text` on whole-word boundaries.
 * Prevents false positives like "pesawat" matching "es" or "botol" matching "tol".
 */
export function matchesWholePhrase(
  normalizedText: string,
  normalizedPhrase: string
): boolean {
  if (!normalizedText || !normalizedPhrase) return false;
  return ` ${normalizedText} `.includes(` ${normalizedPhrase} `);
}

interface CompiledDictionaryRule {
  slug: string;
  type: 'expense' | 'income';
  normalizedKeyword: string;
  wordCount: number;
}

const COMPILED_RULES: CompiledDictionaryRule[] = (() => {
  const rules: CompiledDictionaryRule[] = [];
  for (const entry of CATEGORY_DICTIONARY) {
    for (const kw of entry.keywords) {
      const norm = normalizeForMatching(kw);
      if (!norm) continue;
      rules.push({
        slug: entry.slug,
        type: entry.type,
        normalizedKeyword: norm,
        wordCount: norm.split(' ').length,
      });
    }
  }

  // Longest-phrase-first: more words first, then longer character length
  rules.sort((a, b) => {
    if (b.wordCount !== a.wordCount) return b.wordCount - a.wordCount;
    return b.normalizedKeyword.length - a.normalizedKeyword.length;
  });

  return rules;
})();

/**
 * Matches a transaction description against the built-in Indonesian/international dictionary
 * using longest-phrase-first + whole-word-boundary matching.
 */
export function matchDictionaryCategorySlug(
  description: string,
  type: 'expense' | 'income'
): string | null {
  const normDesc = normalizeForMatching(description);
  if (!normDesc) return null;

  for (const rule of COMPILED_RULES) {
    if (rule.type !== type) continue;
    if (matchesWholePhrase(normDesc, rule.normalizedKeyword)) {
      return rule.slug;
    }
  }

  return null;
}
