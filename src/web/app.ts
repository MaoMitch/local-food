// Hono app for the "This week" and "Shopping" pages. Every request builds
// its state fresh from `deps` (better-sqlite3 is sync, the scale is tiny):
// handlers open local-food.db, read, act, re-render, close. POST routes
// answer with the `#week` fragment content so htmx swaps it in place
// (default innerHTML).

import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { layout } from './layout.ts';
import {
  getPlannedMenu, getProposedMenu, getSettings, getSlots, listDislikes,
  listPantry, listStore, openDb, setSlotLocked,
  type Db, type MenuRow, type MenuSlotRow,
} from '../db.ts';
import { confirmWeek, listRecipeFiles, proposeMenu, rerollSlot, swapSlot } from '../menu.ts';
import { computeShoppingList, type ShoppingRow } from '../shopping.ts';
import { buildRecipeCached } from '../gram.ts';
import { loadIngredients } from '../ingredients.ts';
import { isEligible, type PlannerContext } from '../planner.ts';
import type { IngredientDb, RecipeSummary } from '../types.ts';

export interface WebDeps {
  /** Ingredient hub yaml (gram --db); default 'data/ingredients.yaml'. */
  dbPath?: string;
  /** Recipe directory; default 'recipes'. */
  recipesDir?: string;
}

const DEFAULT_HUB = 'data/ingredients.yaml';
const DEFAULT_RECIPES_DIR = 'recipes';

const DAY_FMT = new Intl.DateTimeFormat('fr-FR', {
  weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
});

/** '2026-01-05' + 0 days → 'Lundi 5 janvier' (same formatting as menu.ts). */
function frDay(iso: string, offsetDays = 0): string {
  const date = new Date(new Date(`${iso}T00:00:00Z`).getTime() + offsetDays * 86_400_000);
  const formatted = DAY_FMT.format(date);
  return formatted.charAt(0).toUpperCase() + formatted.slice(1);
}

function esc(value: string): string {
  return value
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/** Compile every candidate recipe file (disk-cached); one gram build per file. */
async function compileRecipes(hubPath: string, recipesDir: string): Promise<RecipeSummary[]> {
  const files = listRecipeFiles(recipesDir);
  return Promise.all(
    files.map((name) => buildRecipeCached(join(recipesDir, name), { dbPath: hubPath })),
  );
}

/** Planner context mirroring menu.ts's private one: opt-outs + toggles from db. */
function plannerContext(
  db: Db,
  recipes: RecipeSummary[],
  ingredients: IngredientDb,
  month: number,
): PlannerContext {
  const settings = getSettings(db);
  const dislikes = listDislikes(db);
  return {
    recipes,
    ingredients,
    month,
    dislikedRecipes: new Set(dislikes.filter((d) => d.kind === 'recipe').map((d) => d.slug)),
    dislikedIngredients: new Set(dislikes.filter((d) => d.kind === 'ingredient').map((d) => d.slug)),
    pantry: new Set(listPantry(db)),
    store: new Set(listStore(db)),
    toggles: {
      seasonality: settings.seasonality === '1',
      locality: settings.locality === '1',
      storeGating: settings.store_gating === '1',
    },
  };
}

interface WeekView {
  menu: MenuRow;
  slots: MenuSlotRow[];
  bySlug: Map<string, RecipeSummary>;
  /** Recipes surviving the planner filters — the swap <select> options. */
  eligible: RecipeSummary[];
}

/** Planned menu if it exists, else proposed, else null (empty state). */
async function weekView(db: Db, hubPath: string, recipesDir: string): Promise<WeekView | null> {
  const menu = getPlannedMenu(db) ?? getProposedMenu(db);
  if (menu === null) return null;
  const recipes = await compileRecipes(hubPath, recipesDir);
  const ingredients = loadIngredients(hubPath);
  const month = Number(menu.start_date.slice(5, 7));
  const ctx = plannerContext(db, recipes, ingredients, month);
  return {
    menu,
    slots: getSlots(db, menu.id),
    bySlug: new Map(recipes.map((recipe) => [recipe.slug, recipe])),
    eligible: recipes.filter((recipe) => isEligible(recipe, ctx).ok),
  };
}

/** One slot row: day, title (or —), kcal (or —), and the action forms. */
function slotRow(view: WeekView, slot: MenuSlotRow, editable: boolean): string {
  const recipe = slot.recipe_slug === null ? undefined : view.bySlug.get(slot.recipe_slug);
  // kcal ruling (binding): nutrition.total.calories as-is, never servings-scaled.
  const calories = recipe?.nutrition?.total?.calories;
  const kcal = calories === undefined ? '—' : `~${Math.round(calories)} kcal`;
  const title = recipe === undefined ? '—' : esc(recipe.title);
  return `      <tr>
        <td>${frDay(view.menu.start_date, slot.position)}</td>
        <td>${title}</td>
        <td>${kcal}</td>
        <td>${editable ? slotActions(view, slot) : ''}</td>
      </tr>`;
}

function slotActions(view: WeekView, slot: MenuSlotRow): string {
  const position = `<input type="hidden" name="position" value="${slot.position}">`;
  const lock = `<form hx-post="/menu/lock" hx-target="#week">${position}`
    + `<button type="submit" title="${slot.locked ? 'Unlock' : 'Lock'}">${slot.locked ? '🔓' : '🔒'}</button></form>`;
  // Reroll is hidden while the slot is locked.
  const reroll = slot.locked ? ''
    : `<form hx-post="/menu/reroll" hx-target="#week">${position}`
      + `<button type="submit" title="Reroll">↻</button></form>`;
  const options = view.eligible
    .map((recipe) => `<option value="${esc(recipe.slug)}"`
      + `${recipe.slug === slot.recipe_slug ? ' selected' : ''}>${esc(recipe.title)}</option>`)
    .join('');
  const swap = `<form hx-post="/menu/swap" hx-target="#week">${position}`
    + `<select name="recipe">${options}</select>`
    + `<button type="submit">Swap</button></form>`;
  return `${lock} ${reroll} ${swap}`;
}

const EMPTY_STATE = `<p>No menu for this week yet.</p>
<form hx-post="/menu/propose" hx-target="#week"><button type="submit">Propose a week</button></form>`;

/** The `#week` fragment: empty state, or the week table (+ confirm while proposed). */
async function weekSection(db: Db, hubPath: string, recipesDir: string): Promise<string> {
  const view = await weekView(db, hubPath, recipesDir);
  if (view === null) return EMPTY_STATE;
  const editable = view.menu.status === 'proposed';
  const rows = view.slots.map((slot) => slotRow(view, slot, editable)).join('\n');
  const footer = editable
    ? `<form hx-post="/menu/confirm" hx-target="#week"><button type="submit">Confirm week</button></form>`
    : '<p>Week confirmed.</p>';
  return `  <h2>${frDay(view.menu.start_date)}</h2>
  <table>
    <thead>
      <tr><th>Day</th><th>Recipe</th><th>kcal</th><th>Actions</th></tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>
${footer}`;
}

function errorSection(message: string): string {
  return `<p class="error">${esc(message)}</p>\n${EMPTY_STATE}`;
}

/** Friendly French one-liners for the errors menu.ts can throw. */
function friendlyError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith('no eligible recipes:')) {
    const detail = message.slice('no eligible recipes:'.length).trim();
    return detail === ''
      ? 'Aucune recette éligible pour cette semaine.'
      : `Aucune recette éligible pour cette semaine (${detail}).`;
  }
  if (message.startsWith('no menu with id')) return "Ce menu n'existe plus.";
  if (/^position \d+ out of range/.test(message)) return 'Position invalide.';
  return 'Action impossible pour le moment.';
}

const NO_PROPOSED = 'Aucun menu proposé à modifier.';

/** Store badges mirroring shopping.ts's BADGES (deliberately not exported). */
const SHOP_BADGES: Record<ShoppingRow['storeStatus'], string> = {
  ok: '✅ magasin',
  missing: '⚠️ hors liste magasin',
  unknown: '❓',
};

/**
 * Shopping page body: category-grouped list (same grouping/order as the
 * markdown: alphabetical, uncategorized last under 'Autre', rows by name),
 * then the raw markdown in a collapsed <details> for select & copy.
 */
function shoppingSection(rows: ShoppingRow[], markdown: string): string {
  if (rows.length === 0) {
    return '  <p>Rien à acheter — votre placard couvre déjà tout le menu.</p>';
  }
  const groups = new Map<string, ShoppingRow[]>();
  for (const row of rows) {
    const category = row.category ?? 'Autre';
    const bucket = groups.get(category);
    if (bucket === undefined) groups.set(category, [row]);
    else bucket.push(row);
  }
  const categories = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  const ordered = categories.filter((c) => c !== 'Autre');
  if (groups.has('Autre')) ordered.push('Autre');

  const sections = ordered.map((category) => {
    const items = [...(groups.get(category) ?? [])]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((row) => `      <li>${esc(row.name)} — ${esc(row.qtyDisplay)} `
        + `<span class="badge">${SHOP_BADGES[row.storeStatus]}</span></li>`)
      .join('\n');
    return `    <h3>${esc(category)}</h3>
    <ul>
${items}
    </ul>`;
  }).join('\n');

  return `<h2>Shopping list</h2>
${sections}
  <details>
    <summary>Version Markdown — sélectionner &amp; copier</summary>
    <pre>${esc(markdown)}</pre>
  </details>`;
}

export function createApp(deps: WebDeps = {}): Hono {
  const hubPath = deps.dbPath ?? DEFAULT_HUB;
  const recipesDir = deps.recipesDir ?? DEFAULT_RECIPES_DIR;
  const menuDeps = { dbPath: hubPath, recipesDir };

  const app = new Hono();

  // src/web/public/ (htmx.min.js), resolved relative to this module so the
  // server works from any cwd. Unknown paths fall through to the 404.
  app.use(serveStatic({ root: fileURLToPath(new URL('./public/', import.meta.url)) }));

  app.get('/', async (c) => {
    const db = openDb();
    try {
      const body = `<div id="week">\n${await weekSection(db, hubPath, recipesDir)}\n</div>`;
      return c.html(layout('This week', body));
    } finally {
      db.close();
    }
  });

  app.get('/shopping', async (c) => {
    const db = openDb();
    try {
      const menu = getPlannedMenu(db);
      if (menu === null) {
        // Friendly French hint instead of a silent no-op or a 500: the list
        // only exists for a confirmed week.
        return c.html(layout('Shopping',
          '  <p>Aucun menu confirmé pour l’instant — proposez une semaine '
          + 'sur <a href="/">This week</a>, puis confirmez-la.</p>'));
      }
      const { rows, markdown } = await computeShoppingList(menu.id, { ...menuDeps, db });
      return c.html(layout('Shopping', shoppingSection(rows, markdown)));
    } finally {
      db.close();
    }
  });

  app.post('/menu/propose', async (c) => {
    const db = openDb();
    try {
      try {
        // No seed passed: proposeMenu picks a random one.
        await proposeMenu({ deps: { ...menuDeps, db } });
      } catch (err) {
        // Surfacable failure (empty store, no recipes): re-render with a
        // visible message instead of a 500 + stack trace.
        return c.html(errorSection(friendlyError(err)));
      }
      return c.html(await weekSection(db, hubPath, recipesDir));
    } finally {
      db.close();
    }
  });

  app.post('/menu/reroll', async (c) => {
    const position = Number((await c.req.parseBody()).position);
    const db = openDb();
    try {
      const menu = getProposedMenu(db);
      if (menu === null) return c.html(errorSection(NO_PROPOSED));
      try {
        await rerollSlot(menu.id, position, { ...menuDeps, db });
      } catch (err) {
        return c.html(errorSection(friendlyError(err)));
      }
      return c.html(await weekSection(db, hubPath, recipesDir));
    } finally {
      db.close();
    }
  });

  app.post('/menu/lock', async (c) => {
    const position = Number((await c.req.parseBody()).position);
    const db = openDb();
    try {
      const menu = getProposedMenu(db);
      if (menu === null) return c.html(errorSection(NO_PROPOSED));
      const slot = getSlots(db, menu.id)[position];
      if (slot !== undefined) setSlotLocked(db, menu.id, position, !slot.locked);
      return c.html(await weekSection(db, hubPath, recipesDir));
    } finally {
      db.close();
    }
  });

  app.post('/menu/swap', async (c) => {
    const { position, recipe } = await c.req.parseBody();
    const db = openDb();
    try {
      const menu = getProposedMenu(db);
      if (menu === null) return c.html(errorSection(NO_PROPOSED));
      try {
        await swapSlot(menu.id, Number(position), String(recipe), { ...menuDeps, db });
      } catch (err) {
        return c.html(errorSection(friendlyError(err)));
      }
      return c.html(await weekSection(db, hubPath, recipesDir));
    } finally {
      db.close();
    }
  });

  app.post('/menu/confirm', async (c) => {
    const db = openDb();
    try {
      const menu = getProposedMenu(db);
      if (menu === null) return c.html(errorSection('Aucun menu proposé à confirmer.'));
      try {
        await confirmWeek(menu.id, { ...menuDeps, db });
      } catch (err) {
        return c.html(errorSection(friendlyError(err)));
      }
      return c.html(await weekSection(db, hubPath, recipesDir));
    } finally {
      db.close();
    }
  });

  return app;
}