// Web-layer tests: Hono `app.request` against a temp fixture project. The
// `gram` binary is shimmed via PATH (fake-gram fixture, GRAM_FIXTURE_DIR), and
// cwd moves into the temp project so openDb()'s default 'local-food.db' and
// buildRecipeCached's '.cache' land there. Env + cwd are restored in finally.
// The real gram, the repo's local-food.db, and the network are never touched,
// and no live server is started.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { delimiter } from 'node:path';
import type { Hono } from 'hono';
import { createApp } from '../src/web/app.ts';
import {
  addPantry, addStore, getPlannedMenu, getProposedMenu, getSettings, getSlots,
  listDislikes, listPantry, listStore, openDb, removeStore, setSetting,
} from '../src/db.ts';
import { loadIngredients } from '../src/ingredients.ts';
import { FIXTURE_DIR, HUB_IDS, makeFixtureProject } from './helpers.ts';

/**
 * Isolate cwd in a fixture project, seed its local-food.db with stocked stores
 * (store gating is ON by default — the app would otherwise reject everything)
 * and optional pantry items, shim PATH to fake gram, and build the app against
 * the fixture paths.
 */
async function withWeb<T>(
  fn: (ctx: { app: Hono; hubPath: string }) => Promise<T>,
  opts: { storeIds?: string[]; pantryIds?: string[] } = {},
): Promise<T> {
  const project = makeFixtureProject();
  const savedCwd = process.cwd();
  const savedPath = process.env.PATH;
  const savedFixtureDir = process.env.GRAM_FIXTURE_DIR;
  process.chdir(project.dir);
  const db = openDb(); // creates ./local-food.db in the temp cwd
  for (const slug of opts.storeIds ?? HUB_IDS) addStore(db, slug);
  for (const slug of opts.pantryIds ?? []) addPantry(db, slug);
  db.close();
  // PATH shim: MenuDeps has no bin field, so `gram` resolves via PATH.
  process.env.PATH = project.binDir + delimiter + savedPath;
  process.env.GRAM_FIXTURE_DIR = FIXTURE_DIR;
  try {
    return await fn({
      app: createApp({ dbPath: project.dbPath, recipesDir: project.recipesDir }),
      hubPath: project.dbPath,
    });
  } finally {
    process.chdir(savedCwd);
    process.env.PATH = savedPath;
    if (savedFixtureDir === undefined) delete process.env.GRAM_FIXTURE_DIR;
    else process.env.GRAM_FIXTURE_DIR = savedFixtureDir;
    project.cleanup();
  }
}

/** x-www-form-urlencoded POST body, like a browser <form> submission. */
function form(fields: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  };
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

test('GET / shows the empty state, seven-page nav, and the htmx script', () =>
  withWeb(async ({ app }) => {
    const res = await app.request('/');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Propose a week'), 'empty state offers a proposal');
    for (const label of ['This week', 'Shopping', 'Recipes', 'Pantry', 'Store', 'Dislikes', 'Settings']) {
      assert.ok(html.includes(label), `nav missing ${label}`);
    }
    assert.ok(html.includes('<script src="/htmx.min.js"></script>'));
    assert.ok(!html.includes('<table>'), 'no week table before a proposal');
  }));

test('GET /htmx.min.js serves the bundled script from src/web/public', () =>
  withWeb(async ({ app }) => {
    const res = await app.request('/htmx.min.js');
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes('htmx'));
  }));

test('POST /menu/propose stores a proposed menu with 7 slots and renders the week', () =>
  withWeb(async ({ app }) => {
    const res = await app.request('/menu/propose', form({}));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('<table>'), 'fragment swaps in the week table');
    assert.ok(html.includes('Confirm week'));
    assert.ok(!html.includes('Propose a week'), 'empty state is replaced');
    const db = openDb();
    try {
      const menu = getProposedMenu(db);
      assert.notEqual(menu, null);
      assert.equal(menu?.status, 'proposed');
      const slots = getSlots(db, menu!.id);
      assert.equal(slots.length, 7);
      assert.ok(slots.every((slot) => slot.recipe_slug !== null), 'every slot filled');
    } finally {
      db.close();
    }
    // A fresh GET / renders the same week (state survives the request).
    const home = await (await app.request('/')).text();
    assert.ok(home.includes('Confirm week'));
    assert.ok(!home.includes('Propose a week'));
  }));

test('POST /menu/reroll swaps an unlocked slot to a different recipe', () =>
  withWeb(async ({ app }) => {
    await app.request('/menu/propose', form({}));
    const db = openDb();
    const menuId = getProposedMenu(db)!.id;
    const before = getSlots(db, menuId)[0].recipe_slug;
    db.close();
    const res = await app.request('/menu/reroll', form({ position: '0' }));
    assert.equal(res.status, 200);
    const after = openDb();
    try {
      assert.notEqual(getSlots(after, menuId)[0].recipe_slug, before);
    } finally {
      after.close();
    }
  }));

test('locking hides the reroll button; rerolling a locked slot changes nothing', () =>
  withWeb(async ({ app }) => {
    const proposedHtml = await (await app.request('/menu/propose', form({}))).text();
    assert.equal(count(proposedHtml, '↻'), 7, 'one reroll button per slot');
    const lockedHtml = await (await app.request('/menu/lock', form({ position: '0' }))).text();
    assert.equal(count(lockedHtml, '↻'), 6, 'locked slot loses its reroll button');
    assert.ok(lockedHtml.includes('🔓'), 'locked slot shows the unlock affordance');
    // No state change → the re-rendered fragment is byte-identical.
    const rerolled = await (await app.request('/menu/reroll', form({ position: '0' }))).text();
    assert.equal(rerolled, lockedHtml);
    const db = openDb();
    try {
      const slot = getSlots(db, getProposedMenu(db)!.id)[0];
      assert.equal(slot.locked, true, 'slot stays locked in the db');
    } finally {
      db.close();
    }
  }));

test('POST /menu/swap forces the chosen recipe into the slot', () =>
  withWeb(async ({ app }) => {
    await app.request('/menu/propose', form({}));
    const res = await app.request('/menu/swap', form({ position: '3', recipe: 'ratatouille' }));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('~418 kcal'), 'ratatouille fixture carries calories (as-is ruling)');
    const db = openDb();
    try {
      assert.equal(getSlots(db, getProposedMenu(db)!.id)[3].recipe_slug, 'ratatouille');
    } finally {
      db.close();
    }
  }));

test('POST /menu/confirm flips the menu to planned and the week becomes read-only', () =>
  withWeb(async ({ app }) => {
    await app.request('/menu/propose', form({}));
    const res = await app.request('/menu/confirm', form({}));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Week confirmed.'));
    assert.ok(!html.includes('↻'), 'no reroll buttons once confirmed');
    const db = openDb();
    try {
      assert.equal(getProposedMenu(db), null);
      assert.equal(getPlannedMenu(db)?.status, 'planned');
    } finally {
      db.close();
    }
    // Mutating routes on a confirmed week report the missing proposal, no 500.
    const reroll = await app.request('/menu/reroll', form({ position: '0' }));
    assert.equal(reroll.status, 200);
    assert.ok((await reroll.text()).includes('Aucun menu proposé'));
  }));

test('POST /menu/propose with an empty store re-renders a French error, not a 500', () =>
  withWeb(async ({ app }) => {
    const res = await app.request('/menu/propose', form({}));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Aucune recette éligible'), 'visible French error message');
    assert.ok(html.includes('Propose a week'), 'empty state returns so the user can retry');
    assert.ok(!html.includes('GramError'), 'no stack trace or internal error text');
    const db = openDb();
    try {
      assert.equal(getProposedMenu(db), null, 'failed proposal stores nothing');
    } finally {
      db.close();
    }
  }, { storeIds: [] }));

test('GET /shopping without a planned menu gives a French hint and a link home', () =>
  withWeb(async ({ app }) => {
    const res = await app.request('/shopping');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Aucun menu confirmé'), 'French hint, not a silent no-op');
    assert.ok(html.includes('<a href="/">This week</a>'), 'links back to the week page');
    assert.ok(!html.includes('<details>'), 'nothing to collapse without a list');
  }));

test('GET /shopping renders the planned week grouped, badged, with raw markdown', () =>
  withWeb(async ({ app }) => {
    await app.request('/menu/propose', form({}));
    await app.request('/menu/confirm', form({}));
    const res = await app.request('/shopping');
    assert.equal(res.status, 200);
    const html = await res.text();
    // Category sections from shop-week.json (Épicerie sorts before Légumes).
    assert.ok(html.indexOf('<h3>Épicerie</h3>') < html.indexOf('<h3>Légumes</h3>'));
    assert.ok(html.includes('<h3>Protéines</h3>'));
    assert.ok(html.includes('Courgette — 600 g'), 'row shows name + quantity');
    // Every hub id is stocked in withWeb → all 'ok', nothing 'missing'.
    assert.ok(html.includes('✅ magasin'));
    assert.ok(!html.includes('⚠️ hors liste magasin'));
    // Collapsed <details> block carries the raw checkbox markdown, escaped.
    assert.ok(html.includes('<details>'));
    assert.ok(html.includes('- [ ] **Courgette** — 600 g ✅ magasin'));
    assert.ok(html.includes('<pre>'));
  }));

test('GET /shopping hides pantry items from rows and markdown alike', () =>
  withWeb(async ({ app }) => {
    await app.request('/menu/propose', form({}));
    await app.request('/menu/confirm', form({}));
    const db = openDb();
    try { addPantry(db, 'sel'); } finally { db.close(); }
    const html = await (await app.request('/shopping')).text();
    assert.ok(!html.includes('**Sel**'), 'pantry sel is out of the markdown');
    assert.ok(!html.includes('Sel — 4 pincée'), 'and out of the visible rows');
    assert.ok(html.includes('**Courgette**'), 'the other items remain');
  }));

test('GET /shopping flags hub-known items missing from the store', () =>
  withWeb(async ({ app }) => {
    await app.request('/menu/propose', form({}));
    await app.request('/menu/confirm', form({}));
    // Empty the store after confirming: the hub still knows every item, so
    // they all become 'missing' rather than 'unknown'.
    const db = openDb();
    try {
      for (const slug of HUB_IDS) removeStore(db, slug);
    } finally {
      db.close();
    }
    const html = await (await app.request('/shopping')).text();
    assert.ok(html.includes('⚠️ hors liste magasin'), 'missing badge appears');
    assert.ok(!html.includes('✅ magasin'), 'nothing is stocked anymore');
  }));

test('GET /recipes lists every recipe with compile status, kcal and Monday eligibility', () =>
  withWeb(async ({ app }) => {
    const res = await app.request('/recipes');
    assert.equal(res.status, 200);
    const html = await res.text();
    // One row per placeholder recipe, titles linking to the detail pages.
    assert.ok(html.includes('<a href="/recipes/carrot-stew">Carottes mijotées</a>'));
    assert.ok(html.includes('<a href="/recipes/ratatouille">Ratatouille</a>'));
    assert.ok(html.includes('<a href="/recipes/roast-chicken">Poulet rôti</a>'));
    assert.equal(count(html, '<tr>'), 4, 'header row + 3 recipe rows');
    // carrot-stew carries the only error-severity diagnostic → red ✗ cell
    // with the gram message in the tooltip; the other two compile clean.
    assert.equal(count(html, 'class="error"'), 1);
    assert.ok(html.includes('INVALID_QTY'), 'diagnostic code in the tooltip');
    assert.equal(count(html, '>✓</td>'), 2, 'the clean recipes show a plain ✓');
    // kcal ruling: nutrition.total.calories as-is, rounded, ~N kcal — and an
    // em-dash cell when gram carries no nutrition at all.
    assert.ok(html.includes('~418 kcal'), 'ratatouille shows its calories');
    // Every hub id is stocked in withWeb → all three recipes eligible.
    assert.equal(count(html, '✓ éligible'), 3);
    assert.ok(!html.includes('✗ non éligible'));
  }));

test('GET /recipes/:slug renders macros, ingredients, warnings and @token step text', () =>
  withWeb(async ({ app }) => {
    const res = await app.request('/recipes/ratatouille');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('<h1>Ratatouille</h1>'));
    assert.ok(html.includes('<a href="/recipes">← Recettes</a>'), 'back link');
    // Macro numbers from metrics.nutrition: total row + per-100 g row.
    for (const value of ['418', '13.3', '19.1', '34', '67', '2.1']) {
      assert.ok(html.includes(value), `macro value ${value} rendered`);
    }
    assert.ok(html.includes('couverture: 80 %'), 'coverage note from 0.8');
    // Ingredient table joined with the hub: name, qty, mass, origin.
    assert.ok(html.includes('<td>Tomate</td>'));
    assert.ok(html.includes('<td>240 g</td>'), 'normalizedMass rendered with unit');
    assert.ok(html.includes('<td>import</td>'), 'hub origin column');
    // Warning list carries the gram UNKNOWN_MASS warning.
    assert.ok(html.includes('UNKNOWN_MASS'));
    // Steps as plain text: usage tokens as @id{qty unit}, timer as raw text.
    assert.ok(html.includes('@tomate{2}'), 'qty-only token, unit omitted');
    assert.ok(html.includes('@huile-olive{2 c. à soupe}'), 'token with unit');
    assert.ok(html.includes('30 min'), 'timer rendered from its raw text');
    assert.ok(html.includes('Faire revenir'), 'plain strings kept verbatim');
  }));

test('GET /recipes/:slug with an unknown slug gives a French 404, no stack trace', () =>
  withWeb(async ({ app }) => {
    const res = await app.request('/recipes/no-such-recipe');
    assert.equal(res.status, 404);
    const html = await res.text();
    assert.ok(html.includes('Recette introuvable'), 'French not-found heading');
    assert.ok(html.includes('no-such-recipe'), 'the unknown slug is echoed');
    assert.ok(!html.includes('GramError'), 'no internal error text');
    assert.ok(!html.includes('.ts:'), 'no stack frames');
    assert.ok(html.includes('<a href="/recipes">'), 'nav still links home');
  }));

test('GET /recipes keeps working when a recipe carries no nutrition data', () =>
  withWeb(async ({ app }) => {
    // carrot-stew and roast-chicken fixtures have no metrics.nutrition.
    const res = await app.request('/recipes');
    assert.equal(res.status, 200, 'the list does not crash');
    const html = await res.text();
    assert.equal(count(html, '<td>—</td>'), 2, 'one em-dash kcal cell per nutrition-less recipe');
    assert.ok(html.includes('Carottes mijotées'), 'the nutrition-less rows still render');
    // Same tolerance on the detail page: nutrition and steps sections degrade
    // to French notes, ingredients still render.
    const detail = await app.request('/recipes/carrot-stew');
    assert.equal(detail.status, 200);
    const detailHtml = await detail.text();
    assert.ok(detailHtml.includes('Pas de données nutritionnelles'), 'French em-dash note');
    assert.ok(detailHtml.includes('Pas d’étapes'), 'no sections → French note, not a crash');
    assert.ok(detailHtml.includes('<td>400 g</td>'), 'shopping_list still rendered');
  }));

test('POST /pantry/add with unknown text grows the hub yaml and the pantry row', () =>
  withWeb(async ({ app, hubPath }) => {
    const res = await app.request('/pantry/add', form({ text: 'Quinoa' }));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Quinoa'), 'the new row renders, checked');
    // The hub yaml gained a minimal { name } entry…
    const hub = loadIngredients(hubPath);
    assert.ok(hub.quinoa !== undefined, 'yaml entry created');
    assert.equal(hub.quinoa.name, 'Quinoa');
    // …and the db row exists alongside it.
    const db = openDb();
    try {
      assert.ok(listPantry(db).includes('quinoa'), 'pantry row added');
    } finally {
      db.close();
    }
    // Known name text resolves to the existing slug — no second yaml entry.
    const alias = await app.request('/pantry/add', form({ text: 'Poulet' }));
    assert.equal(alias.status, 200);
    const hubAfter = loadIngredients(hubPath);
    assert.equal(Object.keys(hubAfter).length, Object.keys(hub).length, 'alias add grew nothing');
    const db2 = openDb();
    try {
      assert.ok(listPantry(db2).includes('poulet'), 'alias resolved to poulet');
    } finally {
      db2.close();
    }
    // Blank text: French note, no row, no yaml growth.
    const blank = await app.request('/pantry/add', form({ text: '   ' }));
    assert.equal(blank.status, 200);
    const blankHtml = await blank.text();
    assert.ok(blankHtml.includes('Saisissez un ingrédient.'), 'French note for blank input');
    const db3 = openDb();
    try {
      assert.deepEqual(listPantry(db3).sort(), ['poulet', 'quinoa'], 'blank add stored nothing');
    } finally {
      db3.close();
    }
    assert.equal(Object.keys(loadIngredients(hubPath)).length, Object.keys(hub).length);
  }));

test('POST /pantry/remove deletes the db row but keeps the hub yaml entry', () =>
  withWeb(async ({ app, hubPath }) => {
    const res = await app.request('/pantry/remove', form({ slug: 'carotte' }));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Carotte'), 'the ingredient still lists, now unchecked');
    const db = openDb();
    try {
      assert.ok(!listPantry(db).includes('carotte'), 'pantry row deleted');
    } finally {
      db.close();
    }
    const hub = loadIngredients(hubPath);
    assert.ok(hub.carotte !== undefined, 'yaml entry untouched by removal');
    assert.equal(hub.carotte.name, 'Carotte');
  }, { pantryIds: ['carotte'] }));

test('POST /store/bulk parses one ingredient per line and adds them all', () =>
  withWeb(async ({ app, hubPath }) => {
    const res = await app.request('/store/bulk', form({ text: 'Quinoa\nLentilles\nRiz basmati\n\n' }));
    assert.equal(res.status, 200);
    const html = await res.text();
    for (const name of ['Quinoa', 'Lentilles', 'Riz basmati']) {
      assert.ok(html.includes(name), `${name} listed`);
    }
    const db = openDb();
    try {
      const store = listStore(db);
      for (const slug of ['quinoa', 'lentilles', 'riz-basmati']) {
        assert.ok(store.includes(slug), `${slug} stocked`);
      }
    } finally {
      db.close();
    }
    const hub = loadIngredients(hubPath);
    for (const slug of ['quinoa', 'lentilles', 'riz-basmati']) {
      assert.ok(hub[slug] !== undefined, `${slug} entered the hub yaml`);
      assert.ok(hub[slug].name.length > 0, `${slug} carries a name`);
    }
    // Empty paste: French note, nothing added.
    const empty = await app.request('/store/bulk', form({ text: '  \n \n' }));
    assert.equal(empty.status, 200);
    assert.ok((await empty.text()).includes('Collez au moins un ingrédient.'));
  }));

test('POST /dislikes/add rejects an unknown recipe slug with a French note, no row', () =>
  withWeb(async ({ app }) => {
    const res = await app.request('/dislikes/add', form({ kind: 'recipe', text: 'bourguignon' }));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('ne correspond à aucune recette'), 'visible French error');
    assert.ok(html.includes('bourguignon'), 'the rejected text is echoed');
    assert.ok(!html.includes('GramError'), 'no internal error text');
    const db = openDb();
    try {
      assert.deepEqual(listDislikes(db), [], 'nothing stored for the unknown slug');
    } finally {
      db.close();
    }
  }));

test('POST /dislikes/add on a duplicate shows a friendly French note, never throws', () =>
  withWeb(async ({ app }) => {
    const first = await app.request('/dislikes/add', form({ kind: 'recipe', text: 'ratatouille' }));
    assert.equal(first.status, 200);
    const firstHtml = await first.text();
    assert.ok(firstHtml.includes('hx-post="/dislikes/remove"'), 'valid slug gained a remove row');
    const db1 = openDb();
    try {
      assert.deepEqual(listDislikes(db1), [{ kind: 'recipe', slug: 'ratatouille' }]);
    } finally {
      db1.close();
    }
    const second = await app.request('/dislikes/add', form({ kind: 'recipe', text: 'ratatouille' }));
    assert.equal(second.status, 200, 'the duplicate PK violation never surfaces as a 500');
    const html = await second.text();
    assert.ok(html.includes('déjà dans la liste'), 'friendly duplicate note');
    const db2 = openDb();
    try {
      assert.equal(listDislikes(db2).length, 1, 'still a single row');
    } finally {
      db2.close();
    }
  }));

test('GET /settings renders the form with every field at its current db value', () =>
  withWeb(async ({ app }) => {
    const res = await app.request('/settings');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('<div id="settings">'), 'fragment target for the POST swap');
    assert.ok(html.includes('<h1>Settings</h1>'));
    // One hidden '0' twin per checkbox — the unchecked-checkbox pitfall guard.
    assert.equal(count(html, 'type="hidden" name="seasonality" value="0"'), 1);
    assert.equal(count(html, 'type="hidden" name="locality" value="0"'), 1);
    assert.equal(count(html, 'type="hidden" name="store_gating" value="0"'), 1);
    assert.equal(count(html, 'name="seasonality" value="1"'), 1);
    // DEFAULT_SETTINGS: seasonality + store gating on, locality off.
    assert.ok(html.includes('<input type="checkbox" name="seasonality" value="1" checked>'));
    assert.ok(html.includes('<input type="checkbox" name="store_gating" value="1" checked>'));
    assert.ok(html.includes('<input type="checkbox" name="locality" value="1">'));
    assert.ok(html.includes('name="default_servings" min="1" step="1" value="2"'));
    assert.ok(html.includes('name="slots_per_week" min="1" step="1" value="7"'));
    assert.ok(html.includes('hx-post="/settings" hx-target="#settings"'));
    assert.ok(!html.includes('class="saved"'), 'no note before any save');
  }));

test('POST /settings persists toggles and numbers, and re-renders with a saved note', () =>
  withWeb(async ({ app }) => {
    const fields = {
      seasonality: '0', locality: '1', store_gating: '0',
      default_servings: '4', slots_per_week: '3',
    };
    const res = await app.request('/settings', form(fields));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Paramètres enregistrés.'), 'French saved note in the fragment');
    assert.ok(!html.includes('class="error"'), 'no error note on success');
    assert.ok(!html.includes('<!doctype'), 'bare fragment, no layout wrapper');
    const db = openDb();
    try {
      assert.deepEqual(getSettings(db), {
        seasonality: '0', locality: '1', store_gating: '0',
        default_servings: '4', slots_per_week: '3',
      });
    } finally {
      db.close();
    }
    // The re-rendered form reflects the persisted state: unchecks really
    // uncheck, the number inputs carry the new values.
    assert.ok(html.includes('<input type="checkbox" name="seasonality" value="1">'), 'seasonality now unchecked');
    assert.ok(html.includes('<input type="checkbox" name="locality" value="1" checked>'));
    assert.ok(html.includes('name="default_servings" min="1" step="1" value="4"'));
    assert.ok(html.includes('name="slots_per_week" min="1" step="1" value="3"'));
    // A fresh GET shows the same persisted state.
    const fresh = await (await app.request('/settings')).text();
    assert.ok(fresh.includes('name="default_servings" min="1" step="1" value="4"'));
    assert.ok(!fresh.includes('name="seasonality" value="1" checked>'));
  }));

test('unchecking a toggle persists \'0\' — the hidden twin makes the field arrive', () =>
  withWeb(async ({ app }) => {
    // The exact body a browser sends from the rendered form: an unchecked
    // checkbox submits nothing, so only the hidden '0' twin arrives
    // (seasonality); a checked one submits both, '0' then '1' — Hono keeps the
    // last value per key, so the toggle lands on '1'.
    const body = new URLSearchParams();
    body.append('seasonality', '0');
    body.append('locality', '0');
    body.append('locality', '1');
    body.append('store_gating', '0');
    body.append('store_gating', '1');
    body.append('default_servings', '2');
    body.append('slots_per_week', '7');
    const res = await app.request('/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Paramètres enregistrés.'), 'the uncheck is a successful save');
    const db = openDb();
    try {
      const settings = getSettings(db);
      assert.equal(settings.seasonality, '0', 'unchecking turns the toggle OFF, not "unchanged"');
      assert.equal(settings.locality, '1', 'the checked twin survives the hidden \'0\'');
      assert.equal(settings.store_gating, '1', 'the checked twin stays on');
    } finally {
      db.close();
    }
  }));

test('POST /settings with an invalid number shows a French error and writes nothing', () =>
  withWeb(async ({ app }) => {
    const db0 = openDb();
    try { assert.equal(getSettings(db0).default_servings, '2', 'starts from the default'); }
    finally { db0.close(); }
    // default_servings invalid AND locality valid: atomicity means even the
    // valid field must not be written.
    const res = await app.request('/settings', form({
      seasonality: '1', locality: '1', store_gating: '1',
      default_servings: '4.5', slots_per_week: '7',
    }));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('entier ≥ 1'), 'French validation note');
    assert.ok(html.includes('default_servings'), 'the offending field is named');
    assert.ok(html.includes('class="error"'));
    assert.ok(!html.includes('class="saved"'), 'no saved note alongside the error');
    const db = openDb();
    try {
      assert.deepEqual(getSettings(db), {
        seasonality: '1', locality: '0', store_gating: '1',
        default_servings: '2', slots_per_week: '7',
      }, 'nothing written — not even the valid locality change');
    } finally {
      db.close();
    }
  }));
