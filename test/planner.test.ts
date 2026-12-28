import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_COOLDOWN,
  isEligible,
  normSlug,
  proposeWeek,
  rankCandidates,
  resolveMainIngredient,
} from '../src/planner.ts';
import type { PlannerContext } from '../src/planner.ts';
import type { IngredientDb, IngredientUsage, RecipeSummary } from '../src/types.ts';

const DB: IngredientDb = {
  courgette: { name: 'Courgette', season: { months: [6, 7, 8, 9] } },
  tomate: { name: 'Tomate', season: { months: [6, 7, 8, 9] }, origin: 'import' },
  sel: { name: 'Sel' }, // no season, no origin
};

function recipe(ingredients: IngredientUsage[]): RecipeSummary {
  return {
    slug: 'ratatouille',
    title: 'Ratatouille',
    file: 'recipes/ratatouille.gram',
    ingredients,
    warnings: [],
    missingIngredients: [],
  };
}

const RATATOUILLE = recipe([
  { id: 'courgette', name: 'Courgette' },
  { id: 'tomate', name: 'Tomate' },
  { id: 'sel', name: 'Sel' },
]);

function ctx(overrides: Partial<PlannerContext> = {}): PlannerContext {
  return {
    recipes: [],
    ingredients: DB,
    month: 8,
    dislikedRecipes: new Set(),
    dislikedIngredients: new Set(),
    pantry: new Set(),
    store: new Set(),
    toggles: { seasonality: false, locality: false, storeGating: false },
    ...overrides,
  };
}

test('normSlug: trim, lowercase, hyphen to underscore', () => {
  assert.equal(normSlug(' Courgette-Olive '), 'courgette_olive');
  assert.equal(normSlug('sel'), 'sel');
  assert.equal(normSlug('Artichaut-Violet'), 'artichaut_violet');
});

test('pass-through when all toggles are off', () => {
  // January (out of season), tomate is import, store empty — all ignored.
  const e = isEligible(RATATOUILLE, ctx({ month: 1 }));
  assert.deepEqual(e, { ok: true, reasons: [] });
});

test('disliked-recipe fails, slug normalized on both sides', () => {
  const e = isEligible(RATATOUILLE, ctx({ dislikedRecipes: new Set(['Ratatouille']) }));
  assert.equal(e.ok, false);
  assert.deepEqual(e.reasons, ['disliked-recipe']);
});

test('disliked-ingredient fails via normalized id', () => {
  const e = isEligible(RATATOUILLE, ctx({ dislikedIngredients: new Set([' Courgette ']) }));
  assert.equal(e.ok, false);
  assert.deepEqual(e.reasons, ['disliked-ingredient']);
});

test('store-gating fails on ids missing from store+pantry, naming them', () => {
  const e = isEligible(
    RATATOUILLE,
    ctx({ toggles: { seasonality: false, locality: false, storeGating: true } }),
  );
  assert.equal(e.ok, false);
  assert.deepEqual(e.reasons, ['store-gating: courgette, tomate, sel']);
});

test('store-gating passes when every id is in store or pantry (normalized both sides)', () => {
  const e = isEligible(
    RATATOUILLE,
    ctx({
      store: new Set(['Courgette', 'TOMATE']),
      pantry: new Set([' sel ']),
      toggles: { seasonality: false, locality: false, storeGating: true },
    }),
  );
  assert.equal(e.ok, true);
  assert.deepEqual(e.reasons, []);
});

test('store-gating reason lists at most 3 missing ids then …', () => {
  const big = recipe([
    { id: 'courgette', name: 'Courgette' },
    { id: 'tomate', name: 'Tomate' },
    { id: 'sel', name: 'Sel' },
    { id: 'oignon', name: 'Oignon' },
    { id: 'ail', name: 'Ail' },
  ]);
  const e = isEligible(
    big,
    ctx({ toggles: { seasonality: false, locality: false, storeGating: true } }),
  );
  assert.deepEqual(e.reasons, ['store-gating: courgette, tomate, sel…']);
});

test('seasonality fails in the wrong month, passes in season or without season data', () => {
  const on = { seasonality: true, locality: false, storeGating: false };

  const winter = isEligible(RATATOUILLE, ctx({ month: 1, toggles: on }));
  assert.equal(winter.ok, false);
  assert.deepEqual(winter.reasons, ['seasonality']);

  const summer = isEligible(RATATOUILLE, ctx({ month: 8, toggles: on }));
  assert.equal(summer.ok, true);

  // sel has no season entry: year-round, passes in January.
  const selOnly = isEligible(recipe([{ id: 'sel', name: 'Sel' }]), ctx({ month: 1, toggles: on }));
  assert.equal(selOnly.ok, true);
});

test('seasonality/origin lookup falls back to the normalized slug', () => {
  const db: IngredientDb = {
    'creme_fraiche': { name: 'Crème fraîche', season: { months: [1] } },
  };
  const e = isEligible(
    recipe([{ id: 'creme-fraiche', name: 'Crème fraîche' }]),
    ctx({ ingredients: db, month: 8, toggles: { seasonality: true, locality: false, storeGating: false } }),
  );
  assert.equal(e.ok, false);
  assert.deepEqual(e.reasons, ['seasonality']);
});

test('locality fails on origin import, passes when origin missing', () => {
  const on = { seasonality: false, locality: true, storeGating: false };

  const fail = isEligible(RATATOUILLE, ctx({ toggles: on }));
  assert.equal(fail.ok, false);
  assert.deepEqual(fail.reasons, ['locality']);

  const pass = isEligible(recipe([{ id: 'sel', name: 'Sel' }]), ctx({ toggles: on }));
  assert.equal(pass.ok, true);
  assert.deepEqual(pass.reasons, []);
});

test('all filters combine: reasons accumulate in rule order', () => {
  const e = isEligible(
    RATATOUILLE,
    ctx({
      month: 1,
      dislikedRecipes: new Set(['ratatouille']),
      dislikedIngredients: new Set(['sel']),
      toggles: { seasonality: true, locality: true, storeGating: true },
    }),
  );
  assert.equal(e.ok, false);
  assert.deepEqual(e.reasons, [
    'disliked-recipe',
    'disliked-ingredient',
    'store-gating: courgette, tomate, sel',
    'seasonality',
    'locality',
  ]);
});

// --- Task 7: main ingredient, ranking, week proposal -----------------------

const MASS_DB: IngredientDb = {
  boeuf: { name: 'Bœuf', role: 'main' },
  poulet: { name: 'Poulet', role: 'main' },
  poisson: { name: 'Poisson', role: 'main' },
  tofu: { name: 'Tofu', role: 'main' },
  sel: { name: 'Sel' },
  tomate: { name: 'Tomate' },
  oignon: { name: 'Oignon' },
};

function mainRecipe(slug: string, mainId: string): RecipeSummary {
  return {
    slug,
    title: slug,
    file: `recipes/${slug}.gram`,
    ingredients: [
      { id: mainId, name: mainId, normalizedMass: 200 },
      { id: 'sel', name: 'Sel' },
    ],
    warnings: [],
    missingIngredients: [],
  };
}

const FOUR: RecipeSummary[] = [
  mainRecipe('plat-boeuf', 'boeuf'),
  mainRecipe('plat-poulet', 'poulet'),
  mainRecipe('plat-poisson', 'poisson'),
  mainRecipe('plat-tofu', 'tofu'),
];
const FOUR_SLUGS = new Set(FOUR.map((r) => r.slug));

function weekCtx(overrides: Partial<PlannerContext> = {}): PlannerContext {
  return ctx({ ingredients: MASS_DB, ...overrides });
}

test('resolveMainIngredient prefers role:main over a heavier non-main', () => {
  const r = recipe([
    { id: 'sel', name: 'Sel', normalizedMass: 500 },
    { id: 'boeuf', name: 'Bœuf', normalizedMass: 200 },
  ]);
  assert.equal(resolveMainIngredient(r, MASS_DB), 'boeuf');
});

test('resolveMainIngredient falls back to the heaviest ingredient when none is tagged', () => {
  const r = recipe([
    { id: 'tomate', name: 'Tomate', normalizedMass: 150 },
    { id: 'oignon', name: 'Oignon', normalizedMass: 300 },
    { id: 'sel', name: 'Sel', normalizedMass: 5 },
  ]);
  assert.equal(resolveMainIngredient(r, MASS_DB), 'oignon');
});

test('resolveMainIngredient treats missing mass as 0 among role:mains', () => {
  const r = recipe([
    { id: 'boeuf', name: 'Bœuf' },
    { id: 'poulet', name: 'Poulet', normalizedMass: 100 },
  ]);
  assert.equal(resolveMainIngredient(r, MASS_DB), 'poulet');
});

test('resolveMainIngredient returns null when no ingredient has mass data', () => {
  const r = recipe([{ id: 'tomate', name: 'Tomate' }, { id: 'sel', name: 'Sel' }]);
  assert.equal(resolveMainIngredient(r, MASS_DB), null);
});

test('rankCandidates: score = rng() * 0.25 − 0.3 × main count; null main is exempt', () => {
  const mainsInWeek = new Map([['boeuf', 2]]);
  const noMass = recipe([{ id: 'tomate', name: 'Tomate' }, { id: 'sel', name: 'Sel' }]);
  const ranked = rankCandidates([mainRecipe('plat-boeuf', 'boeuf'), noMass], weekCtx(), {
    rng: () => 0.5,
    mainsInWeek,
  });
  // 0.5 * 0.25 = 0.125; boeuf penalty 2 * 0.3 = 0.6.
  assert.equal(ranked[0].main, 'boeuf');
  assert.ok(Math.abs(ranked[0].score - (0.125 - 0.6)) < 1e-9);
  assert.equal(ranked[1].main, null);
  assert.equal(ranked[1].score, 0.125);
});

test('proposeWeek: different seeds give different orders, both valid', () => {
  const c = weekCtx();
  const a = proposeWeek(FOUR, c, { seed: 1 });
  const b = proposeWeek(FOUR, c, { seed: 2 });
  assert.equal(a.length, 7);
  assert.equal(b.length, 7);
  for (const slug of [...a, ...b]) assert.ok(FOUR_SLUGS.has(slug), `unknown slug ${slug}`);
  assert.notDeepEqual(a, b);
});

test('proposeWeek: slots parameter controls the proposal length', () => {
  assert.equal(proposeWeek(FOUR, weekCtx(), { seed: 1, slots: 3 }).length, 3);
});

test('proposeWeek: cooldown respected when alternatives exist', () => {
  const out = proposeWeek(FOUR, weekCtx(), { seed: 5 });
  const mainOf = new Map(FOUR.map((r) => [r.slug, r.ingredients[0].id]));
  for (let i = 0; i < out.length; i++) {
    for (let j = Math.max(0, i - DEFAULT_COOLDOWN); j < i; j++) {
      assert.notEqual(
        mainOf.get(out[i]),
        mainOf.get(out[j]),
        `main repeats within cooldown at positions ${j},${i}`,
      );
    }
  }
});

test('proposeWeek: a single eligible recipe repeats for all slots', () => {
  const out = proposeWeek([mainRecipe('seul', 'boeuf')], weekCtx(), { seed: 1 });
  assert.deepEqual(out, Array(7).fill('seul'));
});

test('proposeWeek: same seed produces identical output', () => {
  const c = weekCtx();
  assert.deepEqual(proposeWeek(FOUR, c, { seed: 42 }), proposeWeek(FOUR, c, { seed: 42 }));
});

test('proposeWeek: no eligible recipes yields an empty proposal', () => {
  const c = weekCtx({ dislikedRecipes: new Set(FOUR.map((r) => r.slug)) });
  assert.deepEqual(proposeWeek(FOUR, c, { seed: 1 }), []);
});
