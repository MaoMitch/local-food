// Weekly-menu planner — part 1: hard filters.
// isEligible() decides whether a single candidate recipe survives the opt-out
// rules (dislikes) and the toggleable filters (store whitelist, seasonality,
// locality). Ranking and greedy slot-filling build on this in Task 7.

import type { IngredientDb, IngredientEntry, RecipeSummary } from './types.ts';

export interface PlannerContext {
  recipes: RecipeSummary[];
  ingredients: IngredientDb;
  month: number; // 1..12 (month of menu start_date)
  dislikedRecipes: Set<string>;
  dislikedIngredients: Set<string>;
  pantry: Set<string>;
  store: Set<string>;
  toggles: { seasonality: boolean; locality: boolean; storeGating: boolean };
}

export interface Eligibility {
  ok: boolean;
  reasons: string[];
}

/** Lowercase, '-' → '_', trim — the shared form for every id comparison. */
export function normSlug(id: string): string {
  return id.trim().toLowerCase().replaceAll('-', '_');
}

function normSet(set: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const value of set) out.add(normSlug(value));
  return out;
}

/** DB entry for a gram ingredient id: exact key first, normalized slug fallback. */
function entryFor(db: IngredientDb, id: string): IngredientEntry | undefined {
  return db[id] ?? db[normSlug(id)];
}

const MAX_LISTED = 3;

/**
 * Apply the hard filters to one recipe. Fails if any rule applies; `reasons`
 * are short UI strings, collected for every failing rule (rule order:
 * disliked recipe, disliked ingredient, store gating, seasonality, locality).
 */
export function isEligible(recipe: RecipeSummary, ctx: PlannerContext): Eligibility {
  const reasons: string[] = [];

  if (normSet(ctx.dislikedRecipes).has(normSlug(recipe.slug))) {
    reasons.push('disliked-recipe');
  }

  const dislikedIngredients = normSet(ctx.dislikedIngredients);
  if (recipe.ingredients.some((u) => dislikedIngredients.has(normSlug(u.id)))) {
    reasons.push('disliked-ingredient');
  }

  if (ctx.toggles.storeGating) {
    const allowed = new Set([...normSet(ctx.store), ...normSet(ctx.pantry)]);
    const missing = recipe.ingredients.filter((u) => !allowed.has(normSlug(u.id)));
    if (missing.length > 0) {
      const listed = missing.slice(0, MAX_LISTED).map((u) => u.id).join(', ');
      reasons.push(`store-gating: ${listed}${missing.length > MAX_LISTED ? '…' : ''}`);
    }
  }

  if (ctx.toggles.seasonality) {
    // An ingredient without season data passes (assume year-round).
    const outOfSeason = recipe.ingredients.some((u) => {
      const months = entryFor(ctx.ingredients, u.id)?.season?.months;
      return months !== undefined && !months.includes(ctx.month);
    });
    if (outOfSeason) reasons.push('seasonality');
  }

  if (ctx.toggles.locality) {
    // Only origin === 'import' fails; missing origin is neutral.
    const nonLocal = recipe.ingredients.some(
      (u) => entryFor(ctx.ingredients, u.id)?.origin === 'import',
    );
    if (nonLocal) reasons.push('locality');
  }

  return { ok: reasons.length === 0, reasons };
}