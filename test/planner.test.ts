import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isEligible, normSlug } from '../src/planner.ts';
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