import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeExpenseCategory } from '../../constants/categories';
import {
  matchDictionaryCategorySlug,
  matchesWholePhrase,
  normalizeForMatching,
} from '../../parser/categoryMatcher';
import type { CategoryRecord } from '../../types/domain';

export interface CategoryRuleRow {
  keyword: string;
  priority: number;
  category: CategoryRecord | CategoryRecord[] | null;
}

/**
 * Matches a transaction description against category rules (case-insensitive, whole-word-boundary),
 * ordered by longest-phrase-first (word count DESC, length DESC), then priority DESC.
 */
export function matchCategoryRule(
  description: string,
  type: 'expense' | 'income',
  rules: CategoryRuleRow[]
): CategoryRecord | null {
  const descNorm = normalizeForMatching(description);
  if (!descNorm || rules.length === 0) return null;

  const prepared = rules
    .map((rule) => {
      const kwNorm = normalizeForMatching(rule.keyword);
      return {
        rule,
        kwNorm,
        wordCount: kwNorm ? kwNorm.split(' ').length : 0,
      };
    })
    .filter((item) => item.kwNorm.length > 0);

  prepared.sort((a, b) => {
    if (b.wordCount !== a.wordCount) return b.wordCount - a.wordCount;
    if (b.kwNorm.length !== a.kwNorm.length) return b.kwNorm.length - a.kwNorm.length;
    return b.rule.priority - a.rule.priority;
  });

  for (const { rule, kwNorm } of prepared) {
    const cat = Array.isArray(rule.category)
      ? rule.category[0]
      : rule.category;
    if (!cat || cat.type !== type) continue;

    if (matchesWholePhrase(descNorm, kwNorm)) {
      return cat;
    }
  }

  return null;
}

export class CategoryService {
  constructor(private readonly supabase: SupabaseClient) {}

  async resolveCategory(
    userId: string,
    type: 'expense' | 'income',
    categorySlug: string | null,
    description: string
  ): Promise<CategoryRecord> {
    // 1. Explicit #category_slug tag or canonical category name (in-memory match avoids PostgREST .or() overwrite/injection)
    if (categorySlug) {
      const normalizedTarget =
        type === 'expense'
          ? normalizeExpenseCategory(categorySlug)
          : categorySlug.trim();
      const targetSlugLower = categorySlug.trim().toLowerCase();
      const targetNameLower = normalizedTarget.toLowerCase();

      const { data, error } = await this.supabase
        .from('categories')
        .select('id, user_id, name, slug, type, icon, color')
        .eq('type', type)
        .or(`user_id.eq.${userId},user_id.is.null`)
        .order('user_id', { ascending: false, nullsFirst: false });

      if (!error && Array.isArray(data) && data.length > 0) {
        const rows = data as CategoryRecord[];
        const exactMatch = rows.find(
          (c) =>
            String(c.slug ?? '').toLowerCase() === targetSlugLower ||
            String(c.name ?? '').toLowerCase() === targetNameLower
        );
        if (exactMatch) {
          return exactMatch;
        }
      }
    }

    // 2. Deterministic auto-categorizer via DB category_rules (longest-phrase-first + word-boundary)
    const { data: rulesData } = await this.supabase
      .from('category_rules')
      .select(
        'keyword, priority, category:categories!inner(id, user_id, name, slug, type, icon, color)'
      )
      .or(`user_id.eq.${userId},user_id.is.null`)
      .order('priority', { ascending: false });

    const rules = (rulesData ?? []) as unknown as CategoryRuleRow[];
    const matchedCategory = matchCategoryRule(description, type, rules);
    if (matchedCategory) {
      return matchedCategory;
    }

    // 3. Built-in massive Indonesian/international dictionary fallback
    const dictSlug = matchDictionaryCategorySlug(description, type);
    if (dictSlug) {
      const { data: dictCat, error: dictError } = await this.supabase
        .from('categories')
        .select('id, user_id, name, slug, type, icon, color')
        .eq('type', type)
        .eq('slug', dictSlug)
        .or(`user_id.eq.${userId},user_id.is.null`)
        .order('user_id', { ascending: false, nullsFirst: false })
        .limit(1);

      if (!dictError && dictCat && dictCat.length > 0) {
        return dictCat[0] as CategoryRecord;
      }
    }

    // 4. Fallback to 'lainnya' (expense) or 'lainnya-in' (income)
    const fallbackSlug = type === 'income' ? 'lainnya-in' : 'lainnya';
    const { data: fallback, error: fallbackError } = await this.supabase
      .from('categories')
      .select('id, user_id, name, slug, type, icon, color')
      .is('user_id', null)
      .eq('type', type)
      .eq('slug', fallbackSlug)
      .single();

    if (fallbackError || !fallback) {
      throw new Error('Default fallback category missing in database');
    }

    return fallback as CategoryRecord;
  }

  async getCategoriesByType(
    userId: string,
    type: 'expense' | 'income'
  ): Promise<CategoryRecord[]> {
    const { data, error } = await this.supabase
      .from('categories')
      .select('id, user_id, name, slug, type, icon, color')
      .eq('type', type)
      .or(`user_id.eq.${userId},user_id.is.null`)
      .order('name', { ascending: true });

    if (error) {
      throw new Error(`Supabase categories lookup failed: ${error.code ?? 'ERR'}`);
    }

    return (data ?? []) as CategoryRecord[];
  }
}
