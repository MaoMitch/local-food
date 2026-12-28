// Shopping-list tests. buildShoppingList / renderShoppingMarkdown are pure.
// computeShoppingList runs against a temp dir (hub yaml + sqlite db + recipe
// files) with `gram` shimmed via PATH by a fake that records its argv, fails
// unless --scale carries the expected value, and prints the shop-week fixture
// (5 items). The real gram binary and the repo's local-food.db are never
// touched.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db, MenuRow } from '../src/db.ts';
import { addPantry, addStore, confirmMenu, createMenu, openDb, setSlot } from '../src/db.ts';
import type { ShoppingRow } from '../src/shopping.ts';
import { buildShoppingList, computeShoppingList, renderShoppingMarkdown } from '../src/shopping.ts';
import type { ShopItem } from '../src/types.ts';

const FIXTURE_DIR = join(fileURLToPath(import.meta.url), '..', 'fixtures');
// shop-week.json holds 5 items: courgette, huile_olive, oeuf, sel, tomate.
const SHOP_FIXTURE = join(FIXTURE_DIR, 'shop-week.json');
const MENU: MenuRow = {
  id: 1, start_date: '2026-12-28', servings: 2, seed: 1, status: 'planned',
};

/** Fake gram for the shopping path: logs argv, asserts --scale, prints the shop fixture. */
const FAKE_SHOP_GRAM = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (process.env.GRAM_ARG_LOG !== undefined) {
  appendFileSync(process.env.GRAM_ARG_LOG, JSON.stringify(args) + '\\n');
}
// shopArgs emits the space form ('--scale', '2'); the equals form is accepted too.
const eq = args.find((a) => a.startsWith('--scale='));
const idx = args.indexOf('--scale');
const got = eq !== undefined ? eq.slice('--scale='.length) : idx !== -1 ? args[idx + 1] : undefined;
if (got !== process.env.EXPECT_SCALE) {
  process.stderr.write('fake-gram-shop: expected scale ' + process.env.EXPECT_SCALE +
    ', got ' + JSON.stringify(got) + '\\n');
  process.exit(1);
}
process.stdout.write(readFileSync(process.env.SHOP_FIXTURE, 'utf8'));
`;

function shopItem(id: string, over: Partial<ShopItem> = {}): ShopItem {
  return { id, name: id, qtyDisplay: '1 g', isEstimate: false, recipes: [], ...over };
}

function shopRow(
  name: string,
  category: string | undefined,
  storeStatus: ShoppingRow['storeStatus'],
): ShoppingRow {
  return {
    id: name, name, qtyDisplay: '1 g', isEstimate: true, recipes: [],
    category, storeStatus,
  };
}

/**
 * Temp dir with placeholder recipes, a hub carrying only `huile_olive`, an
 * empty db, and a PATH-shimmed fake gram (see FAKE_SHOP_GRAM). The fake
 * expects --scale 2; tests log argv into `argLog`.
 */
async function withTemp<T>(
  fn: (ctx: { db: Db; dbPath: string; recipesDir: string; argLog: string }) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'local-food-shopping-'));
  const recipesDir = join(dir, 'recipes');
  mkdirSync(recipesDir);
  writeFileSync(join(recipesDir, 'ratatouille.gram'), '# placeholder ratatouille');
  writeFileSync(join(recipesDir, 'omelette.gram'), '# placeholder omelette');
  const dbPath = join(dir, 'ingredients.yaml');
  writeFileSync(dbPath, 'ingredients:\n  huile_olive:\n    name: Huile d\'olive\n');
  const db = openDb(join(dir, 'test.db'));
  const argLog = join(dir, 'gram-argv.log');

  const binDir = join(dir, 'bin');
  mkdirSync(binDir);
  writeFileSync(join(binDir, 'gram'), FAKE_SHOP_GRAM);
  chmodSync(join(binDir, 'gram'), 0o755);

  const savedPath = process.env.PATH;
  const savedEnv: Record<string, string | undefined> = {
    GRAM_ARG_LOG: process.env.GRAM_ARG_LOG,
    SHOP_FIXTURE: process.env.SHOP_FIXTURE,
    EXPECT_SCALE: process.env.EXPECT_SCALE,
  };
  process.env.PATH = binDir + delimiter + savedPath;
  process.env.GRAM_ARG_LOG = argLog;
  process.env.SHOP_FIXTURE = SHOP_FIXTURE;
  process.env.EXPECT_SCALE = '2';

  try {
    return await fn({ db, dbPath, recipesDir, argLog });
  } finally {
    process.env.PATH = savedPath;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('buildShoppingList drops pantry items by exact and normalized slug', () => {
  const items = [
    shopItem('sel'),                    // exact match
    shopItem('Tomate-Cerise'),         // item id needs normalization
    shopItem('pomme_de_terre'),        // pantry entry needs normalization
    shopItem('courgette'),
  ];
  const rows = buildShoppingList(items, {
    pantry: new Set(['sel', ' POMME-DE-TERRE ', 'tomate-cerise']),
    store: new Set(['courgette']),
    ingredients: {},
  });
  assert.deepEqual(rows.map((r) => r.id), ['courgette']);
});

test('buildShoppingList badges: store wins, hub-known is missing, else unknown', () => {
  const items = [
    shopItem('courgette'),            // in store AND hub → ok (store wins)
    shopItem('huile-olive'),          // gram's hyphenated registry id → hub key via normSlug
    shopItem('mystere'),              // nothing known → unknown
  ];
  const rows = buildShoppingList(items, {
    pantry: new Set(),
    store: new Set(['courgette']),
    ingredients: {
      courgette: { name: 'Courgette' },
      huile_olive: { name: "Huile d'olive" },
    },
  });
  assert.deepEqual(rows.map((r) => r.storeStatus), ['ok', 'missing', 'unknown']);
  // Non-badge fields ride through untouched.
  assert.equal(rows[0].qtyDisplay, '1 g');
  assert.equal(rows[1].id, 'huile-olive');
});

test('renderShoppingMarkdown: header, category order, name sort, badges, trailing newline', () => {
  const rows = [
    shopRow('Zucchini', 'B-Legumes', 'ok'),
    shopRow('Apple', 'A-Fruit', 'unknown'),
    shopRow('Salt', undefined, 'missing'),
    shopRow('Banana', 'A-Fruit', 'ok'),
  ];
  const md = renderShoppingMarkdown(rows, { menu: MENU });
  assert.equal(
    md,
    [
      '# Shopping list',
      '',
      'Week of 2026-12-28 · 2 servings',
      '',
      '## A-Fruit',
      '',
      '- [ ] **Apple** — 1 g ❓',
      '- [ ] **Banana** — 1 g ✅ magasin',
      '',
      '## B-Legumes',
      '',
      '- [ ] **Zucchini** — 1 g ✅ magasin',
      '',
      '## Autre',
      '',
      '- [ ] **Salt** — 1 g ⚠️ hors liste magasin',
      '',
    ].join('\n'),
  );
});

test('renderShoppingMarkdown: optional generatedAt line, empty list still ends with newline', () => {
  const md = renderShoppingMarkdown([], { menu: MENU, generatedAt: '2026-12-28T09:00:00Z' });
  assert.equal(md, '# Shopping list\n\nWeek of 2026-12-28 · 2 servings\n\nGenerated at 2026-12-28T09:00:00Z\n');
});

test('computeShoppingList: planned menu → one scaled shop call, pantry out, badges annotated', async () => {
  await withTemp(async ({ db, dbPath, recipesDir, argLog }) => {
    const menuId = createMenu(db, { startDate: '2026-12-28', servings: 2, seed: 3 });
    setSlot(db, menuId, 0, 'ratatouille');
    setSlot(db, menuId, 1, 'omelette');
    setSlot(db, menuId, 2, null); // empty slot is skipped, not a missing file
    confirmMenu(db, menuId);
    addPantry(db, 'sel');      // exact slug
    addPantry(db, 'Tomate');   // normalized against gram's id 'tomate'
    addStore(db, 'courgette');

    const { rows, markdown } = await computeShoppingList(menuId, { db, dbPath, recipesDir });
    assert.deepEqual(rows.map((r) => r.id), ['courgette', 'huile_olive', 'oeuf']);
    assert.deepEqual(
      Object.fromEntries(rows.map((r) => [r.id, r.storeStatus])),
      { courgette: 'ok', huile_olive: 'missing', oeuf: 'unknown' },
    );

    // Markdown mirrors the rows: 3 checkboxes, no pantry item, header intact.
    assert.equal(markdown.match(/^- \[ \] /gm)?.length, 3);
    assert.ok(!markdown.includes('**Sel**'));
    assert.ok(!markdown.includes('**Tomate**'));
    assert.ok(markdown.startsWith('# Shopping list\n\nWeek of 2026-12-28 · 2 servings\n'));
    assert.ok(markdown.endsWith('\n'));

    // Exactly one gram invocation carrying both recipe files and the scale.
    const calls = readFileSync(argLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls.length, 1);
    const args: string[] = calls[0];
    assert.equal(args[0], 'shop');
    assert.ok(args.includes(join(recipesDir, 'ratatouille.gram')));
    assert.ok(args.includes(join(recipesDir, 'omelette.gram')));
    assert.ok(args.includes(dbPath));
    const scaleIdx = args.indexOf('--scale');
    assert.ok(scaleIdx !== -1, 'no --scale in argv');
    assert.equal(args[scaleIdx + 1], '2', 'scale must equal the menu servings');
  });
});

test('computeShoppingList refuses a menu that is not planned', async () => {
  await withTemp(async ({ db, dbPath, recipesDir }) => {
    const menuId = createMenu(db, { startDate: '2027-01-04', servings: 2, seed: 1 });
    setSlot(db, menuId, 0, 'ratatouille'); // left 'proposed'
    await assert.rejects(
      computeShoppingList(menuId, { db, dbPath, recipesDir }),
      /not planned/,
    );
  });
});

test('computeShoppingList throws on an unknown menu id', async () => {
  await withTemp(async ({ db, dbPath, recipesDir }) => {
    await assert.rejects(
      computeShoppingList(999, { db, dbPath, recipesDir }),
      /no menu with id 999/,
    );
  });
});
