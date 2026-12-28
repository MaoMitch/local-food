// SQLite state layer (better-sqlite3): schema plus accessors for settings,
// pantry/store membership, dislikes, and proposed/planned weekly menus.
// Row presence = membership (a pantry row exists ⇔ the ingredient is in pantry).

import Database from 'better-sqlite3';

/** An open better-sqlite3 connection (instance type of `new Database(...)`). */
export type Db = InstanceType<typeof Database>;

/** Dislike categories; enforced by a CHECK constraint in the schema. */
export type DislikeKind = 'recipe' | 'ingredient';

export interface MenuRow {
  id: number;
  start_date: string; // 'YYYY-MM-DD', a Monday
  servings: number;
  seed: number;
  status: 'proposed' | 'planned';
}

export interface MenuSlotRow {
  position: number; // 0=Mon .. 6=Sun
  recipe_slug: string | null;
  locked: boolean;
}

export const DEFAULT_SETTINGS = {
  seasonality: '1',
  locality: '0',
  store_gating: '1',
  default_servings: '2',
  slots_per_week: '7',
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pantry (slug TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS store_stock (slug TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS dislikes (
  kind TEXT NOT NULL CHECK (kind IN ('recipe','ingredient')),
  slug TEXT NOT NULL, PRIMARY KEY (kind, slug));
CREATE TABLE IF NOT EXISTS menus (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  start_date TEXT NOT NULL,        -- 'YYYY-MM-DD', a Monday
  servings INTEGER NOT NULL,
  seed INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','planned')));
CREATE TABLE IF NOT EXISTS menu_slots (
  menu_id INTEGER NOT NULL REFERENCES menus(id),
  position INTEGER NOT NULL,       -- 0=Mon .. 6=Sun
  recipe_slug TEXT,                -- NULL = empty
  locked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (menu_id, position));
`;

/**
 * Open (creating if needed) the app DB: apply the schema and seed default
 * settings with INSERT OR IGNORE — values changed by the user survive reopen.
 */
export function openDb(path = 'local-food.db'): Db {
  const db = new Database(path);
  db.exec(SCHEMA);
  const seed = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    seed.run(key, value);
  }
  return db;
}

export function getSettings(db: Db): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM settings').all() as {
    key: string;
    value: string;
  }[];
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

export function setSetting(db: Db, key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

export function addPantry(db: Db, slug: string): void {
  db.prepare('INSERT OR IGNORE INTO pantry (slug) VALUES (?)').run(slug);
}

export function removePantry(db: Db, slug: string): void {
  db.prepare('DELETE FROM pantry WHERE slug = ?').run(slug);
}

export function isPantry(db: Db, slug: string): boolean {
  return db.prepare('SELECT 1 AS hit FROM pantry WHERE slug = ?').get(slug) !== undefined;
}

/** All pantry slugs, sorted (row presence = membership). */
export function listPantry(db: Db): string[] {
  const rows = db.prepare('SELECT slug FROM pantry ORDER BY slug').all() as { slug: string }[];
  return rows.map((row) => row.slug);
}

export function addStore(db: Db, slug: string): void {
  db.prepare('INSERT OR IGNORE INTO store_stock (slug) VALUES (?)').run(slug);
}

export function removeStore(db: Db, slug: string): void {
  db.prepare('DELETE FROM store_stock WHERE slug = ?').run(slug);
}

export function isStore(db: Db, slug: string): boolean {
  return db.prepare('SELECT 1 AS hit FROM store_stock WHERE slug = ?').get(slug) !== undefined;
}

/** All store-stock slugs, sorted (row presence = membership). */
export function listStore(db: Db): string[] {
  const rows = db.prepare('SELECT slug FROM store_stock ORDER BY slug').all() as { slug: string }[];
  return rows.map((row) => row.slug);
}

/**
 * Plain INSERT, not OR IGNORE: with IGNORE a row violating the `kind` CHECK
 * constraint is silently skipped instead of throwing.
 */
export function addDislike(db: Db, kind: DislikeKind, slug: string): void {
  db.prepare('INSERT INTO dislikes (kind, slug) VALUES (?, ?)').run(kind, slug);
}

export function removeDislike(db: Db, kind: DislikeKind, slug: string): void {
  db.prepare('DELETE FROM dislikes WHERE kind = ? AND slug = ?').run(kind, slug);
}

export function listDislikes(db: Db): { kind: DislikeKind; slug: string }[] {
  return db
    .prepare('SELECT kind, slug FROM dislikes ORDER BY kind, slug')
    .all() as { kind: DislikeKind; slug: string }[];
}

/** Insert a menu (status defaults to 'proposed') with 7 empty slots; returns its id. */
export function createMenu(
  db: Db,
  opts: { startDate: string; servings: number; seed: number },
): number {
  const insertMenu = db.prepare('INSERT INTO menus (start_date, servings, seed) VALUES (?, ?, ?)');
  const insertSlot = db.prepare('INSERT INTO menu_slots (menu_id, position) VALUES (?, ?)');
  return db.transaction(() => {
    const { lastInsertRowid } = insertMenu.run(opts.startDate, opts.servings, opts.seed);
    const menuId = Number(lastInsertRowid);
    for (let position = 0; position < 7; position += 1) {
      insertSlot.run(menuId, position);
    }
    return menuId;
  })();
}

export function getMenu(db: Db, id: number): MenuRow | null {
  const row = db
    .prepare('SELECT id, start_date, servings, seed, status FROM menus WHERE id = ?')
    .get(id) as MenuRow | undefined;
  return row ?? null;
}

/** All slots of a menu, ordered by position. */
export function getSlots(db: Db, menuId: number): MenuSlotRow[] {
  const rows = db
    .prepare(
      'SELECT position, recipe_slug, locked FROM menu_slots WHERE menu_id = ? ORDER BY position',
    )
    .all(menuId) as { position: number; recipe_slug: string | null; locked: number }[];
  return rows.map((row) => ({
    position: row.position,
    recipe_slug: row.recipe_slug,
    locked: row.locked === 1,
  }));
}

/** Set a slot's recipe (null empties it); the locked flag is kept. */
export function setSlot(
  db: Db,
  menuId: number,
  position: number,
  recipeSlug: string | null,
): void {
  db.prepare('UPDATE menu_slots SET recipe_slug = ? WHERE menu_id = ? AND position = ?').run(
    recipeSlug,
    menuId,
    position,
  );
}

export function setSlotLocked(db: Db, menuId: number, position: number, locked: boolean): void {
  db.prepare('UPDATE menu_slots SET locked = ? WHERE menu_id = ? AND position = ?').run(
    locked ? 1 : 0,
    menuId,
    position,
  );
}

/** Flip a menu from 'proposed' to 'planned'. */
export function confirmMenu(db: Db, id: number): void {
  db.prepare("UPDATE menus SET status = 'planned' WHERE id = ?").run(id);
}

/** Replace a menu's proposal seed (a reroll persists the bumped seed here). */
export function setMenuSeed(db: Db, id: number, seed: number): void {
  db.prepare('UPDATE menus SET seed = ? WHERE id = ?').run(seed, id);
}

function latestMenu(db: Db, status: 'proposed' | 'planned'): MenuRow | null {
  const row = db
    .prepare(
      'SELECT id, start_date, servings, seed, status FROM menus WHERE status = ? ORDER BY id DESC LIMIT 1',
    )
    .get(status) as MenuRow | undefined;
  return row ?? null;
}

/** The most recent menu still 'proposed', if any. */
export function getProposedMenu(db: Db): MenuRow | null {
  return latestMenu(db, 'proposed');
}

/** The most recent menu confirmed 'planned', if any. */
export function getPlannedMenu(db: Db): MenuRow | null {
  return latestMenu(db, 'planned');
}

/**
 * ISO date ('YYYY-MM-DD') of the coming Monday, computed in UTC so the result
 * never shifts with the host timezone. If `from` is itself a Monday, returns
 * the following Monday (strictly after `from`).
 */
export function nextMonday(from: Date = new Date()): string {
  const day = from.getUTCDay(); // 0=Sun .. 6=Sat
  const delta = day === 1 ? 7 : (8 - day) % 7;
  const monday = new Date(
    Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + delta),
  );
  return monday.toISOString().slice(0, 10);
}
