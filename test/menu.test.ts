// Menu orchestration tests. The `gram` binary is shimmed via PATH with the
// fake-gram fixture (prints build-<basename>.json per file) — the real gram
// and the network are never touched. Everything lives in temp dirs/dbs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from '../src/db.ts';
import {
  addStore, createMenu, getMenu, getSlots, openDb, setSetting, setSlot, setSlotLocked,
} from '../src/db.ts';
import { confirmWeek, listRecipeFiles, proposeMenu, rerollSlot, swapSlot } from '../src/menu.ts';

const FIXTURE_DIR = join(fileURLToPath(import.meta.url), '..', 'fixtures');

// Hub ids aligned with the build fixtures (build-roast-chicken / carrot-stew /
// ratatouille / pasta). Only `poulet` carries season data (year-round); the
// rest pass seasonality by lacking season info.
const HUB_IDS = ['poulet', 'carotte', 'pomme_de_terre', 'sel', 'courgette', 'tomate', 'huile_olive', 'oeuf'];
const RECIPE_SLUGS = ['roast-chicken', 'carrot-stew', 'ratatouille'];
const INGREDIENTS_YAML = `ingredients:
  poulet:
    name: Poulet
    origin: local
    role: main
    season: { months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] }
  carotte:
    name: Carotte
    origin: local
    role: main
  pomme_de_terre:
    name: Pomme de terre
    origin: local
    role: main
  sel:
    name: Sel
    origin: local
  courgette:
    name: Courgette
    origin: fr
    role: main
  tomate:
    name: Tomate
    origin: import
    role: main
  huile_olive:
    name: Huile d'olive
    origin: import
  oeuf:
    name: Oeuf
    origin: local
    role: main
`;

// Contents must differ in size per recipe: the build cache keys on
// (path, mtimeMs, size), and files written in the loop below can share an
// mtimeMs — equal sizes would then collide on one cache entry (this exact
// bug made a warm-cache rerun see another recipe's summary).
const DEFAULT_RECIPES: Record<string, string> = {
  'roast-chicken.gram': '# placeholder roast-chicken, deliberately the longest file here',
  'carrot-stew.gram': '# placeholder carrot-stew, medium length on purpose',
  'ratatouille.gram': '# placeholder ratatouille',
};

/**
 * Temp dir with recipes + ingredient hub + stocked store; `gram` resolves via
 * a PATH shim to the fake-gram fixture. `storeIds: []` simulates an empty
 * store (store gating then rejects everything).
 */
async function withTemp<T>(
  opts: { recipes?: Record<string, string>; storeIds?: string[] },
  fn: (ctx: { recipesDir: string; dbPath: string; db: Db }) => T | Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'local-food-menu-'));
  const recipesDir = join(dir, 'recipes');
  mkdirSync(recipesDir);
  for (const [name, content] of Object.entries(opts.recipes ?? DEFAULT_RECIPES)) {
    writeFileSync(join(recipesDir, name), content);
  }
  const dbPath = join(dir, 'ingredients.yaml');
  writeFileSync(dbPath, INGREDIENTS_YAML);

  const db = openDb(join(dir, 'test.db'));
  for (const slug of opts.storeIds ?? HUB_IDS) addStore(db, slug);

  // PATH shim: MenuDeps has no bin field, so `gram` resolves via PATH.
  const binDir = join(dir, 'bin');
  mkdirSync(binDir);
  const gram = join(binDir, 'gram');
  copyFileSync(join(FIXTURE_DIR, 'fake-gram'), gram);
  chmodSync(gram, 0o755);
  const savedPath = process.env.PATH;
  const savedFixtureDir = process.env.GRAM_FIXTURE_DIR;
  process.env.PATH = binDir + delimiter + savedPath;
  process.env.GRAM_FIXTURE_DIR = FIXTURE_DIR;

  try {
    return await fn({ recipesDir, dbPath, db });
  } finally {
    process.env.PATH = savedPath;
    if (savedFixtureDir === undefined) delete process.env.GRAM_FIXTURE_DIR;
    else process.env.GRAM_FIXTURE_DIR = savedFixtureDir;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Menu with every slot set to `recipeSlug` (positions 0..6); returns its id. */
function menuWith(db: Db, recipeSlug: string): number {
  const id = createMenu(db, { startDate: '2026-12-28', servings: 2, seed: 1 });
  for (let position = 0; position < 7; position++) setSlot(db, id, position, recipeSlug);
  return id;
}

test('listRecipeFiles: sorted *.gram, skipping templates and dotfiles', async () => {
  await withTemp(
    {
      recipes: {
        'b-late.gram': 'x', 'a-early.gram': 'x', 'c-middle.gram': 'x',
        '_template.gram': 'x', '.hidden.gram': 'x', 'notes.txt': 'x',
      },
    },
    ({ recipesDir }) => {
      assert.deepEqual(listRecipeFiles(recipesDir), ['a-early.gram', 'b-late.gram', 'c-middle.gram']);
    },
  );
});

test('proposeMenu creates a 7-slot menu from eligible recipes', async () => {
  await withTemp({}, async ({ recipesDir, dbPath, db }) => {
    const menu = await proposeMenu({ deps: { db, dbPath, recipesDir } });
    assert.equal(menu.status, 'proposed');
    assert.equal(menu.servings, 2); // db default_servings
    assert.ok(menu.start_date >= '2026-12-28'); // defaults to nextMonday()
    const slots = getSlots(db, menu.id);
    assert.equal(slots.length, 7);
    assert.ok(slots.every((s) => s.recipe_slug !== null));
    for (const s of slots) {
      assert.ok(RECIPE_SLUGS.includes(s.recipe_slug!), `unexpected slug ${s.recipe_slug}`);
    }
  });
});

test('proposeMenu honors explicit args over db settings', async () => {
  await withTemp({}, async ({ recipesDir, dbPath, db }) => {
    setSetting(db, 'default_servings', '6');
    const menu = await proposeMenu({
      servings: 4, seed: 42, startDate: '2027-01-04', deps: { db, dbPath, recipesDir },
    });
    assert.equal(menu.servings, 4); // arg beats the db setting
    assert.equal(menu.seed, 42);
    assert.equal(menu.start_date, '2027-01-04');
  });
});

test('proposeMenu fills only slots_per_week positions from settings', async () => {
  await withTemp({}, async ({ recipesDir, dbPath, db }) => {
    setSetting(db, 'slots_per_week', '3');
    const menu = await proposeMenu({ seed: 5, deps: { db, dbPath, recipesDir } });
    const slots = getSlots(db, menu.id);
    assert.equal(slots.length, 7); // createMenu always inserts 7 rows
    assert.ok(slots.slice(0, 3).every((s) => s.recipe_slug !== null));
    assert.ok(slots.slice(3).every((s) => s.recipe_slug === null));
  });
});

test('proposeMenu throws "no eligible recipes" when everything is filtered', async () => {
  await withTemp(
    {
      recipes: { 'pasta.gram': '# placeholder pasta' },
      storeIds: [], // empty store + gating on -> the lone recipe is rejected
    },
    async ({ recipesDir, dbPath, db }) => {
      await assert.rejects(
        proposeMenu({ deps: { db, dbPath, recipesDir } }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          // Names the first candidate's rejection reasons.
          assert.match(err.message, /^no eligible recipes: store-gating: pasta_secca, pomodoro, basilico/);
          return true;
        },
      );
    },
  );
});

test('rerollSlot: unlocked slot gets a different recipe and the seed bumps', async () => {
  await withTemp({}, async ({ recipesDir, dbPath, db }) => {
    const menu = await proposeMenu({ seed: 1, deps: { db, dbPath, recipesDir } });
    const before = getSlots(db, menu.id);
    const position = 3;
    const newSlug = await rerollSlot(menu.id, position, { db, dbPath, recipesDir });
    assert.notEqual(newSlug, null);
    assert.notEqual(newSlug, before[position].recipe_slug);
    assert.ok(RECIPE_SLUGS.includes(newSlug!));
    assert.equal(getMenu(db, menu.id)!.seed, menu.seed + 1); // persisted bump
    assert.equal(getSlots(db, menu.id)[position].recipe_slug, newSlug);
    // Other slots untouched.
    for (let p = 0; p < 7; p++) {
      if (p !== position) {
        assert.equal(getSlots(db, menu.id)[p].recipe_slug, before[p].recipe_slug);
      }
    }
  });
});

test('rerollSlot returns null on a locked slot and leaves everything as-is', async () => {
  await withTemp({}, async ({ recipesDir, dbPath, db }) => {
    const menu = await proposeMenu({ seed: 1, deps: { db, dbPath, recipesDir } });
    setSlotLocked(db, menu.id, 2, true);
    const before = getSlots(db, menu.id);
    assert.equal(await rerollSlot(menu.id, 2, { db, dbPath, recipesDir }), null);
    assert.equal(getMenu(db, menu.id)!.seed, menu.seed); // no bump
    assert.equal(getSlots(db, menu.id)[2].recipe_slug, before[2].recipe_slug);
  });
});

test('rerollSlot throws on unknown menu or bad position', async () => {
  await withTemp({}, async ({ recipesDir, dbPath, db }) => {
    const menuId = menuWith(db, 'carrot-stew');
    await assert.rejects(
      rerollSlot(99999, 0, { db, dbPath, recipesDir }),
      /no menu with id 99999/,
    );
    await assert.rejects(
      rerollSlot(menuId, 7, { db, dbPath, recipesDir }),
      /position 7 out of range/,
    );
    await assert.rejects(
      rerollSlot(menuId, -1, { db, dbPath, recipesDir }),
      /position -1 out of range/,
    );
  });
});

test('swapSlot sets the recipe even when the slot is locked', async () => {
  await withTemp({}, async ({ dbPath, db }) => {
    const menuId = menuWith(db, 'carrot-stew');
    setSlotLocked(db, menuId, 1, true);
    await swapSlot(menuId, 1, 'ratatouille', { db, dbPath });
    assert.equal(getSlots(db, menuId)[1].recipe_slug, 'ratatouille');
    assert.equal(getSlots(db, menuId)[1].locked, true); // lock itself untouched
  });
});

test('swapSlot throws on unknown menu or bad position', async () => {
  await withTemp({}, async ({ dbPath, db }) => {
    const menuId = menuWith(db, 'carrot-stew');
    await assert.rejects(
      swapSlot(99999, 0, 'ratatouille', { db, dbPath }),
      /no menu with id 99999/,
    );
    await assert.rejects(
      swapSlot(menuId, 7, 'ratatouille', { db, dbPath }),
      /position 7 out of range/,
    );
  });
});

test('confirmWeek flips status to planned', async () => {
  await withTemp({}, async ({ dbPath, db }) => {
    const menuId = menuWith(db, 'carrot-stew');
    assert.equal(getMenu(db, menuId)!.status, 'proposed');
    const confirmed = await confirmWeek(menuId, { db, dbPath });
    assert.equal(confirmed.status, 'planned');
    assert.equal(getMenu(db, menuId)!.status, 'planned'); // persisted
  });
});

test('confirmWeek throws on unknown menu', async () => {
  await withTemp({}, async ({ dbPath, db }) => {
    await assert.rejects(
      confirmWeek(99999, { db, dbPath }),
      /no menu with id 99999/,
    );
  });
});

test('proposals and rerolls are deterministic for a given seed', async () => {
  await withTemp({}, async ({ recipesDir, dbPath, db }) => {
    const a = await proposeMenu({ seed: 7, deps: { db, dbPath, recipesDir } });
    const b = await proposeMenu({ seed: 7, deps: { db, dbPath, recipesDir } });
    assert.deepEqual(
      getSlots(db, a.id).map((s) => s.recipe_slug),
      getSlots(db, b.id).map((s) => s.recipe_slug),
    );
    // Same seed state -> same reroll outcome (seed bump included).
    const ra = await rerollSlot(a.id, 0, { db, dbPath, recipesDir });
    const rb = await rerollSlot(b.id, 0, { db, dbPath, recipesDir });
    assert.equal(ra, rb);
    assert.equal(getMenu(db, a.id)!.seed, getMenu(db, b.id)!.seed);
  });
});
