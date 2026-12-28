import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Db, DislikeKind } from '../src/db.ts';
import {
  DEFAULT_SETTINGS,
  openDb,
  getSettings,
  setSetting,
  addPantry,
  removePantry,
  isPantry,
  addStore,
  removeStore,
  isStore,
  addDislike,
  removeDislike,
  listDislikes,
  createMenu,
  getMenu,
  getSlots,
  setSlot,
  setSlotLocked,
  confirmMenu,
  getProposedMenu,
  getPlannedMenu,
  nextMonday,
} from '../src/db.ts';

/** Run fn against a fresh temp-file DB (never the repo's local-food.db). */
function withDb(fn: (db: Db) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'local-food-db-'));
  const db = openDb(join(dir, 'test.db'));
  try {
    fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('settings: defaults seeded once and preserved across reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-food-db-'));
  const path = join(dir, 'test.db');
  try {
    const first = openDb(path);
    assert.deepEqual(getSettings(first), DEFAULT_SETTINGS);
    setSetting(first, 'seasonality', '0');
    first.close();

    // Reopen: seeding uses INSERT OR IGNORE, so the changed value survives
    // and no duplicate keys appear.
    const second = openDb(path);
    assert.deepEqual(getSettings(second), { ...DEFAULT_SETTINGS, seasonality: '0' });
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pantry and store: add / remove / contains', () => {
  withDb((db) => {
    assert.equal(isPantry(db, 'tomate'), false);
    addPantry(db, 'tomate');
    assert.equal(isPantry(db, 'tomate'), true);
    removePantry(db, 'tomate');
    assert.equal(isPantry(db, 'tomate'), false);

    assert.equal(isStore(db, 'sel'), false);
    addStore(db, 'sel');
    assert.equal(isStore(db, 'sel'), true);
    removeStore(db, 'sel');
    assert.equal(isStore(db, 'sel'), false);
  });
});

test('dislikes: invalid kind throws; add / list / remove', () => {
  withDb((db) => {
    const badKind = 'vegetable' as unknown as DislikeKind;
    assert.throws(() => addDislike(db, badKind, 'courgette'));

    addDislike(db, 'recipe', 'ratatouille');
    addDislike(db, 'ingredient', 'roquefort');
    assert.deepEqual(listDislikes(db), [
      { kind: 'ingredient', slug: 'roquefort' },
      { kind: 'recipe', slug: 'ratatouille' },
    ]);

    removeDislike(db, 'recipe', 'ratatouille');
    assert.deepEqual(listDislikes(db), [{ kind: 'ingredient', slug: 'roquefort' }]);
  });
});

test('menus: createMenu seeds 7 empty slots; slot and status flows', () => {
  withDb((db) => {
    const id = createMenu(db, { startDate: '2027-01-04', servings: 2, seed: 42 });
    assert.deepEqual(getMenu(db, id), {
      id,
      start_date: '2027-01-04',
      servings: 2,
      seed: 42,
      status: 'proposed',
    });
    assert.equal(getMenu(db, id + 100), null);

    const empty = (position: number) => ({ position, recipe_slug: null, locked: false });
    assert.deepEqual(getSlots(db, id), [0, 1, 2, 3, 4, 5, 6].map(empty));

    setSlotLocked(db, id, 1, true);
    setSlot(db, id, 1, 'omelette'); // must keep the locked flag
    setSlot(db, id, 0, 'ratatouille');
    assert.deepEqual(getSlots(db, id), [
      { position: 0, recipe_slug: 'ratatouille', locked: false },
      { position: 1, recipe_slug: 'omelette', locked: true },
      ...[2, 3, 4, 5, 6].map(empty),
    ]);

    confirmMenu(db, id);
    assert.equal(getMenu(db, id)?.status, 'planned');
    assert.equal(getProposedMenu(db), null);
    assert.deepEqual(getPlannedMenu(db), {
      id,
      start_date: '2027-01-04',
      servings: 2,
      seed: 42,
      status: 'planned',
    });

    // Latest menu wins per status.
    const next = createMenu(db, { startDate: '2027-01-11', servings: 4, seed: 7 });
    assert.equal(getProposedMenu(db)?.id, next);
    confirmMenu(db, next);
    assert.equal(getPlannedMenu(db)?.id, next);
    assert.equal(getProposedMenu(db), null);
  });
});

test('nextMonday: coming Monday, UTC-safe exact strings', () => {
  // 2026-12-23 is a Wednesday → the Monday after it is 2026-12-28.
  assert.equal(nextMonday(new Date(Date.UTC(2026, 11, 23))), '2026-12-28');
  // Saturday rolls two days to Monday.
  assert.equal(nextMonday(new Date(Date.UTC(2027, 0, 2))), '2027-01-04');
  // Sunday rolls one day to Monday.
  assert.equal(nextMonday(new Date(Date.UTC(2027, 0, 3))), '2027-01-04');
  // A Monday input is strictly after `from`: the following Monday.
  assert.equal(nextMonday(new Date(Date.UTC(2026, 11, 28))), '2027-01-04');
});
