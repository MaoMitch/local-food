import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeCookiGram,
  normalizeLegacyCategories,
  CATEGORY_MAP,
  LEGACY_CATEGORY_MAP,
} from '../scripts/merge-cookigram-ingredients.ts';
import type { IngredientDb } from '../src/types.ts';

const THEIRS: IngredientDb = {
  ail: {
    name: 'Ail',
    aliases: ["Gousses d'ail", 'gousses d’ail entières'],
    category: 'Fruits et légumes',
    nutrition: { calories: 131, protein: 7, fat: 0.5, carbs: 27 },
    piece_weight: { piece: 5, piece_name: 'gousse' },
  },
  'jus-d-orange': { name: "Jus d'orange", category: 'Boissons', nutrition: { calories: 45 } },
  'poivre-moulu': { name: 'Poivre moulu', category: 'Épices et condiments' },
  'nouilles-chinoises': { name: 'Nouilles chinoises', category: 'Inconnue' },
  // slug collides with an existing hub entry — ours must survive intact
  oignons: {
    name: 'Oignons',
    aliases: ['oignon jaune', 'oignons jaunes'],
    category: 'Fruits et légumes',
    nutrition: { calories: 40 },
  },
  // raw CookiGram YAML shapes: partial nutrition, gram-only extra keys;
  // the double assertion models untyped yaml input, not a typed IngredientDb
} as unknown as IngredientDb;

test('new entries: category mapped, gram-only keys dropped, name preserved', () => {
  const out = mergeCookiGram({}, THEIRS);
  assert.equal(out.ail.category, 'Fruits et légumes'); // mapped from Fruits et légumes
  assert.deepEqual(out.ail.aliases, ['Gousses d\'ail', 'gousses d’ail entières']);
  assert.deepEqual(out.ail.nutrition, { calories: 131, protein: 7, fat: 0.5, carbs: 27 });
  assert.equal('piece_weight' in (out.ail as object), false);
  assert.equal('conversions' in (out.ail as object), false);
});

test('unknown CookiGram categories map to Epicerie', () => {
  const out = mergeCookiGram({}, THEIRS);
  assert.equal(out['nouilles-chinoises'].category, CATEGORY_MAP['Inconnue'] ?? 'Epicerie');
  assert.equal(CATEGORY_MAP['Inconnue'], 'Épicerie');
});

test('overlapping slugs: keep ours, absorb aliases (case-insensitive dedupe) and missing nutrition', () => {
  const ours: IngredientDb = {
    oignons: {
      name: 'Oignon',
      category: 'Légumes',
      season: { months: [1, 2, 3] },
      origin: 'fr',
      aliases: ['oignon jaune'],
    },
  };
  const out = mergeCookiGram(ours, THEIRS);
  // our fields untouched
  assert.equal(out.oignons.name, 'Oignon');
  assert.equal(out.oignons.category, 'Légumes');
  assert.deepEqual(out.oignons.season, { months: [1, 2, 3] });
  assert.equal(out.oignons.origin, 'fr');
  // case-insensitive duplicate not re-added; fresh alias absorbed
  assert.deepEqual(out.oignons.aliases, ['oignon jaune', 'oignons jaunes']);
  // their nutrition absorbed only because ours lacked it
  assert.deepEqual(out.oignons.nutrition, { calories: 40 });
});

test('existing nutrition is NOT overwritten by theirs', () => {
  const out = mergeCookiGram(
    { ail: { name: 'Ail', nutrition: { calories: 999 } } } as unknown as IngredientDb,
    THEIRS,
  );
  assert.equal(out.ail.nutrition?.calories, 999);
});

test('aliases that collide with another entry slug are excluded', () => {
  // jus-d-orange has no alias here; simulate: entry whose alias equals a slug of another merged entry
  const out = mergeCookiGram(
    {},
    {
      orange: { name: 'Orange', aliases: ["Jus d'orange"] },
      'jus-d-orange': { name: "Jus d'orange" },
    },
  );
  assert.equal(out.orange.aliases, undefined);
});

test('idempotent: running twice changes nothing', () => {
  const once = mergeCookiGram({}, THEIRS);
  const twice = mergeCookiGram(once, THEIRS);
  assert.deepEqual(twice, once);
});

test('all mapped categories are canonical French sets', () => {
  const canonical = new Set([
    'Fruits et légumes',
    'Viandes et poissons',
    'Crèmerie',
    'Épicerie sucrée',
    'Épicerie salée',
    'Épicerie',
    'Herbes et épices',
    'Condiments',
    'Boulangerie',
    'Boissons',
  ]);
  for (const v of Object.values(CATEGORY_MAP)) {
    assert.ok(canonical.has(v), `non-canonical target: ${v}`);
  }
});

// Every distinct `category` value observed in data/cookigram-ingredients.yaml
// (411 entries). Regression guard: a variant missing from CATEGORY_MAP would
// silently fall through to the 'Épicerie' catch-all and bloat one shopping
// section. The one entry without a category (vin-blanc) is handled by
// mapCategory's non-string fallback.
const OBSERVED_COOKIGRAM_CATEGORIES = [
  'Légumes et aromates',
  'Condiments',
  'Condiments et assaisonnements',
  'Boucherie et volailles',
  'Produits laitiers et matières grasses',
  'Fruits à coque et graines',
  'Épicerie salée',
  'Herbes et épices',
  'Poissons et fruits de mer',
  'Féculents et céréales',
  'Fromages',
  'Fruits',
  'Épicerie sucrée',
  'Céréales et féculents',
  'épicerie salée',
  'Boissons et liquides',
  'Produits céréaliers',
  'Fruits et légumes',
  'Fruits, légumes, légumineuses et oléagineux',
  'Conserves et bocaux',
  'Crèmerie et oeufs',
  'Viandes',
  'Boucherie et volaille',
  'Matières grasses',
  'Produits laitiers',
  'Charcuterie',
  'Boulangerie',
  'Boissons',
  'Lait et produits laitiers',
  'Boissons et alcools',
  'Produits sucrés',
  'Pâtes et préparations',
  'Poissons, viandes, œufs',
  'Épicerie',
  'Condiments et aides culinaires',
  'Boucherie et charcuterie',
  'Légumineuses',
  'Épices et condiments',
  'produits laitiers',
  'Fruits secs',
  'Produits laitiers et substituts',
  'Viandes et volailles',
  'Boissons et condiments',
  'Charcuterie et traiteur',
  'Produits végétaux',
  'féculents et céréales',
  'légumes et aromates',
];

test('every observed CookiGram category variant is explicitly mapped', () => {
  for (const variant of OBSERVED_COOKIGRAM_CATEGORIES) {
    assert.ok(variant in CATEGORY_MAP, `unmapped CookiGram category: ${variant}`);
  }
});

test('legacy English hub categories are remapped to the canonical French set', () => {
  const legacy: IngredientDb = {
    'salade-mixte': { name: 'Salade mixte', category: 'Fruits & vegetables' },
    comte: { name: 'Comté', category: 'Cheese' },
    daurade: { name: 'Daurade', category: 'Fish & seafood' },
    riz: { name: 'Riz', category: 'Céréales' },
    lait: { name: 'Lait', category: 'Protéines' },
  };
  const out = normalizeLegacyCategories(legacy);
  assert.equal(out['salade-mixte'].category, 'Fruits et légumes');
  assert.equal(out.comte.category, 'Crèmerie');
  assert.equal(out.daurade.category, 'Viandes et poissons');
  assert.equal(out.riz.category, 'Épicerie');
  assert.equal(out.lait.category, 'Crèmerie');
});

test('normalizeLegacyCategories: idempotent; unknown or missing categories untouched', () => {
  const db: IngredientDb = {
    a: { name: 'A', category: 'Cheese' },
    b: { name: 'B', category: 'Légumes' }, // not a legacy key — untouched
    c: { name: 'C' }, // no category — untouched
  };
  const once = normalizeLegacyCategories(db);
  assert.equal(once.a.category, 'Crèmerie');
  assert.equal(once.b.category, 'Légumes');
  assert.equal(once.c.category, undefined);
  assert.deepEqual(normalizeLegacyCategories(once), once);
});