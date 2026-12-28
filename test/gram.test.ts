import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GramMissingError,
  GramError,
  buildRecipeArgs,
  shopArgs,
  checkArgs,
  parseBuildOutput,
  parseShopOutput,
  parseCheckOutput,
  runGram,
  shopRecipes,
  buildRecipeCached,
} from '../src/gram.ts';

const fixtures = join(import.meta.dirname, 'fixtures');
const fakeBin = join(fixtures, 'fake-gram.sh');
const buildFixture = join(fixtures, 'build-ratatouille.json');
const shopFixture = join(fixtures, 'shop-week.json');
const checkFixture = join(fixtures, 'check-out.json');

async function inTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'local-food-gram-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Point the fake-gram.sh fixture at a fixture file (and optionally a counter). */
function useFakeBin(fixturePath: string, counterPath?: string): void {
  process.env.GRAM_FIXTURE = fixturePath;
  if (counterPath) process.env.GRAM_COUNTER = counterPath;
  else delete process.env.GRAM_COUNTER;
}

test('buildRecipeArgs: build + db, optional --scale=N', () => {
  const opts = { dbPath: 'data/ingredients.yaml' };
  assert.deepEqual(buildRecipeArgs('recipes/x.gram', opts), [
    'build', 'recipes/x.gram', '--db', 'data/ingredients.yaml',
  ]);
  assert.deepEqual(buildRecipeArgs('recipes/x.gram', { ...opts, scale: 2 }), [
    'build', 'recipes/x.gram', '--db', 'data/ingredients.yaml', '--scale=2',
  ]);
});

test('shopArgs: files + db + json format, scale last', () => {
  const opts = { dbPath: 'data/ingredients.yaml' };
  assert.deepEqual(shopArgs(['a.gram', 'b.gram'], opts), [
    'shop', 'a.gram', 'b.gram', '--db', 'data/ingredients.yaml', '--format', 'json',
  ]);
  assert.deepEqual(shopArgs(['a.gram'], { ...opts, scale: 0.5 }), [
    'shop', 'a.gram', '--db', 'data/ingredients.yaml', '--format', 'json', '--scale', '0.5',
  ]);
});

test('checkArgs: files + db + json format', () => {
  assert.deepEqual(checkArgs(['a.gram', 'b.gram'], { dbPath: 'db.yaml' }), [
    'check', 'a.gram', 'b.gram', '--db', 'db.yaml', '--format', 'json',
  ]);
});

test('parseBuildOutput: maps shopping_list, nutrition, warnings, missingIngredients', () => {
  const stdout = readFileSync(buildFixture, 'utf8');
  const summary = parseBuildOutput(stdout);
  assert.equal(summary.title, 'Ratatouille');
  assert.equal(summary.slug, 'ratatouille');
  assert.equal(summary.file, ''); // caller fills this in; gram JSON carries no path
  assert.deepEqual(summary.ingredients[0], {
    id: 'huile_olive', name: 'huile_olive', qty: 2, unit: 'c. à soupe', normalizedMass: 26.91,
  });
  assert.deepEqual(summary.ingredients[3], { id: 'sel', name: 'Sel', qty: 1, unit: 'pincée' });
  assert.equal(summary.nutrition?.total.calories, 418);
  assert.equal(summary.nutrition?.per100g?.calories, 67);
  assert.equal(summary.nutrition?.coverage, 0.8);
  assert.deepEqual(summary.warnings, [
    { code: 'UNKNOWN_MASS', message: 'Cannot calculate mass for "sel" — omitted from nutritional totals.' },
  ]);
  assert.deepEqual(summary.missingIngredients, []);
});

test('parseBuildOutput: bad JSON throws GramError', () => {
  assert.throws(() => parseBuildOutput('not json{'), GramError);
});

test('parseShopOutput: qty display string, isEstimate, recipes', () => {
  const items = parseShopOutput(readFileSync(shopFixture, 'utf8'));
  assert.equal(items.length, 5);
  const sel = items.find((i) => i.id === 'sel');
  assert.equal(sel?.qtyDisplay, '4 pincée');
  assert.equal(sel?.amount, 4);
  assert.equal(sel?.unit, 'pinch');
  assert.equal(sel?.isEstimate, false); // mass unknown → kept as written
  const tomate = items.find((i) => i.id === 'tomate');
  assert.equal(tomate?.qtyDisplay, '720 g');
  assert.deepEqual(tomate?.recipes, ['ratatouille', 'omelette']);
});

test('parseCheckOutput: diagnostics map to file/code/severity/message', () => {
  const diags = parseCheckOutput(readFileSync(checkFixture, 'utf8'));
  assert.equal(diags.length, 2);
  assert.deepEqual(diags[0], {
    file: 'recipes/ratatouille.gram',
    code: 'UNKNOWN_MASS',
    severity: 'info',
    message: 'Cannot calculate mass for "sel" — omitted from nutritional totals.',
  });
});

test('runGram: missing binary rejects with GramMissingError', async () => {
  await assert.rejects(
    runGram(['build', 'x.gram'], { dbPath: 'db.yaml', bin: 'definitely-not-gram' }),
    GramMissingError,
  );
});

test('runGram: non-zero exit rejects with GramError carrying stderr', async () => {
  await inTempDir(async (dir) => {
    const failBin = join(dir, 'fail.sh');
    writeFileSync(failBin, '#!/bin/sh\necho "boom" >&2\nexit 3\n', { mode: 0o755 });
    await assert.rejects(
      runGram(['build', 'x.gram'], { dbPath: 'db.yaml', bin: failBin }),
      (err: unknown) => err instanceof GramError && err.stderr.includes('boom'),
    );
  });
});

test('shopRecipes: end-to-end through the fake binary', async () => {
  useFakeBin(shopFixture);
  try {
    const items = await shopRecipes(['a.gram'], { dbPath: 'db.yaml', bin: fakeBin });
    assert.equal(items.length, 5);
    assert.equal(items[0].qtyDisplay, '600 g');
  } finally {
    delete process.env.GRAM_FIXTURE;
  }
});

test('buildRecipeCached: hits cache until recipe file changes', async () => {
  await inTempDir(async (dir) => {
    const recipe = join(dir, 'ratatouille.gram');
    const db = join(dir, 'ingredients.yaml');
    const counter = join(dir, 'counter.log');
    writeFileSync(recipe, '---\ntitle: Ratatouille\n---\n');
    writeFileSync(db, 'ingredients: {}\n');
    useFakeBin(buildFixture, counter);
    try {
      const opts = { dbPath: db, bin: fakeBin, cacheDir: join(dir, 'cache') };
      const first = await buildRecipeCached(recipe, opts);
      assert.equal(first.title, 'Ratatouille');
      assert.equal(first.file, recipe); // cached summary keeps the source path
      const second = await buildRecipeCached(recipe, opts);
      assert.equal(second.title, 'Ratatouille');
      assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 1); // one spawn total
      // Change the recipe's mtime → new cache key → second real call.
      const future = new Date(Date.now() + 5000);
      utimesSync(recipe, future, future);
      await buildRecipeCached(recipe, opts);
      assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 2);
    } finally {
      delete process.env.GRAM_FIXTURE;
      delete process.env.GRAM_COUNTER;
    }
  });
});

test('buildRecipeCached: corrupt cache entry is treated as a miss and overwritten', async () => {
  await inTempDir(async (dir) => {
    const recipe = join(dir, 'ratatouille.gram');
    const db = join(dir, 'ingredients.yaml');
    const counter = join(dir, 'counter.log');
    const cacheDir = join(dir, 'cache');
    writeFileSync(recipe, '---\ntitle: Ratatouille\n---\n');
    writeFileSync(db, 'ingredients: {}\n');
    useFakeBin(buildFixture, counter);
    try {
      const opts = { dbPath: db, bin: fakeBin, cacheDir };
      await buildRecipeCached(recipe, opts); // populate a valid entry
      // The cache dir holds two keyed files (build-<key>.json + raw-<key>.json);
      // target the summary entry deterministically instead of readdir order.
      const cacheFile = join(
        cacheDir,
        readdirSync(cacheDir).find((f) => f.startsWith('build-')) ?? '',
      );
      writeFileSync(cacheFile, '{"result": {"tit'); // simulate a truncated write
      const summary = await buildRecipeCached(recipe, opts);
      assert.equal(summary.title, 'Ratatouille'); // rebuilt instead of throwing
      assert.equal(readFileSync(counter, 'utf8').trim().split('\n').length, 2); // one extra spawn
      const repaired = JSON.parse(readFileSync(cacheFile, 'utf8'));
      assert.equal(repaired.title, 'Ratatouille'); // cache entry overwritten and valid
    } finally {
      delete process.env.GRAM_FIXTURE;
      delete process.env.GRAM_COUNTER;
    }
  });
});
