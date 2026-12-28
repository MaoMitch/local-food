// Menu orchestration: glue between the SQLite state layer, the gram CLI (via
// buildRecipeCached), and the planner. Shared by the CLI and the web app.
// Every entry point resolves its dependencies from MenuDeps so tests can
// inject a temp db, recipe dir, and ingredient hub.
//
// Controller notes: setSlot/setSlotLocked/confirmMenu are silent no-op UPDATEs
// on missing rows, so menuId/position are pre-checked here and throw instead.

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Db, MenuRow, MenuSlotRow } from './db.ts';
import {
  confirmMenu,
  createMenu,
  getSettings,
  getMenu,
  getSlots,
  listDislikes,
  listPantry,
  listStore,
  nextMonday,
  openDb,
  setMenuSeed,
  setSlot,
} from './db.ts';
import type { GramOptions } from './gram.ts';
import { buildRecipeCached } from './gram.ts';
import { loadIngredients } from './ingredients.ts';
import type { IngredientDb, RecipeSummary } from './types.ts';
import type { PlannerContext } from './planner.ts';
import {
  isEligible,
  mulberry32,
  normSlug,
  proposeWeek,
  rankCandidates,
  resolveMainIngredient,
} from './planner.ts';

export interface MenuDeps {
  /** Ingredient hub yaml, passed to gram as --db (default 'data/ingredients.yaml'). */
  dbPath?: string;
  /** Recipe directory (default 'recipes'). */
  recipesDir?: string;
  /** App database; opened as 'local-food.db' (and closed) when absent. */
  db?: Db;
}

const DEFAULT_HUB = 'data/ingredients.yaml';
const DEFAULT_RECIPES_DIR = 'recipes';

/** Sorted `recipes/*.gram`, skipping '_template.gram', dotfiles, other extensions. */
export function listRecipeFiles(recipesDir: string): string[] {
  return readdirSync(recipesDir)
    .filter((name) => name.endsWith('.gram') && !name.startsWith('.') && name !== '_template.gram')
    .sort();
}

interface Resolved {
  db: Db;
  dbPath: string;
  recipesDir: string;
  dispose(): void;
}

function resolveDeps(deps: MenuDeps = {}): Resolved {
  const dbPath = deps.dbPath ?? DEFAULT_HUB;
  const recipesDir = deps.recipesDir ?? DEFAULT_RECIPES_DIR;
  if (deps.db !== undefined) return { db: deps.db, dbPath, recipesDir, dispose() {} };
  const db = openDb();
  return { db, dbPath, recipesDir, dispose: () => db.close() };
}

/** Compile every candidate recipe file (cached); one gram build per file. */
function loadCandidates(recipesDir: string, gramOpts: GramOptions): Promise<RecipeSummary[]> {
  const files = listRecipeFiles(recipesDir);
  return Promise.all(files.map((name) => buildRecipeCached(join(recipesDir, name), gramOpts)));
}

/** Planner context from the db: dislikes, pantry/store membership, toggles. */
function plannerContext(
  recipes: RecipeSummary[],
  ingredients: IngredientDb,
  db: Db,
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

/** Month (1..12) of an ISO 'YYYY-MM-DD' date. */
function monthOf(startDate: string): number {
  return Number(startDate.slice(5, 7));
}

/** Fetch the menu, or throw; also validates `position` against the slot rows. */
function requireSlot(db: Db, menuId: number, position: number) {
  const menu = getMenu(db, menuId);
  if (menu === null) throw new Error(`no menu with id ${menuId}`);
  const slot = getSlots(db, menuId)[position];
  if (slot === undefined) {
    throw new Error(`position ${position} out of range (0-6)`);
  }
  return { menu, slot };
}

/**
 * Propose a fresh weekly menu: compile all candidates, filter through the
 * planner, fill `slots_per_week` positions. Explicit args override the db
 * settings (default_servings; slots_per_week always comes from settings).
 * Throws when no recipe survives the filters, naming the first candidate's
 * rejection reasons.
 */
export async function proposeMenu(opts: {
  startDate?: string;
  servings?: number;
  seed?: number;
  deps?: MenuDeps;
} = {}): Promise<MenuRow> {
  const { db, dbPath, recipesDir, dispose } = resolveDeps(opts.deps);
  try {
    const startDate = opts.startDate ?? nextMonday();
    const settings = getSettings(db);
    const servings = opts.servings ?? Number(settings.default_servings ?? '2');
    const slots = Number(settings.slots_per_week ?? '7') || 7;
    const seed = opts.seed ?? (Date.now() % 2 ** 31);

    const gramOpts: GramOptions = { dbPath };
    const recipes = await loadCandidates(recipesDir, gramOpts);
    const ingredients = loadIngredients(dbPath);
    const ctx = plannerContext(recipes, ingredients, db, monthOf(startDate));

    const proposal = proposeWeek(recipes, ctx, { seed, slots });
    if (proposal.length === 0) {
      const first = recipes[0];
      const reasons = first === undefined ? [] : isEligible(first, ctx).reasons;
      throw new Error(`no eligible recipes: ${reasons.join(', ')}`);
    }

    const menuId = createMenu(db, { startDate, servings, seed });
    proposal.forEach((slug, position) => setSlot(db, menuId, position, slug));
    return getMenu(db, menuId)!;
  } finally {
    dispose();
  }
}

/**
 * Reroll one unlocked slot: persist seed+1, rank the eligible candidates with
 * mulberry32(newSeed) (variety penalty from the OTHER slots' mains), and take
 * the best recipe whose slug differs from the current one. Returns null when
 * the slot is locked (or nothing is eligible); the seed only bumps on a change.
 */
export async function rerollSlot(
  menuId: number,
  position: number,
  deps?: MenuDeps,
): Promise<string | null> {
  const { db, dbPath, recipesDir, dispose } = resolveDeps(deps);
  try {
    const { menu, slot } = requireSlot(db, menuId, position);
    if (slot.locked) return null;

    const gramOpts: GramOptions = { dbPath };
    const recipes = await loadCandidates(recipesDir, gramOpts);
    const ingredients = loadIngredients(dbPath);
    const ctx = plannerContext(recipes, ingredients, db, monthOf(menu.start_date));

    const eligible = recipes.filter((recipe) => isEligible(recipe, ctx).ok);
    // Variety pressure from the slots we are NOT touching.
    const mainsInWeek = new Map<string, number>();
    for (const other of getSlots(db, menuId)) {
      if (other.position === position || other.recipe_slug === null) continue;
      const recipe = recipes.find((r) => r.slug === other.recipe_slug);
      if (recipe === undefined) continue;
      const mainId = resolveMainIngredient(recipe, ingredients);
      if (mainId !== null) {
        const main = normSlug(mainId);
        mainsInWeek.set(main, (mainsInWeek.get(main) ?? 0) + 1);
      }
    }

    const ranked = rankCandidates(eligible, ctx, { rng: mulberry32(menu.seed + 1), mainsInWeek });
    const order = [...ranked].sort((a, b) => b.score - a.score);
    const pick = order.find((c) => c.recipe.slug !== slot.recipe_slug) ?? order[0];
    if (pick === undefined || pick.recipe.slug === slot.recipe_slug) return null;

    setSlot(db, menuId, position, pick.recipe.slug);
    setMenuSeed(db, menuId, menu.seed + 1);
    return pick.recipe.slug;
  } finally {
    dispose();
  }
}

/**
 * Force a recipe into a slot, locked or not (an explicit user action).
 * Throws on an unknown menu or out-of-range position.
 */
export async function swapSlot(
  menuId: number,
  position: number,
  recipeSlug: string,
  deps?: MenuDeps,
): Promise<void> {
  const { db, dispose } = resolveDeps(deps);
  try {
    requireSlot(db, menuId, position); // existence + range check only
    setSlot(db, menuId, position, recipeSlug);
  } finally {
    dispose();
  }
}

/** Confirm the current proposal: status flips to 'planned'. Returns the row. */
export async function confirmWeek(menuId: number, deps?: MenuDeps): Promise<MenuRow> {
  const { db, dispose } = resolveDeps(deps);
  try {
    if (getMenu(db, menuId) === null) throw new Error(`no menu with id ${menuId}`);
    confirmMenu(db, menuId);
    return getMenu(db, menuId)!;
  } finally {
    dispose();
  }
}

/** Per-slug data renderMenuMarkdown needs: nothing db/gram-backed inside. */
export interface MenuRecipeInfo {
  title: string;
  /**
   * kcal ruling (binding): `nutrition.total.calories` displayed AS-IS. The
   * build runs without --scale, so the total is one portion — do NOT multiply
   * or divide by menu.servings here or at the call site.
   */
  kcal?: number;
}

const DAY_FMT = new Intl.DateTimeFormat('fr-FR', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});

/** '2026-01-05' → 'Lundi 5 janvier' (French, capitalized, no year). */
function frDay(iso: string): string {
  const formatted = DAY_FMT.format(new Date(`${iso}T00:00:00Z`));
  return formatted.charAt(0).toUpperCase() + formatted.slice(1);
}

/**
 * Pure Markdown rendering of a menu (no db/gram access): a '# Menu' header,
 * then per slot `## <Weekday> <date> — <title>` followed by a `(~N kcal)`
 * line when the slug's kcal is known. Empty slots render '— (pas de recette)'.
 * Slot dates are start_date + position days; ends with '\n'.
 */
export function renderMenuMarkdown(
  menu: Pick<MenuRow, 'start_date' | 'servings'>,
  slots: Pick<MenuSlotRow, 'position' | 'recipe_slug'>[],
  recipes: Record<string, MenuRecipeInfo>,
): string {
  const startMs = Date.parse(`${menu.start_date}T00:00:00Z`);
  const lines = [`# Menu — semaine du ${frDay(menu.start_date)} (${menu.servings} parts)`];
  const ordered = [...slots].sort((a, b) => a.position - b.position);
  for (const slot of ordered) {
    const day = frDay(
      new Date(startMs + slot.position * 86_400_000).toISOString().slice(0, 10),
    );
    const slug = slot.recipe_slug;
    const info = slug !== null ? recipes[slug] : undefined;
    lines.push('', `## ${day} — ${info?.title ?? '(pas de recette)'}`);
    // kcal as-is per portion (see MenuRecipeInfo.kcal): no servings scaling.
    if (info?.kcal !== undefined) lines.push(`(~${Math.round(info.kcal)} kcal)`);
  }
  return `${lines.join('\n')}\n`;
}
