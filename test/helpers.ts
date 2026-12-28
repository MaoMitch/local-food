// Shared test fixtures (factored out of the Task 8 menu-test harness). The
// real `gram` binary and the network are never touched: callers copy
// test/fixtures/fake-gram into a temp bin dir, prepend it to PATH, and point
// GRAM_FIXTURE_DIR at the build-*.json fixtures. Env/cwd manipulation stays
// with the caller (see test/web.test.ts) so each suite decides its isolation.

import {
  chmodSync, copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute path of test/fixtures (build-*.json fixtures + fake-gram live there). */
export const FIXTURE_DIR = join(fileURLToPath(import.meta.url), '..', 'fixtures');

/**
 * Hub ids aligned with the build fixtures (build-roast-chicken / carrot-stew /
 * ratatouille / pasta). Only `poulet` carries season data (year-round); the
 * rest pass seasonality by lacking season info.
 */
export const HUB_IDS = [
  'poulet', 'carotte', 'pomme_de_terre', 'sel',
  'courgette', 'tomate', 'huile_olive', 'oeuf',
];

/** Ingredient hub yaml with the exact shape gram's --db expects. */
export const INGREDIENTS_YAML = `ingredients:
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
// (path, mtimeMs, size), and files written in one batch can share an
// mtimeMs — equal sizes would then collide on one cache entry.
export const PLACEHOLDER_RECIPES: Record<string, string> = {
  'roast-chicken.gram': '# placeholder roast-chicken, deliberately the longest file here',
  'carrot-stew.gram': '# placeholder carrot-stew, medium length on purpose',
  'ratatouille.gram': '# placeholder ratatouille',
};

export interface FixtureProject {
  /** Temp project root: chdir here so local-food.db + .cache land inside. */
  dir: string;
  /** recipes/ holding the placeholder *.gram files. */
  recipesDir: string;
  /** ingredients.yaml — the gram --db hub. */
  dbPath: string;
  /** bin/ holding the executable fake-gram copy (prepend to PATH as `gram`). */
  binDir: string;
  /** rm -rf the temp dir. */
  cleanup(): void;
}

/**
 * Temp dir with placeholder recipes + ingredient hub + fake gram binary.
 * The caller owns the env dance (PATH shim, GRAM_FIXTURE_DIR, chdir) and any
 * app-db seeding (e.g. stocked stores before the first request).
 */
export function makeFixtureProject(recipes: Record<string, string> = PLACEHOLDER_RECIPES): FixtureProject {
  const dir = mkdtempSync(join(tmpdir(), 'local-food-'));
  const recipesDir = join(dir, 'recipes');
  mkdirSync(recipesDir);
  for (const [name, content] of Object.entries(recipes)) {
    writeFileSync(join(recipesDir, name), content);
  }
  const dbPath = join(dir, 'ingredients.yaml');
  writeFileSync(dbPath, INGREDIENTS_YAML);

  const binDir = join(dir, 'bin');
  mkdirSync(binDir);
  const gram = join(binDir, 'gram');
  copyFileSync(join(FIXTURE_DIR, 'fake-gram'), gram);
  chmodSync(gram, 0o755);

  return {
    dir,
    recipesDir,
    dbPath,
    binDir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
