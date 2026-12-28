/**
 * Merge CookiGram's ingredient DB (data/cookigram-ingredients.yaml, MIT,
 * © Pierre Cousin) into the hub (data/ingredients.yaml).
 *
 * Rules:
 * - new slugs: keep name/aliases/category/nutrition; map category to our
 *   canonical French set; drop gram-only keys (piece_weight, conversions,
 *   pantry_staple, density);
 * - existing slugs: ours wins for name/category/season/origin/role/physical;
 *   absorb case-insensitively-deduped aliases and nutrition (only if we have
 *   none);
 * - aliases that collide with another entry's slug are excluded (they would
 *   shadow real entries during alias lookup);
 * - legacy English hub categories (Fruits & vegetables, Cheese, Fish &
 *   seafood, Céréales, Protéines) are remapped to the canonical French set
 *   so shopping-list sections don't duplicate.
 *
 * Usage: node scripts/merge-cookigram-ingredients.ts
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { pathToFileURL } from 'node:url';
import type { IngredientDb } from '../src/types.ts';
import { loadIngredients, saveIngredients, slugify } from '../src/ingredients.ts';

export const CATEGORY_MAP: Record<string, string> = {
  // → Fruits et légumes
  'Fruits et légumes': 'Fruits et légumes',
  'Fruits, légumes, légumineuses et oléagineux': 'Fruits et légumes',
  'Légumes et aromates': 'Fruits et légumes',
  'légumes et aromates': 'Fruits et légumes',
  Fruits: 'Fruits et légumes',
  'Fruits secs': 'Fruits et légumes',
  Légumineuses: 'Fruits et légumes',
  // → Viandes et poissons
  'Poissons, viandes, œufs': 'Viandes et poissons',
  'Viandes et poissons': 'Viandes et poissons',
  'Poissons et fruits de mer': 'Viandes et poissons',
  'Boucherie et volailles': 'Viandes et poissons',
  'Boucherie et volaille': 'Viandes et poissons',
  'Boucherie et charcuterie': 'Viandes et poissons',
  Charcuterie: 'Viandes et poissons',
  'Charcuterie et traiteur': 'Viandes et poissons',
  Viandes: 'Viandes et poissons',
  'Viandes et volailles': 'Viandes et poissons',
  // → Crèmerie
  Crèmerie: 'Crèmerie',
  'Crèmerie et oeufs': 'Crèmerie',
  Fromages: 'Crèmerie',
  'Produits laitiers': 'Crèmerie',
  'produits laitiers': 'Crèmerie',
  'Lait et produits laitiers': 'Crèmerie',
  'Produits laitiers et matières grasses': 'Crèmerie',
  'Produits laitiers et substituts': 'Crèmerie',
  // → Épicerie salée
  'Épicerie salée': 'Épicerie salée',
  'Epicerie salée': 'Épicerie salée',
  'épicerie salée': 'Épicerie salée',
  'Matières grasses': 'Épicerie salée',
  // → Épicerie sucrée
  'Épicerie sucrée': 'Épicerie sucrée',
  'Epicerie sucrée': 'Épicerie sucrée',
  'Produits sucrés': 'Épicerie sucrée',
  // → Épicerie
  Épicerie: 'Épicerie',
  'Fruits à coque et graines': 'Épicerie',
  'Féculents et céréales': 'Épicerie',
  'féculents et céréales': 'Épicerie',
  'Céréales et féculents': 'Épicerie',
  'Produits céréaliers': 'Épicerie',
  'Pâtes et préparations': 'Épicerie',
  'Conserves et bocaux': 'Épicerie',
  'Produits végétaux': 'Épicerie',
  Inconnue: 'Épicerie',
  // → Herbes et épices
  'Herbes et épices': 'Herbes et épices',
  'Herbes, épices et condiments': 'Herbes et épices',
  'Épices et condiments': 'Herbes et épices',
  // → Condiments
  Condiments: 'Condiments',
  'Condiments et assaisonnements': 'Condiments',
  'Condiments et aides culinaires': 'Condiments',
  // → Boulangerie
  Boulangerie: 'Boulangerie',
  // → Boissons
  Boissons: 'Boissons',
  'Boissons et liquides': 'Boissons',
  'Boissons et alcools': 'Boissons',
  'Boissons et condiments': 'Boissons',
};

// Our hub's original English seed categories → canonical French set, so the
// shopping list doesn't end up with parallel English/French sections.
export const LEGACY_CATEGORY_MAP: Record<string, string> = {
  'Fruits & vegetables': 'Fruits et légumes',
  Cheese: 'Crèmerie',
  'Fish & seafood': 'Viandes et poissons',
  Céréales: 'Épicerie',
  Protéines: 'Crèmerie',
};

/** Remap legacy English categories in place-semantics (pure copy). */
export function normalizeLegacyCategories(db: IngredientDb): IngredientDb {
  const out: IngredientDb = {};
  for (const [key, entry] of Object.entries(db)) {
    const remapped = entry.category ? LEGACY_CATEGORY_MAP[entry.category] : undefined;
    out[key] = remapped ? { ...entry, category: remapped } : { ...entry };
  }
  return out;
}

function mapCategory(cat: unknown): string {
  if (typeof cat !== 'string') return 'Épicerie';
  const trimmed = cat.trim().replace(/\s+/g, ' ');
  return CATEGORY_MAP[trimmed] ?? 'Épicerie';
}

export function mergeCookiGram(hub: IngredientDb, theirs: IngredientDb): IngredientDb {
  const slugSet = new Set(Object.keys(hub));
  for (const key of Object.keys(theirs)) slugSet.add(key);

  const out: IngredientDb = {};
  for (const [key, entry] of Object.entries(hub)) out[key] = { ...entry };

  for (const [slug, entry] of Object.entries(theirs)) {
    const existing = out[slug];
    if (existing) {
      // ours wins; absorb aliases + nutrition only
      const have = new Set((existing.aliases ?? []).map((a) => a.toLowerCase()));
      const absorbed = (existing.aliases ?? []).slice();
      if (entry.aliases) {
        for (const alias of entry.aliases) {
          if (slugSet.has(slugify(alias))) continue; // shadows a real slug
          const lower = alias.toLowerCase();
          if (have.has(lower)) continue;
          have.add(lower);
          absorbed.push(alias);
        }
      }
      if (absorbed.length > 0) existing.aliases = absorbed;
      if (!existing.nutrition && entry.nutrition) existing.nutrition = entry.nutrition;
    } else {
      const merged: IngredientDb[string] = { name: entry.name };
      const aliases = (entry.aliases ?? []).filter((a) => !slugSet.has(slugify(a)));
      if (aliases.length > 0) merged.aliases = aliases;
      merged.category = mapCategory(entry.category);
      if (entry.nutrition) merged.nutrition = entry.nutrition;
      // gram-only keys (piece_weight, conversions, pantry_staple, density)
      // are dropped by construction — only name/aliases/category/nutrition
      // are copied above.
      out[slug] = merged;
    }
  }
  return out;
}

function main(): void {
  const repoRoot = new URL('..', import.meta.url).pathname;
  const hubPath = join(repoRoot, 'data', 'ingredients.yaml');
  const sourcePath = join(repoRoot, 'data', 'cookigram-ingredients.yaml');
  if (!existsSync(sourcePath)) {
    console.error(`Missing ${sourcePath} — copy CookiGram's .gram/ingredients.yaml there first.`);
    process.exit(1);
  }
  const hub = loadIngredients(hubPath);
  const doc = parse(readFileSync(sourcePath, 'utf8'));
  const theirs = doc.ingredients as IngredientDb;
  const before = Object.keys(hub).length;
  const merged = normalizeLegacyCategories(mergeCookiGram(hub, theirs));
  saveIngredients(hubPath, merged);
  console.log(`Hub: ${before} → ${Object.keys(merged).length} ingredients (+${Object.keys(merged).length - before})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}