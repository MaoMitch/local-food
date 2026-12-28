// Shopping list for a planned menu: gram shop aggregation → pantry
// subtraction → store-status badges → checkbox Markdown. Never stored, always
// recomputed from current state (menu slots + pantry/store tables + hub).
//
// Controller notes: deps mirror menu.ts's MenuDeps but resolveDeps there is
// private, so the default paths are duplicated here instead of exported.

import { join } from 'node:path';
import type { Db, MenuRow } from './db.ts';
import { getMenu, getSlots, listPantry, listStore, openDb } from './db.ts';
import type { GramOptions } from './gram.ts';
import { shopRecipes } from './gram.ts';
import { loadIngredients } from './ingredients.ts';
import type { MenuDeps } from './menu.ts';
import { normSlug } from './planner.ts';
import type { IngredientDb, ShopItem } from './types.ts';

export interface ShoppingRow extends ShopItem {
  storeStatus: 'ok' | 'missing' | 'unknown';
}

const DEFAULT_HUB = 'data/ingredients.yaml';
const DEFAULT_RECIPES_DIR = 'recipes';

/** Badge text per store status (French, exact — asserted by tests). */
const BADGES: Record<ShoppingRow['storeStatus'], string> = {
  ok: '✅ magasin',
  missing: '⚠️ hors liste magasin',
  unknown: '❓',
};

/**
 * Subtract pantry items (normalized-slug presence, entirely) and annotate the
 * rest with their store status: 'ok' when stocked, 'missing' when the hub
 * knows the ingredient but it is not in store_stock, 'unknown' when there is
 * no data about it at all.
 */
export function buildShoppingList(
  items: ShopItem[],
  ctx: { pantry: Set<string>; store: Set<string>; ingredients: IngredientDb },
): ShoppingRow[] {
  const pantry = new Set([...ctx.pantry].map(normSlug));
  const store = new Set([...ctx.store].map(normSlug));
  const known = new Set(Object.keys(ctx.ingredients).map(normSlug));
  const rows: ShoppingRow[] = [];
  for (const item of items) {
    const slug = normSlug(item.id);
    if (pantry.has(slug)) continue;
    const storeStatus = store.has(slug) ? 'ok' : known.has(slug) ? 'missing' : 'unknown';
    rows.push({ ...item, storeStatus });
  }
  return rows;
}

/**
 * Checkbox Markdown: '# Shopping list', menu week + servings, then one
 * '##' section per category (alphabetical; uncategorized rows last, under
 * 'Autre'). Rows within a category are sorted by name. Ends with '\n'.
 */
export function renderShoppingMarkdown(
  rows: ShoppingRow[],
  meta: { menu: MenuRow; generatedAt?: string },
): string {
  const groups = new Map<string, ShoppingRow[]>();
  for (const row of rows) {
    const category = row.category ?? 'Autre';
    const bucket = groups.get(category);
    if (bucket === undefined) groups.set(category, [row]);
    else bucket.push(row);
  }
  const categories = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  // Uncategorized rows always render last, even if 'Autre' sorts first.
  const ordered = categories.filter((c) => c !== 'Autre');
  if (groups.has('Autre')) ordered.push('Autre');

  const lines = [
    '# Shopping list',
    '',
    `Week of ${meta.menu.start_date} · ${meta.menu.servings} servings`,
  ];
  if (meta.generatedAt !== undefined) lines.push('', `Generated at ${meta.generatedAt}`);
  for (const category of ordered) {
    const bucket = [...groups.get(category) ?? []].sort((a, b) => a.name.localeCompare(b.name));
    lines.push('', `## ${category}`, '');
    for (const row of bucket) {
      lines.push(`- [ ] **${row.name}** — ${row.qtyDisplay} ${BADGES[row.storeStatus]}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Full pipeline for a planned menu: gather the slots' recipe files, one
 * `gram shop` call over all of them (scaled to the menu's servings), then
 * subtract pantry, annotate store status, and render the Markdown. Throws on
 * an unknown menu id or a menu that is not 'planned' yet.
 */
export async function computeShoppingList(
  menuId: number,
  deps: MenuDeps,
): Promise<{ rows: ShoppingRow[]; markdown: string }> {
  const dbPath = deps.dbPath ?? DEFAULT_HUB;
  const recipesDir = deps.recipesDir ?? DEFAULT_RECIPES_DIR;
  const opensDb = deps.db === undefined;
  const db: Db = deps.db ?? openDb();
  try {
    const menu = getMenu(db, menuId);
    if (menu === null) throw new Error(`no menu with id ${menuId}`);
    if (menu.status !== 'planned') {
      throw new Error(`menu ${menuId} is not planned (status '${menu.status}')`);
    }

    const files = getSlots(db, menuId)
      .filter((slot) => slot.recipe_slug !== null)
      .map((slot) => join(recipesDir, `${slot.recipe_slug}.gram`));
    const gramOpts: GramOptions & { scale?: number } = { dbPath, scale: menu.servings };
    const items = await shopRecipes(files, gramOpts);

    const rows = buildShoppingList(items, {
      pantry: new Set(listPantry(db)),
      store: new Set(listStore(db)),
      ingredients: loadIngredients(dbPath),
    });
    return { rows, markdown: renderShoppingMarkdown(rows, { menu }) };
  } finally {
    if (opensDb) db.close();
  }
}
