import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  slugify,
  loadIngredients,
  saveIngredients,
  addIngredient,
  findIngredientByAlias,
} from '../src/ingredients.ts';
import type { IngredientDb } from '../src/types.ts';

function inTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'local-food-test-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('slugify: lowercase, diacritics, apostrophes, double spaces', () => {
  assert.equal(slugify('Tomate cerise'), 'tomate-cerise');
  assert.equal(slugify('Épicerie'), 'epicerie');
  assert.equal(slugify("Huile d'olive"), 'huile-d-olive');
  assert.equal(slugify('Crème  fraîche à la vanille'), 'creme-fraiche-a-la-vanille');
  assert.equal(slugify('  --Gîte--  '), 'gite');
});

test('loadIngredients: accepts wrapped format', () => {
  inTempDir((dir) => {
    const p = join(dir, 'ingredients.yaml');
    writeFileSync(
      p,
      ['ingredients:', '  sel:', '    name: Sel', '    category: Épicerie', ''].join('\n'),
    );
    assert.deepEqual(loadIngredients(p), {
      sel: { name: 'Sel', category: 'Épicerie' },
    });
  });
});

test('loadIngredients: accepts flat map format', () => {
  inTempDir((dir) => {
    const p = join(dir, 'ingredients.yaml');
    writeFileSync(
      p,
      ['tomate:', '  name: Tomate', '  aliases:', '    - tomato', '', 'courgette:', '  name: Courgette', ''].join('\n'),
    );
    assert.deepEqual(loadIngredients(p), {
      tomate: { name: 'Tomate', aliases: ['tomato'] },
      courgette: { name: 'Courgette' },
    });
  });
});

test('loadIngredients: rejects entry without name', () => {
  inTempDir((dir) => {
    const p = join(dir, 'ingredients.yaml');
    writeFileSync(p, 'ingredients:\n  sel:\n    category: Épicerie\n');
    assert.throws(() => loadIngredients(p), /entry "sel".*"name"/);
  });
});

test('saveIngredients → loadIngredients round-trip keeps sorted keys', () => {
  inTempDir((dir) => {
    const p = join(dir, 'ingredients.yaml');
    const db = {
      sel: { name: 'Sel', category: 'Épicerie' },
      farine: { name: 'Farine', category: 'Céréales' },
      oeuf: { name: 'Oeuf', role: 'main' as const },
    };
    saveIngredients(p, db);
    const raw = readFileSync(p, 'utf8');
    assert.ok(raw.startsWith('ingredients:'), 'writes wrapped format');
    assert.ok(raw.endsWith('\n'), 'ends with trailing newline');
    assert.ok(raw.indexOf('farine:') < raw.indexOf('oeuf:'), 'keys sorted');
    assert.ok(raw.indexOf('oeuf:') < raw.indexOf('sel:'), 'keys sorted');
    const loaded = loadIngredients(p);
    assert.deepEqual(loaded, db);
    assert.deepEqual(Object.keys(loaded), ['farine', 'oeuf', 'sel']);
  });
});

test('addIngredient: inserts new, merges per-field with entry winning', () => {
  const db: IngredientDb = { tomate: { name: 'Tomate', category: 'Légumes' } };
  addIngredient(db, 'sel', { name: 'Sel', category: 'Épicerie' });
  assert.deepEqual(db.sel, { name: 'Sel', category: 'Épicerie' });
  addIngredient(db, 'tomate', { name: 'Tomate cerise', origin: 'local' });
  assert.deepEqual(db.tomate, {
    name: 'Tomate cerise',
    category: 'Légumes',
    origin: 'local',
  });
});

test('findIngredientByAlias: slug, name, aliases, case-insensitive', () => {
  const db = {
    tomate: { name: 'Tomate', aliases: ['tomato', 'pomodoro'] },
    huile_olive: { name: "Huile d'olive" },
    'creme-fraiche': { name: 'Crème fraîche' },
  };
  assert.equal(findIngredientByAlias(db, 'tomate'), 'tomate'); // slug
  assert.equal(findIngredientByAlias(db, 'Tomate'), 'tomate'); // name, case
  assert.equal(findIngredientByAlias(db, 'TOMATO'), 'tomate'); // en alias, case
  assert.equal(findIngredientByAlias(db, 'Pomodoro'), 'tomate'); // fr alias, case
  assert.equal(findIngredientByAlias(db, "huile d'olive"), 'huile_olive'); // apostrophe in name
  assert.equal(findIngredientByAlias(db, 'Crème-Fraîche'), 'creme-fraiche'); // slugify fallback
  assert.equal(findIngredientByAlias(db, 'courgette'), null);
});
