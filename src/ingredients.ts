// Ingredient hub: load/save of data/ingredients.yaml plus slug + alias helpers.
// The file is machine-managed (comments are NOT preserved on save); hand edits
// go through the app or are re-applied after import.

import { readFileSync, writeFileSync } from 'node:fs';
import { parse as parseYaml, stringify as yamlStringify } from 'yaml';
import type { IngredientDb, IngredientEntry } from './types.ts';

/** Lowercase, strip diacritics, collapse non-alphanumeric runs to '-'. */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Read YAML (wrapped `ingredients:` key or flat map); every entry needs a string `name`. */
export function loadIngredients(path: string): IngredientDb {
  const doc = parseYaml(readFileSync(path, 'utf8'));
  if (doc == null) return {};
  if (typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`Invalid ingredient DB at ${path}: expected a mapping`);
  }
  const root = doc as Record<string, unknown>;
  const wrapped = root.ingredients;
  const source =
    wrapped != null && typeof wrapped === 'object' && !Array.isArray(wrapped)
      ? (wrapped as Record<string, unknown>)
      : root;
  const db: IngredientDb = {};
  for (const [key, value] of Object.entries(source)) {
    if (
      value == null ||
      typeof value !== 'object' ||
      typeof (value as IngredientEntry).name !== 'string'
    ) {
      throw new Error(
        `Invalid ingredient DB at ${path}: entry "${key}" is missing a string "name"`,
      );
    }
    db[key] = value as IngredientEntry;
  }
  return db;
}

/** Write wrapped format, keys sorted alphabetically (git-friendly diffs). */
export function saveIngredients(path: string, db: IngredientDb): void {
  const sorted: IngredientDb = {};
  for (const key of Object.keys(db).sort()) sorted[key] = db[key];
  let text = yamlStringify({ ingredients: sorted }, { indent: 2 });
  if (!text.endsWith('\n')) text += '\n';
  writeFileSync(path, text, 'utf8');
}

/** Insert if slug absent; merge fields if present (entry wins per-field). */
export function addIngredient(db: IngredientDb, slug: string, entry: IngredientEntry): void {
  db[slug] = db[slug] ? { ...db[slug], ...entry } : { ...entry };
}

/** Match slug, name, or aliases case-insensitively; also try slugify(name) === slug. */
export function findIngredientByAlias(db: IngredientDb, name: string): string | null {
  const needle = name.trim().toLowerCase();
  const slugged = slugify(name);
  for (const [slug, entry] of Object.entries(db)) {
    if (entry.name.toLowerCase() === needle) return slug;
    if (entry.aliases?.some((alias) => alias.toLowerCase() === needle)) return slug;
    if (slug.toLowerCase() === needle || slug === slugged) return slug;
  }
  return null;
}
