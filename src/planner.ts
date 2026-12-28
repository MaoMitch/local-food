// Weekly-menu planner. Hard filters (isEligible) decide whether a candidate
// recipe survives the opt-out rules (dislikes) and the toggleable filters
// (store whitelist, seasonality, locality). The soft layer on top: resolve the
// recipe's "main" ingredient, rank candidates with seeded randomness + a
// variety penalty, and greedily fill week slots with a cooldown window.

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

/**
 * The recipe's "main" ingredient id (as written in the recipe): among
 * ingredients whose DB entry has `role: 'main'`, the heaviest by
 * normalizedMass (missing mass counts as 0); when nothing is tagged, the
 * heaviest ingredient overall. Null when no ingredient has mass data at all —
 * such a recipe exerts no variety pressure.
 */
export function resolveMainIngredient(
  recipe: RecipeSummary,
  ingredients: IngredientDb,
): string | null {
  const hasMass = recipe.ingredients.some((u) => u.normalizedMass !== undefined);
  if (!hasMass) return null;

  const mains = recipe.ingredients.filter((u) => entryFor(ingredients, u.id)?.role === 'main');
  const pool = mains.length > 0 ? mains : recipe.ingredients;

  let best = pool[0];
  for (const u of pool.slice(1)) {
    if ((u.normalizedMass ?? 0) > (best.normalizedMass ?? 0)) best = u;
  }
  return best.id;
}

/** Standard mulberry32 PRNG: deterministic per seed, values in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface RankOptions {
  rng: () => number;
  mainsInWeek: Map<string, number>;
}

/**
 * Score each candidate once: rng() * 0.25 − 0.3 × (times its main already
 * appears in the week). `main` is the normalized slug, or null when the recipe
 * has no mass data (no penalty). Ties keep the input order (stable sort
 * downstream), so the result is fully deterministic given the rng sequence.
 */
export function rankCandidates(
  recipes: RecipeSummary[],
  ctx: PlannerContext,
  opts: RankOptions,
): { recipe: RecipeSummary; main: string | null; score: number }[] {
  return recipes.map((recipe) => {
    const mainId = resolveMainIngredient(recipe, ctx.ingredients);
    const main = mainId === null ? null : normSlug(mainId);
    const penalty = main === null ? 0 : 0.3 * (opts.mainsInWeek.get(main) ?? 0);
    return { recipe, main, score: opts.rng() * 0.25 - penalty };
  });
}

/** Default cooldown: a main is blocked for this many slots after it appears. */
export const DEFAULT_COOLDOWN = 3;

/**
 * Greedy week proposal: filter to eligible recipes, rank them once with
 * mulberry32(seed), then fill `slots` positions (default 7). Each position
 * takes the highest-score candidate whose main did not appear in the last
 * `cooldown` positions; if every candidate is blocked, the cooldown relaxes
 * and the overall best is taken (repeats allowed when nothing else exists).
 * Returns recipe slugs, one per position. An empty eligible set yields an
 * empty proposal — callers decide how to surface "nothing to propose".
 */
export function proposeWeek(
  recipes: RecipeSummary[],
  ctx: PlannerContext,
  opts: { seed: number; slots?: number; cooldown?: number },
): string[] {
  const slots = opts.slots ?? 7;
  const cooldown = opts.cooldown ?? DEFAULT_COOLDOWN;

  const eligible = recipes.filter((recipe) => isEligible(recipe, ctx).ok);
  if (eligible.length === 0) return [];

  // Ranked once: the randomness (and the zero-start variety penalty) is fixed
  // per seed; per-slot variety is enforced by the cooldown window below.
  const mainsInWeek = new Map<string, number>();
  const ranked = rankCandidates(eligible, ctx, { rng: mulberry32(opts.seed), mainsInWeek });
  const order = [...ranked].sort((a, b) => b.score - a.score);

  const slugs: string[] = [];
  const placedMains: (string | null)[] = [];
  for (let i = 0; i < slots; i++) {
    const blocked = new Set(
      placedMains
        .slice(Math.max(0, i - cooldown), i)
        .filter((m): m is string => m !== null),
    );
    const pick = order.find((c) => c.main === null || !blocked.has(c.main)) ?? order[0];
    slugs.push(pick.recipe.slug);
    placedMains.push(pick.main);
    if (pick.main !== null) {
      mainsInWeek.set(pick.main, (mainsInWeek.get(pick.main) ?? 0) + 1);
    }
  }
  return slugs;
}
