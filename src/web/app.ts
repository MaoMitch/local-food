// Hono app for the "This week", "Shopping", "Recipes", "Pantry", "Store",
// "Dislikes" and "Settings" pages. Every request builds its state fresh from
// `deps` (better-sqlite3 is sync, the scale is tiny): handlers open
// local-food.db, read, act, re-render, close. POST routes answer with bare
// fragment content (`#week`, `#pantry`, `#store`, `#dislikes`, `#settings`) so
// htmx swaps it in place (default innerHTML); GET routes wrap the same
// renderers in the layout.

import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { fileURLToPath } from 'node:url';
import { basename, join } from 'node:path';
import { layout } from './layout.ts';
import {
  addDislike, addPantry, addStore, getPlannedMenu, getProposedMenu,
  getSettings, getSlots, listDislikes, listPantry, listStore, nextMonday,
  openDb, removeDislike, removePantry, removeStore, setSetting, setSlotLocked,
  type Db, type DislikeKind, type MenuRow, type MenuSlotRow,
} from '../db.ts';
import { confirmWeek, listRecipeFiles, proposeMenu, rerollSlot, swapSlot } from '../menu.ts';
import { computeShoppingList, type ShoppingRow } from '../shopping.ts';
import { buildRecipeCached, checkRecipes, getRawRecipe } from '../gram.ts';
import {
  addIngredient, findIngredientByAlias, loadIngredients, saveIngredients, slugify,
} from '../ingredients.ts';
import { isEligible, normSlug, type Eligibility, type PlannerContext } from '../planner.ts';
import type { CheckDiagnostic, IngredientDb, RecipeSummary } from '../types.ts';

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

// ---------- Recipes pages ----------

/**
 * kcal ruling (binding, same as slotRow): nutrition.total.calories as-is,
 * never servings-scaled; rounded for display. Gram may omit nutrition
 * entirely → em dash, never a crash.
 */
function kcalOf(recipe: RecipeSummary): string {
  const calories = recipe.nutrition?.total?.calories;
  return calories === undefined ? '—' : `~${Math.round(calories)} kcal`;
}

/**
 * One row's `gram check` status. `diags === undefined` means the check run
 * itself failed (missing binary, unparseable JSON): the page still renders,
 * with '—' instead of a 500. Otherwise: ✓ when clean, ✗ in red when any
 * error-severity diagnostic, ⚠ for warnings/info only; the messages live in
 * the title tooltip.
 */
function compileStatus(diags: CheckDiagnostic[] | undefined): string {
  if (diags === undefined) return '—';
  if (diags.length === 0) return '✓';
  const errors = diags.filter((d) => d.severity === 'error').length;
  const tip = esc(diags.map((d) => `[${d.severity}] ${d.code}: ${d.message}`).join('\n'));
  const label = `${diags.length} diagnostic${diags.length > 1 ? 's' : ''}`;
  return errors > 0
    ? `<span class="error" title="${tip}">✗ ${label} · ${errors} erreur${errors > 1 ? 's' : ''}</span>`
    : `<span title="${tip}">⚠ ${label}</span>`;
}

/** ✓/✗ badge against the coming Monday's planner context; reasons in the title. */
function eligibilityBadge(eligibility: Eligibility, monday: string): string {
  return eligibility.ok
    ? `<span class="badge" title="Éligible le ${frDay(monday)}">✓ éligible</span>`
    : `<span class="badge" title="${esc(eligibility.reasons.join(' · '))}">✗ non éligible</span>`;
}

/**
 * The list page body: one row per recipe — linked title, file name, compile
 * status, kcal per portion, and eligibility for the coming Monday (the same
 * isEligible the planner uses, with the db toggles + opt-outs).
 */
async function recipesSection(db: Db, hubPath: string, recipesDir: string): Promise<string> {
  const recipes = await compileRecipes(hubPath, recipesDir);
  if (recipes.length === 0) {
    return `<p>Aucune recette dans « ${esc(recipesDir)} ».</p>`;
  }
  // One `gram check` over every file (same shape as cli.ts's cmdCheck). A
  // failed run degrades to per-row '—' cells instead of failing the page; on
  // success every file gets a bucket (clean files an empty one) so '✓' only
  // shows for recipes the check actually looked at.
  let byFile: Map<string, CheckDiagnostic[]> | null = null;
  try {
    const diagnostics = await checkRecipes(recipes.map((r) => r.file), { dbPath: hubPath });
    byFile = new Map(recipes.map((r) => [r.file, [] as CheckDiagnostic[]]));
    for (const d of diagnostics) byFile.get(d.file)?.push(d);
  } catch { /* keep null → '—' status cells */ }
  const monday = nextMonday();
  const ctx = plannerContext(db, recipes, loadIngredients(hubPath), Number(monday.slice(5, 7)));
  const rows = recipes.map((recipe) => `      <tr>
        <td><a href="/recipes/${esc(recipe.slug)}">${esc(recipe.title)}</a></td>
        <td><code>${esc(basename(recipe.file))}</code></td>
        <td>${compileStatus(byFile?.get(recipe.file))}</td>
        <td>${kcalOf(recipe)}</td>
        <td>${eligibilityBadge(isEligible(recipe, ctx), monday)}</td>
      </tr>`).join('\n');
  return `<h1>Recipes</h1>
  <table>
    <thead>
      <tr><th>Recette</th><th>Fichier</th><th>Compilation</th><th>kcal / portion</th><th>Éligible — ${frDay(monday)}</th></tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>`;
}

/** Narrow an unknown JSON value to a plain object (undefined otherwise). */
function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Finite numbers only — nulls, strings and NaN-ish values become undefined. */
function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const MONTHS_FR = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

/** Month list (1..12) → "toute l'année" for a full year, else "janv., fév."; '—' when unknown. */
function seasonText(months: number[] | undefined): string {
  if (months === undefined) return '—';
  const valid = [...new Set(months.filter((m) => Number.isInteger(m) && m >= 1 && m <= 12))];
  if (valid.length === 0) return '—';
  if (valid.length >= 12) return "toute l'année";
  return valid.sort((a, b) => a - b).map((m) => MONTHS_FR[m - 1]).join(', ');
}

/**
 * One gram step's `content` → plain text: strings verbatim, ingredient usage
 * tokens as `@name{qty unit}` (unit omitted when absent → `@tomate{2}`),
 * timer objects as their `raw` text. Anything else is skipped.
 */
function stepText(content: unknown): string {
  const parts = Array.isArray(content) ? content : [content];
  let out = '';
  for (const part of parts) {
    if (typeof part === 'string') out += part;
    else {
      const obj = asObject(part);
      if (obj === undefined) continue;
      if (typeof obj.id === 'string' && obj.id !== '') {
        const qty = asNumber(obj.qty);
        const unit = typeof obj.unit === 'string' ? ` ${obj.unit}` : '';
        out += `@${obj.id}{${qty ?? ''}${unit}}`;
      } else if (typeof obj.raw === 'string') {
        out += obj.raw;
      }
    }
  }
  return out;
}

/** Nutrition block: whole-recipe total + per 100 g + coverage note. Missing
 * nutrition (gram omits it for some recipes) renders em dashes, never crashes. */
function nutritionSection(result: Record<string, unknown>): string {
  const nutrition = asObject(asObject(result.metrics)?.nutrition);
  if (nutrition === undefined) {
    return '  <h2>Nutrition</h2>\n  <p>Pas de données nutritionnelles —.</p>';
  }
  const macroRow = (label: string, side: Record<string, unknown> | undefined): string => {
    const cell = (key: string): string => {
      const value = asNumber(side?.[key]);
      return value === undefined ? '—' : String(value);
    };
    return `      <tr><td>${label}</td><td>${cell('calories')}</td><td>${cell('protein')}</td>`
      + `<td>${cell('carbs')}</td><td>${cell('fat')}</td></tr>`;
  };
  const rows = [
    macroRow('Recette entière', asObject(nutrition.total)),
    macroRow('Par 100 g', asObject(nutrition.per100g)),
  ].join('\n');
  const notes: string[] = [];
  const coverage = asNumber(nutrition.coverage);
  if (coverage !== undefined) notes.push(`couverture: ${Math.round(coverage * 100)} % de la masse connue`);
  if (nutrition.isEstimate === true) notes.push('valeurs estimées');
  const note = notes.length === 0 ? '' : `\n  <p>${esc(notes.join(' — '))}.</p>`;
  return `  <h2>Nutrition</h2>
  <table>
    <thead>
      <tr><th></th><th>kcal</th><th>Protéines (g)</th><th>Glucides (g)</th><th>Lipides (g)</th></tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>${note}`;
}

/** Ingredient table from the raw shopping_list, joined with the hub for
 * category / origin / season; unknown ids degrade to '—' cells. */
function ingredientsSection(result: Record<string, unknown>, ingredients: IngredientDb): string {
  const list = (Array.isArray(result.shopping_list) ? result.shopping_list : [])
    .map(asObject)
    .filter((item): item is Record<string, unknown> => item !== undefined);
  if (list.length === 0) {
    return '  <h2>Ingrédients</h2>\n  <p>Pas d’ingrédients listés —.</p>';
  }
  const rows = list.map((item) => {
    const id = typeof item.id === 'string' ? item.id : '';
    const entry = ingredients[id] ?? ingredients[normSlug(id)];
    const qty = asNumber(item.qty);
    const unit = typeof item.unit === 'string' ? item.unit : '';
    const amount = qty === undefined ? '—' : `${qty}${unit === '' ? '' : ` ${unit}`}`;
    const mass = asNumber(item.normalizedMass);
    return `      <tr>
        <td>${esc(entry?.name ?? (typeof item.name === 'string' ? item.name : id))}</td>
        <td>${esc(amount)}</td>
        <td>${mass === undefined ? '—' : `${mass} g`}</td>
        <td>${esc(entry?.category ?? '—')}</td>
        <td>${esc(entry?.origin ?? '—')}</td>
        <td>${esc(seasonText(entry?.season?.months))}</td>
      </tr>`;
  }).join('\n');
  return `  <h2>Ingrédients</h2>
  <table>
    <thead>
      <tr><th>Ingrédient</th><th>Quantité</th><th>Masse</th><th>Catégorie</th><th>Origine</th><th>Saison</th></tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>`;
}

/** Warning list (code + message); empty section omitted when there are none. */
function warningsSection(result: Record<string, unknown>): string {
  const warnings = (Array.isArray(result.warnings) ? result.warnings : [])
    .map(asObject)
    .filter((w): w is Record<string, unknown> => w !== undefined);
  if (warnings.length === 0) return '';
  const items = warnings.map((w) => {
    const code = typeof w.code === 'string' ? w.code : '';
    const message = typeof w.message === 'string' ? w.message : '';
    return `      <li>${code === '' ? '' : `<code>${esc(code)}</code> — `}${esc(message)}</li>`;
  }).join('\n');
  return `  <h2>Alertes</h2>
  <ul>
${items}
  </ul>`;
}

/** Steps as plain text, grouped by section title. */
function stepsSection(result: Record<string, unknown>): string {
  const sections = (Array.isArray(result.sections) ? result.sections : [])
    .map(asObject)
    .filter((s): s is Record<string, unknown> => s !== undefined);
  if (sections.length === 0) {
    return '  <h2>Préparation</h2>\n  <p>Pas d’étapes —.</p>';
  }
  const blocks = sections.map((section) => {
    const rawTitle = typeof section.title === 'string' ? section.title : '';
    const steps = (Array.isArray(section.steps) ? section.steps : [])
      .map(asObject)
      .filter((s): s is Record<string, unknown> => s !== undefined)
      .map((step) => `      <li>${esc(stepText(step.content))}</li>`)
      .join('\n');
    return `  <h3>${esc(rawTitle === '' ? 'Étapes' : rawTitle)}</h3>
  <ol>
${steps}
  </ol>`;
  }).join('\n');
  return `  <h2>Préparation</h2>
${blocks}`;
}

/** The detail page body: title + nutrition + ingredients + warnings + steps,
 * all read from the cached raw gram build result. */
function recipeDetail(recipe: RecipeSummary, raw: Record<string, unknown>, ingredients: IngredientDb): string {
  // getRawRecipe already returns the `result` object itself — do not unwrap again.
  const result = raw;
  const rawTitle = typeof result.title === 'string' ? result.title : '';
  const title = rawTitle === '' ? recipe.title : rawTitle;
  const body = [
    nutritionSection(result),
    ingredientsSection(result, ingredients),
    warningsSection(result),
    stepsSection(result),
  ].join('\n');
  return `  <p><a href="/recipes">← Recettes</a></p>
  <h1>${esc(title)}</h1>
${body}`;
}

// ---------- Pantry / Store / Dislikes pages ----------

/** A surfaced validation note (French), or '' on success. Always esc()d. */
function noteLine(note: string | null): string {
  return note === null ? '' : `  <p class="error">${esc(note)}</p>\n`;
}

type IngredientList = 'pantry' | 'store';

/**
 * Free text → hub slug: alias/name match first (findIngredientByAlias), else
 * slugify; text unknown to the hub gets a minimal `{ name }` entry added and
 * the whole hub persisted back to yaml. Blank (or punctuation-only) input →
 * null, so the handler can re-render with a French note instead of writing.
 */
function resolveIngredient(hubPath: string, hub: IngredientDb, text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const known = findIngredientByAlias(hub, trimmed);
  if (known !== null) return known;
  const slug = slugify(trimmed);
  if (slug === '') return null;
  if (hub[slug] === undefined) {
    addIngredient(hub, slug, { name: trimmed });
    saveIngredients(hubPath, hub);
  }
  return slug;
}

/**
 * One checkbox row per known ingredient. The form's endpoint depends on the
 * state at render time (checked → remove, unchecked → add), and the checkbox
 * change event posts it — one form per row, hx-post toggle, no extra endpoint.
 */
function toggleRow(list: IngredientList, slug: string, name: string, checked: boolean): string {
  return `      <li>
        <form hx-post="/${list}/${checked ? 'remove' : 'add'}" hx-target="#${list}" hx-trigger="change">
          <input type="hidden" name="slug" value="${esc(slug)}">
          <label><input type="checkbox" ${checked ? 'checked' : ''}> ${esc(name)}</label>
        </form>
      </li>`;
}

/**
 * The pantry/store fragment body: a free-text add form (plus a bulk textarea
 * on /store), then one checkbox row per known ingredient — every hub entry
 * sorted by name, plus any db row whose slug the hub no longer knows (its
 * state must never disappear silently). `note` surfaces validation messages.
 */
function ingredientListSection(
  db: Db, hubPath: string, list: IngredientList, note: string | null,
): string {
  const hub = loadIngredients(hubPath);
  const selected = new Set(list === 'pantry' ? listPantry(db) : listStore(db));
  const entries: [string, string][] = Object.entries(hub)
    .map(([slug, entry]) => [slug, entry.name] as [string, string])
    .sort((a, b) => a[1].localeCompare(b[1], 'fr'));
  for (const slug of selected) {
    if (hub[slug] === undefined) entries.push([slug, slug]);
  }
  const rows = entries
    .map(([slug, name]) => toggleRow(list, slug, name, selected.has(slug)))
    .join('\n');
  const bulk = list === 'store'
    ? `  <form hx-post="/store/bulk" hx-target="#store">
    <textarea name="text" rows="4" placeholder="Un ingrédient par ligne"></textarea>
    <button type="submit">Ajouter en vrac</button>
  </form>
`
    : '';
  return `${noteLine(note)}  <h1>${list === 'pantry' ? 'Pantry' : 'Store'}</h1>
  <form hx-post="/${list}/add" hx-target="#${list}">
    <input type="text" name="text" placeholder="Ajouter un ingrédient">
    <button type="submit">Ajouter</button>
  </form>
${bulk}  <ul>
${rows}
  </ul>`;
}

/**
 * Shared POST /pantry/add & /store/add body: a checkbox row posts `slug`, the
 * free-text form posts `text` (alias-resolved, hub entry created when the
 * text is unknown). Returns the French note to surface in the re-render, or
 * null on success.
 */
function addListRow(
  db: Db, hubPath: string, list: IngredientList, body: Record<string, unknown>,
): string | null {
  const add = list === 'pantry' ? addPantry : addStore;
  const rawSlug = typeof body.slug === 'string' ? body.slug.trim() : '';
  if (rawSlug !== '') {
    add(db, rawSlug);
    return null;
  }
  const text = typeof body.text === 'string' ? body.text : '';
  const hub = loadIngredients(hubPath);
  const slug = resolveIngredient(hubPath, hub, text);
  if (slug === null) return 'Saisissez un ingrédient.';
  add(db, slug);
  return null;
}

/**
 * The dislikes fragment: two sections (recipes / ingredients), each with a
 * free-text add form and a remove button per row. Recipe slugs are validated
 * against recipes/ in POST /dislikes/add, never here.
 */
function dislikesSection(db: Db, recipesDir: string, note: string | null): string {
  const dislikes = listDislikes(db);
  const section = (kind: DislikeKind, title: string): string => {
    const rows = dislikes
      .filter((d) => d.kind === kind)
      .map((d) => `      <li>
        <form hx-post="/dislikes/remove" hx-target="#dislikes">
          <input type="hidden" name="kind" value="${kind}">
          <input type="hidden" name="slug" value="${esc(d.slug)}">
          <button type="submit" title="Retirer">✕</button> ${esc(d.slug)}
        </form>
      </li>`)
      .join('\n');
    const list = rows === '' ? '    <p>Rien pour l’instant.</p>' : `  <ul>\n${rows}\n  </ul>`;
    return `  <h2>${title}</h2>
${list}
  <form hx-post="/dislikes/add" hx-target="#dislikes">
    <input type="hidden" name="kind" value="${kind}">
    <input type="text" name="text" placeholder="Ajouter…">
    <button type="submit">Ajouter</button>
  </form>`;
  };
  return `${noteLine(note)}  <h1>Dislikes</h1>
${section('recipe', 'Recettes refusées')}
${section('ingredient', 'Ingrédients refusés')}`;
}

// ---------- Settings page ----------

/** The three db-backed toggles, in form order; each stores '1' or '0'. */
const SETTING_TOGGLES: ReadonlyArray<readonly [key: string, label: string]> = [
  ['seasonality', 'Privilégier les fruits et légumes de saison'],
  ['locality', 'Privilégier les ingrédients d’origine locale'],
  ['store_gating', 'Ne proposer que les recettes dont les ingrédients sont en magasin'],
];

/** The two numeric settings, in form order; each must arrive as an integer ≥ 1. */
const SETTING_NUMBERS: ReadonlyArray<readonly [key: string, label: string]> = [
  ['default_servings', 'Portions par défaut'],
  ['slots_per_week', 'Jours de menu par semaine (1 à 7)'],
];

/** A surfaced note: 'error' (validation, nothing written) or 'saved' (all ok). */
interface SettingsNote {
  kind: 'error' | 'saved';
  message: string;
}

/**
 * Validate the submitted settings form against the five known fields. Toggle
 * keys must arrive as exactly '1'/'0' (the rendered form always pairs each
 * checkbox with a hidden '0' twin, so every field is present and unchecking
 * really turns a setting off); numeric keys must be integers ≥ 1. Atomic: any
 * invalid field → a French error note and NO writes at all.
 */
function settingsNote(body: Record<string, unknown>): { note: SettingsNote | null; changes: Map<string, string> } {
  const errors: string[] = [];
  const changes = new Map<string, string>();
  for (const [key] of SETTING_TOGGLES) {
    const raw = body[key];
    if (typeof raw !== 'string' || (raw !== '0' && raw !== '1')) {
      errors.push(`« ${key} » attendu comme case cochée (0/1).`);
    } else {
      changes.set(key, raw);
    }
  }
  for (const [key] of SETTING_NUMBERS) {
    const raw = body[key];
    if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim()) || Number(raw) < 1) {
      errors.push(`« ${key} » attend un nombre entier ≥ 1.`);
    } else {
      changes.set(key, raw.trim());
    }
  }
  if (errors.length > 0) return { note: { kind: 'error', message: errors.join(' ') }, changes };
  return { note: null, changes };
}

/** Persist the validated changes (the five known keys only, '1'/'0' strings kept). */
function applySettings(db: Db, changes: Map<string, string>): void {
  for (const [key, value] of changes) setSetting(db, key, value);
}

/**
 * The `#settings` fragment: the note line (French error, or the green 'saved'
 * confirmation), then one form posting back to /settings. Every checkbox is
 * preceded by a hidden '0' twin of the same name — HTML forms skip unchecked
 * checkboxes, and without the twin an uncheck could never turn a setting off.
 * Values render from the db, so both the GET and the POST re-render show the
 * state that is actually stored.
 */
function settingsSection(db: Db, note: SettingsNote | null): string {
  const settings = getSettings(db);
  const noteLineHtml = note === null
    ? ''
    : `  <p class="${note.kind === 'saved' ? 'saved' : 'error'}">${esc(note.message)}</p>\n`;
  const toggleRows = SETTING_TOGGLES.map(([key, label]) =>
    `      <label><input type="hidden" name="${key}" value="0">`
    + `<input type="checkbox" name="${key}" value="1"${settings[key] === '1' ? ' checked' : ''}> `
    + `${esc(label)} <code>${esc(key)}</code></label>`).join('\n');
  const numberRows = SETTING_NUMBERS.map(([key, label]) =>
    `      <label>${esc(label)} <code>${esc(key)}</code><br>`
    + `<input type="number" name="${key}" min="1" step="1" value="${esc(settings[key] ?? '')}"></label>`).join('\n');
  return `${noteLineHtml}  <h1>Settings</h1>
  <form hx-post="/settings" hx-target="#settings">
${toggleRows}
${numberRows}
    <p><button type="submit">Enregistrer</button></p>
  </form>`;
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

  app.get('/recipes', async (c) => {
    const db = openDb();
    try {
      const body = await recipesSection(db, hubPath, recipesDir);
      return c.html(layout('Recipes', body));
    } finally {
      db.close();
    }
  });

  app.get('/recipes/:slug', async (c) => {
    const slug = c.req.param('slug');
    const db = openDb();
    try {
      const recipes = await compileRecipes(hubPath, recipesDir);
      const recipe = recipes.find((r) => r.slug === slug);
      if (recipe === undefined) {
        // Friendly French 404 — no stack trace, no raw gram error text.
        return c.html(layout('Recette introuvable',
          '  <h1>Recette introuvable</h1>\n'
          + `  <p>Aucune recette ne correspond à « ${esc(slug)} ». Vérifiez que le\n`
          + `  fichier .gram correspondant existe dans « ${esc(recipesDir)} » et compile sans erreur.</p>`), 404);
      }
      const raw = await getRawRecipe(recipe.file, { dbPath: hubPath });
      const body = recipeDetail(recipe, raw, loadIngredients(hubPath));
      return c.html(layout(recipe.title, body));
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

  app.get('/pantry', async (c) => {
    const db = openDb();
    try {
      const body = `<div id="pantry">\n${ingredientListSection(db, hubPath, 'pantry', null)}\n</div>`;
      return c.html(layout('Pantry', body));
    } finally {
      db.close();
    }
  });

  app.post('/pantry/add', async (c) => {
    const body = await c.req.parseBody();
    const db = openDb();
    try {
      const note = addListRow(db, hubPath, 'pantry', body);
      return c.html(ingredientListSection(db, hubPath, 'pantry', note));
    } finally {
      db.close();
    }
  });

  app.post('/pantry/remove', async (c) => {
    const { slug } = await c.req.parseBody();
    const db = openDb();
    try {
      if (typeof slug === 'string') removePantry(db, slug);
      return c.html(ingredientListSection(db, hubPath, 'pantry', null));
    } finally {
      db.close();
    }
  });

  app.get('/store', async (c) => {
    const db = openDb();
    try {
      const body = `<div id="store">\n${ingredientListSection(db, hubPath, 'store', null)}\n</div>`;
      return c.html(layout('Store', body));
    } finally {
      db.close();
    }
  });

  app.post('/store/add', async (c) => {
    const body = await c.req.parseBody();
    const db = openDb();
    try {
      const note = addListRow(db, hubPath, 'store', body);
      return c.html(ingredientListSection(db, hubPath, 'store', note));
    } finally {
      db.close();
    }
  });

  app.post('/store/remove', async (c) => {
    const { slug } = await c.req.parseBody();
    const db = openDb();
    try {
      if (typeof slug === 'string') removeStore(db, slug);
      return c.html(ingredientListSection(db, hubPath, 'store', null));
    } finally {
      db.close();
    }
  });

  app.post('/store/bulk', async (c) => {
    const { text } = await c.req.parseBody();
    const raw = typeof text === 'string' ? text : '';
    const lines = raw.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    const db = openDb();
    try {
      if (lines.length === 0) {
        return c.html(ingredientListSection(db, hubPath, 'store', 'Collez au moins un ingrédient.'));
      }
      // One hub load for the whole paste; resolveIngredient persists the yaml
      // per unknown line, so every slug lands in the hub and the store table.
      const hub = loadIngredients(hubPath);
      for (const line of lines) {
        const slug = resolveIngredient(hubPath, hub, line);
        if (slug !== null) addStore(db, slug);
      }
      return c.html(ingredientListSection(db, hubPath, 'store', null));
    } finally {
      db.close();
    }
  });

  app.get('/dislikes', async (c) => {
    const db = openDb();
    try {
      const body = `<div id="dislikes">\n${dislikesSection(db, recipesDir, null)}\n</div>`;
      return c.html(layout('Dislikes', body));
    } finally {
      db.close();
    }
  });

  app.post('/dislikes/add', async (c) => {
    const { kind, text } = await c.req.parseBody();
    const listKind: DislikeKind = kind === 'recipe' ? 'recipe' : 'ingredient';
    const raw = typeof text === 'string' ? text.trim() : '';
    const db = openDb();
    try {
      if (raw === '') {
        return c.html(dislikesSection(db, recipesDir, 'Saisissez une recette ou un ingrédient.'));
      }
      let slug: string;
      if (listKind === 'recipe') {
        // Recipe slugs must name a file in recipes/ — compare normalized on
        // both sides ('-' vs '_'), so no gram build is needed to validate.
        slug = slugify(raw);
        const stems = listRecipeFiles(recipesDir).map((file) => normSlug(basename(file, '.gram')));
        if (slug === '' || !stems.includes(normSlug(slug))) {
          return c.html(dislikesSection(db, recipesDir,
            `« ${raw} » ne correspond à aucune recette dans « ${recipesDir} ».`));
        }
      } else {
        // Ingredient dislikes resolve like pantry free text, but never grow
        // the hub — an opt-out is a slug, not an ingredient definition.
        slug = findIngredientByAlias(loadIngredients(hubPath), raw) ?? slugify(raw);
        if (slug === '') {
          return c.html(dislikesSection(db, recipesDir, 'Saisissez une recette ou un ingrédient.'));
        }
      }
      // addDislike is a plain INSERT (throws on the (kind, slug) PK) — check
      // first so a duplicate is a friendly note, never a 500.
      const duplicate = listDislikes(db)
        .some((d) => d.kind === listKind && normSlug(d.slug) === normSlug(slug));
      if (duplicate) {
        return c.html(dislikesSection(db, recipesDir, `« ${slug} » est déjà dans la liste.`));
      }
      addDislike(db, listKind, slug);
      return c.html(dislikesSection(db, recipesDir, null));
    } finally {
      db.close();
    }
  });

  app.post('/dislikes/remove', async (c) => {
    const { kind, slug } = await c.req.parseBody();
    const db = openDb();
    try {
      if (kind === 'recipe' || kind === 'ingredient') removeDislike(db, kind, String(slug));
      return c.html(dislikesSection(db, recipesDir, null));
    } finally {
      db.close();
    }
  });

  app.get('/settings', async (c) => {
    const db = openDb();
    try {
      const body = `<div id="settings">\n${settingsSection(db, null)}\n</div>`;
      return c.html(layout('Settings', body));
    } finally {
      db.close();
    }
  });

  app.post('/settings', async (c) => {
    const body = await c.req.parseBody();
    const db = openDb();
    try {
      // Atomic: an invalid field surfaces a French note and writes nothing —
      // not even the fields that passed validation.
      const { note, changes } = settingsNote(body);
      if (note !== null) return c.html(settingsSection(db, note));
      applySettings(db, changes);
      return c.html(settingsSection(db, { kind: 'saved', message: 'Paramètres enregistrés.' }));
    } finally {
      db.close();
    }
  });

  return app;
}
