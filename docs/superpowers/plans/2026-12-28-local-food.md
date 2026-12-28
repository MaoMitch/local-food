# local-food — Implementation Plan

Spec: `docs/superpowers/specs/2026-12-28-local-food-design.md` (approved 2026-12-28).
Date: 2026-12-28.

## Prerequisites (for the implementing engineer)

- Node **≥ 23.6** (type-stripping is on by default; the author's machine runs v26.7.0).
  No build step, no bundler, no `tsx`: `.ts` files run directly with `node file.ts`.
- Gram CLI installed globally: `npm install -g @gram-lang/cli` (v1.7.2 verified).
  The app treats `gram` as a peer binary; if missing it prints an install hint.
- `better-sqlite3` needs a C++ toolchain (python3, make, g++) for `npm install`.

## How to run / test

- Tests: `npm test` → `node --test` (built-in runner, `node:test` + `node:assert/strict`).
  Test files: `test/*.test.ts`. If auto-discovery ever misses them, use
  `node --test test/*.test.ts`.
- CLI (dev): `node src/cli.ts <command>`.
- Web (dev): `node src/web/index.ts` → http://localhost:3000.
- Commit after every task (message given in each task).

## Verified Gram CLI facts (gram 1.7.2, captured 2026-12-28)

These are ground truth for `src/gram.ts`; do not re-derive them.

1. **`gram build <file> --db data/ingredients.yaml`** — one JSON object on
   stdout per invocation (no `--format` flag needed). Shape (abridged):

   ```json
   {
     "result": {
       "title": "Ratatouille", "slug": "ratatouille",
       "registry": { "ingredients": { "...": { "id": "...", "name": "..." } } },
       "shopping_list": [
         { "id": "courgette", "name": "Courgette", "usageIds": ["2"],
           "qty": 1, "normalizedMass": 300, "isEstimate": true,
           "conversionMethod": "unit_weight" }
       ],
       "sections": [ { "title": "...", "ingredients": [], "steps": [] } ],
       "warnings": [ { "code": "UNKNOWN_MASS", "message": "..." } ],
       "metrics": {
         "totalTime": 35, "activeTime": 30, "preparationTime": 5,
         "totalMass": 626.91, "massStatus": "incomplete",
         "missingMassIngredients": ["sel"],
         "nutrition": {
           "total": { "calories": 418, "fat": 34, "carbs": 19.1, "protein": 13.3 },
           "per100g": { "calories": 67, "fat": 5.4, "carbs": 3, "protein": 2.1 },
           "coverage": 0.8, "isEstimate": true, "warnings": []
         }
       }
     },
     "missingIngredients": []
   }
   ```

   `--scale N` multiplies quantities. With a glob or multiple files, output is
   **JSONL** (one object per line) — so the wrapper always invokes **one file
   per call**. `nutrition` is absent if no ingredient has mass data.
   `metrics.nutrition` may be missing entirely.

2. **`gram shop <file...> --scale N --db <db> --format json`** — accepts
   **multiple file arguments** and aggregates across them (synonyms merged,
   units converted). Shape:

   ```json
   {
     "recipeCount": 2, "ingredientCount": 5, "warnings": [],
     "items": [
       { "id": "tomate", "name": "Tomate", "qty": "720 g",
         "amount": 720, "unit": "g", "isEstimate": true,
         "category": "Légumes", "recipes": ["omelette", "ratatouille"] },
       { "id": "sel", "name": "Sel", "qty": "4 pincée",
         "amount": 4, "unit": "pinch", "isEstimate": false,
         "category": "Épicerie", "recipes": ["omelette"] }
     ]
   }
   ```

   `qty` is a display string; `amount`/`unit` are numeric (unit may be absent
   for text quantities). `isEstimate: false` ⇔ mass unknown (kept as written).

3. **`gram check <file...> --db <db> --format json`** — shape:

   ```json
   { "version": 1, "files": [ { "file": "recipes/x.gram", "uri": "..." } ],
     "diagnostics": [ { "file": "...", "code": "UNKNOWN_MASS",
                        "severity": "info", "message": "..." } ] }
   ```

4. **Quirks**: registry ids may be hyphenated (`huile_olive` → `huile-olive`)
   while `shopping_list[].id` and shop `items[].id` keep the DB slug. Join on
   the slug from `items[].id` / `shopping_list[].id`; normalize
   (lowercase, `-`→`_`) as a fallback only. Count-based ingredients
   (`@oeuf{1}`) need `physical.unit_weight`; volumes need `physical.density`;
   without them the ingredient gets `UNKNOWN_MASS` and is excluded from
   nutrition (an `info` diagnostic, not an error).

## Verified seasonality source (data.gouv.fr, CC-BY 4.0, METRO France)

CSV: `https://static.data.gouv.fr/resources/calendrier-des-produits-de-saison-pour-les-chefs-fruits-et-legumes-poissons-fromages/20261005-142106/metro-seasonal-products-calendar.csv`
(download once → `data/seasonality.csv`, commit it).

Columns: `product_id`, `category_fr`, `category_en`, `type_fr`, `type_en`,
`product_fr`, `product_en`, `scientific_name`, `fishing_area_fr/en`,
`milk_type_fr/en`, `origin_country`, `month_count`,
`recommended_months_fr/en`, `recommended_seasons_fr/en`, **`jan`…`dec`**
(`1`/`0` per month), `summary_fr/en`, `source`. 157 products
(fruits/légumes, poissons, fromages). Meat is year-round per METRO (not in CSV).

---

## Task 0 — Commit the design doc

`git add docs/ && git commit -m "docs: approved design for local-food"`.

---

## Task 1 — Project scaffold

**Create:**

- `package.json`:

  ```json
  {
    "name": "local-food",
    "version": "0.1.0",
    "type": "module",
    "bin": { "localfood": "./src/cli.ts" },
    "scripts": { "test": "node --test", "start": "node src/web/index.ts" },
    "engines": { "node": ">=23.6" },
    "dependencies": {
      "better-sqlite3": "^12", "hono": "^4", "yaml": "^2"
    },
    "devDependencies": {
      "@types/better-sqlite3": "^7", "@types/node": "^26"
    }
  }
  ```

- `.gitignore`: `node_modules/`, `local-food.db`, `.cache/`.
- `tsconfig.json`: minimal, for editor only —
  `{ "compilerOptions": { "target": "esnext", "module": "nodenext",
  "moduleResolution": "nodenext", "strict": true, "types": ["node"],
  "verbatimModuleSyntax": true, "noEmit": true }, "include": ["src", "test", "scripts"] }`
- `test/smoke.test.ts`:

  ```ts
  import { test } from 'node:test';
  import assert from 'node:assert/strict';
  test('runner works', () => assert.equal(1 + 1, 2));
  ```

**Steps:** `npm install`; `npm test` (must discover `test/smoke.test.ts` — if
not, change the script to `node --test test/*.test.ts` and note it);
`npm link` so `localfood` resolves (re-run after every `bin` change; not
needed until Task 10).

**Commit:** `chore: scaffold (package.json, tsconfig, gitignore, smoke test)`.

---

## Task 2 — Ingredient hub (`src/types.ts`, `src/ingredients.ts`)

**`src/types.ts`** — exact shapes (Gram YAML DB + app extensions):

```ts
export interface Nutrition {
  calories: number; protein: number; carbs: number; fat: number;
  sugar?: number; fiber?: number; sodium?: number; // kcal, g, mg per 100 g raw
}
export interface Physical { density?: number; yield?: number; unit_weight?: number }
export interface IngredientEntry {
  name: string;
  aliases?: string[];
  category?: string;
  tags?: string[];
  // app extensions (Gram ignores unknown fields):
  origin?: 'local' | 'fr' | 'import';
  season?: { months: number[] }; // 1..12
  role?: 'main';
  physical?: Physical;
  nutrition?: Nutrition;
}
export type IngredientDb = Record<string, IngredientEntry>;

export interface IngredientUsage { id: string; name: string; qty?: number; unit?: string; normalizedMass?: number }
export interface RecipeSummary {
  slug: string; title: string; file: string;
  ingredients: IngredientUsage[];      // from build shopping_list
  nutrition?: { total: Record<string, number>; per100g?: Record<string, number>; coverage?: number };
  warnings: { code: string; message: string }[];
  missingIngredients: string[];
}
export interface ShopItem {
  id: string; name: string; qtyDisplay: string;
  amount?: number; unit?: string; isEstimate: boolean;
  category?: string; recipes: string[];
}
export interface CheckDiagnostic { file: string; code: string; severity: string; message: string }
```

**`src/ingredients.ts`**:

```ts
export function slugify(name: string): string
// lowercase; strip diacritics (normalize('NFD').replace(/\p{Diacritic}/gu,''));
// non [a-z0-9] runs → '-'; trim '-'.  "Tomate cerise" → "tomate-cerise"

export function loadIngredients(path: string): IngredientDb
// read YAML; accept wrapped (`ingredients:` key) or flat map (Gram accepts both;
// we always write wrapped). Validate: every entry has string `name`.

export function saveIngredients(path: string, db: IngredientDb): void
// write wrapped format, keys sorted alphabetically (git-friendly diffs),
// `yaml` package stringify, 2-space indent, trailing newline.
// NOTE: comments in the file are NOT preserved — README must say the file is
// machine-managed; hand edits go through the app or are re-applied after import.

export function addIngredient(db: IngredientDb, slug: string, entry: IngredientEntry): void
// insert if slug absent; merge fields if present (entry wins per-field).

export function findIngredientByAlias(db: IngredientDb, name: string): string | null
// match slug, name, aliases case-insensitively; also try slugify(name) === slug.
```

**Seed `data/ingredients.yaml`** (wrapped, sorted): `sel` (Épicerie),
`huile_olive` (Épicerie, origin `fr`, density 0.91, nutrition 884/0/0/100),
`farine` (Céréales, nutrition 364/10.3/76.3/1.0), `oeuf` (Protéines,
role `main`, unit_weight 60, nutrition 143/12.6/0.7/9.5), `lait` (Protéines,
density 1.03, nutrition 47/3.2/4.8/1.6), `riz` (Céréales, unit_weight 90 for
a "portion" is wrong — leave physical empty, nutrition 344/7.5/77/0.9).

**Tests (`test/ingredients.test.ts`)**: slugify cases (accents, apostrophes,
double spaces); load wrapped+flat; load rejects entry without `name`;
save→load round-trip keeps sorted keys; addIngredient merge semantics;
alias lookup (fr/en/case). Use `node:fs` temp dirs (`fs.mkdtempSync`).

**Commit:** `feat: ingredient hub types + load/save/alias utils`.

---

## Task 3 — Seasonality importer (`scripts/import-seasonality.ts`)

**Pure, tested core** (no network in tests):

```ts
export interface MetroRow { productFr: string; productEn: string; categoryEn: string; months: number[] }
export function parseMetroCsv(text: string): MetroRow[]
// split lines (handle quoted fields minimally: our CSV has no embedded
// newlines; strip \r). Header: find indices of product_fr, product_en,
// category_en, jan..dec. months = [1..12] where column is '1'.
// Skip rows with empty product_fr.

export function mergeSeasons(db: IngredientDb, rows: MetroRow[], opts: { force?: boolean } = {}): { added: number; updated: number; skipped: number }
// For each row: slug = slugify(productFr). If db has slug:
//   - existing entry with season → update months unless !force (count skipped)
//   - entry without season → set season + alias productEn if missing (updated)
// If absent: create { name: productFr, aliases: [productEn] (if different),
//   category: categoryEn, season: { months } } (added).
// Never touch other fields of existing entries.
```

**CLI wrapper** (bottom of the script): `node scripts/import-seasonality.ts`
— if `data/seasonality.csv` missing, `fetch` the CSV URL above and write it;
then load `data/ingredients.yaml`, merge (flag `--force`), save. Print
counts. Attribution comment at top: METRO France, CC-BY 4.0.

**Steps:** run it once; commit `data/seasonality.csv` + updated
`data/ingredients.yaml`.

**Tests (`test/seasonality.test.ts`)**: fixture CSV (3 rows: fruit all year,
vegetable jan-dec subset, empty product_fr row skipped) → parseMetroCsv;
mergeSeasons on a db with (a) no entry, (b) entry without season, (c) entry
with season + `force` false/true. Assert counts and field preservation.

**Commit:** `feat: METRO seasonality importer + seeded season data`.

---

## Task 4 — Gram wrapper (`src/gram.ts`)

```ts
export class GramMissingError extends Error {}   // ENOENT on spawn
export class GramError extends Error { constructor(msg: string, public stderr: string) {} }

export interface GramOptions { dbPath: string; bin?: string /* default 'gram' */ }

export function buildRecipeArgs(file: string, opts: GramOptions & { scale?: number }): string[]
// ['build', file, '--db', dbPath, ...(scale ? [`--scale=${scale}`] : [])]

export function shopArgs(files: string[], opts: GramOptions & { scale?: number }): string[]
// ['shop', ...files, '--db', dbPath, '--format', 'json', scale...]

export function checkArgs(files: string[], opts: GramOptions): string[]
// ['check', ...files, '--db', dbPath, '--format', 'json']

export function parseBuildOutput(stdout: string): RecipeSummary
// JSON.parse; map result.shopping_list → ingredients (id, name, qty, unit,
// normalizedMass); result.metrics.nutrition → nutrition (total, per100g,
// coverage); warnings; missingIngredients. Throw GramError on bad JSON.

export function parseShopOutput(stdout: string): ShopItem[]   // items → ShopItem (qtyDisplay = qty)
export function parseCheckOutput(stdout: string): CheckDiagnostic[]

export async function runGram(args: string[], opts: GramOptions): Promise<string>
// spawn bin, collect stdout/stderr; ENOENT → GramMissingError;
// non-zero exit → GramError(stderr). maxBuffer 64 MB.

export async function buildRecipe(file: string, opts: GramOptions): Promise<RecipeSummary>
export async function shopRecipes(files: string[], opts: GramOptions & { scale?: number }): Promise<ShopItem[]>
export async function checkRecipes(files: string[], opts: GramOptions): Promise<CheckDiagnostic[]>

export async function buildRecipeCached(file: string, opts: GramOptions & { cacheDir?: string /* default '.cache' */ }): Promise<RecipeSummary>
// cache key: sha256(file mtimeMs + file size + db mtimeMs + db size) →
// `.cache/build-<key>.json`. Read on hit; write on miss (mkdir recursive).
```

**Tests (`test/gram.test.ts`)** — no real gram needed:

- Fake binary: write `test/fixtures/fake-gram.sh` (`#!/bin/sh\ncat "$GRAM_FIXTURE"`
  style, or a node script) that prints a fixture file path given via env;
  pass `bin` option pointing at it. Simpler: test `parse*` + `*Args` as pure
  functions, and test `runGram` error mapping against `/nonexistent/bin`.
- Fixtures `test/fixtures/build-ratatouille.json`, `shop-week.json`,
  `check-out.json`: copy the exact shapes documented above (trim to a few
  ingredients). If `gram` is installed, regenerate from the sandbox commands
  in "Verified Gram CLI facts" instead of hand-writing.
- Cache test: fake `bin` script that appends a line to a counter file on each
  call; call `buildRecipeCached` twice; assert counter == 1; touch the recipe
  file; call again; counter == 2.
- ENOENT test: `bin: 'definitely-not-gram'` → rejects with `GramMissingError`.

**Commit:** `feat: gram CLI wrapper (build/shop/check, cache, error mapping)`.

---

## Task 5 — SQLite state (`src/db.ts`)

Schema (created idempotently on open):

```sql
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
```

Row presence = membership (a pantry row exists ⇔ ingredient is in pantry).

API (all `db` typed `Database` from `better-sqlite3`):

```ts
export const DEFAULT_SETTINGS = { seasonality: '1', locality: '0',
  store_gating: '1', default_servings: '2', slots_per_week: '7' };
export function openDb(path = 'local-food.db'): Database   // schema + seed defaults (INSERT OR IGNORE)
export function getSettings(db): Record<string, string>
export function setSetting(db, key, value): void
export function addPantry(db, slug) / removePantry(db, slug) / isPantry(db, slug): boolean
export function addStore(db, slug) / removeStore(db, slug) / isStore(db, slug): boolean
export function addDislike(db, kind, slug) / removeDislike(db, kind, slug) / listDislikes(db): { kind, slug }[]
export interface MenuRow { id: number; start_date: string; servings: number; seed: number; status: 'proposed'|'planned' }
export interface MenuSlotRow { position: number; recipe_slug: string | null; locked: boolean }
export function createMenu(db, { startDate, servings, seed }): number  // inserts 7 empty slots
export function getMenu(db, id): MenuRow | null
export function getSlots(db, menuId): MenuSlotRow[]   // ordered by position
export function setSlot(db, menuId, position, recipeSlug: string | null): void  // keeps locked flag
export function setSlotLocked(db, menuId, position, locked: boolean): void
export function confirmMenu(db, id): void   // status='planned'
export function getProposedMenu(db): MenuRow | null   // latest status='proposed'
export function getPlannedMenu(db): MenuRow | null    // latest status='planned'
export function nextMonday(from = new Date()): string // ISO date of the coming Monday
```

**Tests (`test/db.test.ts`)**: temp-file DB per test. Defaults seeded once
(open twice → no dup, values preserved after setSetting); pantry/store
add-remove-contains; dislike kinds enforced (invalid kind throws);
createMenu makes 7 slots, setSlot/setSlotLocked/confirmMenu/getPlannedMenu
flows; `nextMonday` from a known Wednesday → the Monday after it (compute
with UTC-safe date math; assert exact string).

**Commit:** `feat: sqlite state (settings, pantry, store, dislikes, menus)`.

---

## Task 6 — Planner: hard filters (`src/planner.ts`, part 1)

```ts
export interface PlannerContext {
  recipes: RecipeSummary[];
  ingredients: IngredientDb;
  month: number;                        // 1..12 (month of menu start_date)
  dislikedRecipes: Set<string>;
  dislikedIngredients: Set<string>;
  pantry: Set<string>;
  store: Set<string>;
  toggles: { seasonality: boolean; locality: boolean; storeGating: boolean };
}
export interface Eligibility { ok: boolean; reasons: string[] }
export function isEligible(recipe: RecipeSummary, ctx: PlannerContext): Eligibility
```

Rules (recipe fails if any applies); `reasons` are short strings for the UI:

- `disliked-recipe`: `recipe.slug ∈ dislikedRecipes`.
- `disliked-ingredient`: any `recipe.ingredients[].id` (normalized) ∈
  `dislikedIngredients`.
- `store-gating` (only if `toggles.storeGating`): every ingredient id ∈
  `store ∪ pantry`, else reason names the missing ids (max 3 + "…").
- `seasonality` (only if toggled): ingredient has `season.months` in the DB
  and `ctx.month ∉ months` → fail. Ingredient without `season` passes
  (assume year-round).
- `locality` (only if toggled): ingredient `origin === 'import'` → fail.
  Missing `origin` passes (neutral).

Slug normalization helper `normSlug(id)`: lowercase, `-`→`_`, trim. Apply on
both sides when comparing.

**Tests (`test/planner.test.ts`)**: one recipe with courgette/tomate/sel;
db entries with/without season+origin. Cases: pass-through when all toggles
off; dislike recipe; dislike ingredient (via alias-normalized id); store gate
fails on missing store+pantry id, passes when in pantry; seasonality fails in
wrong month, passes when ingredient has no season; locality fails on
`origin: 'import'`, passes when origin missing. Assert `ok` + reason content.

**Commit:** `feat: planner hard filters`.

---

## Task 7 — Planner: main ingredient, ranking, week proposal (`src/planner.ts`, part 2)

```ts
export function resolveMainIngredient(recipe: RecipeSummary, ingredients: IngredientDb): string | null
// 1. candidates = recipe ingredients whose DB entry has role:'main'
//    (normSlug match). If ≥1: pick the one with max normalizedMass (missing
//    mass = 0). 2. Else: ingredient with max normalizedMass overall.
//    3. Else null (no mass data at all → no variety pressure).

export function mulberry32(seed: number): () => number   // standard implementation

export interface RankOptions { rng: () => number; mainsInWeek: Map<string, number> }
export function rankCandidates(recipes: RecipeSummary[], ctx: PlannerContext, opts: RankOptions):
  { recipe: RecipeSummary; main: string | null; score: number }[]
// score = rng() * 0.25 - 0.3 * (mainsInWeek.get(main) ?? 0);  null main → no penalty.

export const DEFAULT_COOLDOWN = 3;
export function proposeWeek(recipes: RecipeSummary[], ctx: PlannerContext,
  opts: { seed: number; slots?: number; cooldown?: number }): string[]
// eligible = recipes.filter(isEligible).ok, ranked once with rng = mulberry32(seed).
// For each position i in 0..slots-1:
//   blocked = mains whose count in positions [max(0,i-cooldown), i) > 0
//   pick highest-score eligible whose main ∉ blocked;
//   if none, pick highest-score eligible overall (cooldown relaxes);
//   append slug (may repeat if nothing else), update mainsInWeek.
// Returns array of slugs, length = slots.
```

**Tests**: resolveMain prefers `role: main` over heavier non-main; falls back
to max mass; null when no mass. proposeWeek with 4 synthetic recipes sharing
mains: seed 1 vs seed 2 give different orders (both valid); cooldown respected
when alternatives exist; with 1 recipe it repeats 7×; deterministic: same seed
→ identical output. Rank score formula spot-check with fixed rng stub.

**Commit:** `feat: planner ranking + greedy week proposal`.

---

## Task 8 — Menu orchestration (`src/menu.ts`)

Glue between db, gram, planner. Used by both CLI and web.

```ts
export interface MenuDeps { dbPath?: string; recipesDir?: string /* 'recipes' */; db?: Database }
export function listRecipeFiles(recipesDir: string): string[]   // recipes/*.gram sorted, ignore '_template.gram' and dotfiles

export async function proposeMenu(opts: { startDate?: string; servings?: number; seed?: number; deps?: MenuDeps }): Promise<MenuRow>
// 1. load ingredients + compile all candidates via buildRecipeCached (Promise.all)
// 2. read dislikes/pantry/store/settings from db
// 3. month = month of startDate (default nextMonday())
// 4. proposeWeek(seed default = Date.now() % 2**31)
// 5. createMenu + setSlot each position; status 'proposed'. Return menu row.
// If zero eligible recipes: throw Error('no eligible recipes: ' + first reasons)

export async function rerollSlot(menuId: number, position: number, deps): Promise<string | null>
// refuses if slot locked (return null); new seed = old seed + 1 (persist);
// eligible = all passing filters except already-planned mains are NOT special;
// pick best candidate ≠ current slug when possible (rank with rng=mulberry32(newSeed),
// mainsInWeek from other slots).

export async function swapSlot(menuId, position, recipeSlug, deps): Promise<void>
// ignores locked (explicit user action); sets slot.

export async function confirmWeek(menuId: number, deps): Promise<MenuRow>
// confirmMenu; status planned.
```

**Tests (`test/menu.test.ts`)**: fake gram `bin` (fixture script printing a
build fixture per file — write `test/fixtures/fake-gram` node script: for
`build` print fixture keyed by file basename; for `shop` print shop fixture).
Temp dir with 3 recipe files + ingredients.yaml + temp db. Cases: proposeMenu
creates menu with 7 slots from eligible recipes; throws on all-filtered;
rerollSlot changes an unlocked slot and bumps seed, returns null on locked;
swapSlot overrides even when locked; confirmWeek flips status.

**Commit:** `feat: menu orchestration (propose/reroll/swap/confirm)`.

---

## Task 9 — Shopping list (`src/shopping.ts`)

```ts
export interface ShoppingRow extends ShopItem { storeStatus: 'ok' | 'missing' | 'unknown' }
export function buildShoppingList(items: ShopItem[],
  ctx: { pantry: Set<string>; store: Set<string>; ingredients: IngredientDb }): ShoppingRow[]
// drop items whose normSlug ∈ pantry (presence-based, entirely).
// storeStatus: store.has(normSlug) → 'ok';
//   else ingredients has normSlug → 'missing';
//   else → 'unknown' (no data about this ingredient at all).

export function renderShoppingMarkdown(rows: ShoppingRow[],
  meta: { menu: MenuRow; generatedAt?: string }): string
// '# Shopping list' + menu start_date + servings; grouped by category
// (alphabetical; uncategorized last under 'Autre'); each row:
// '- [ ] **{name}** — {qtyDisplay} {badge}' where badge:
// 'ok' → '✅ magasin', 'missing' → '⚠️ hors liste magasin', 'unknown' → '❓'.
// Sorted within category by name. Trailing '\n'.

export async function computeShoppingList(menuId: number, deps: MenuDeps): Promise<{ rows: ShoppingRow[]; markdown: string }>
// planned menu only (throw otherwise); files = slots' recipe files in
// recipesDir; gram shop files --scale menu.servings; subtract/annotate/render.
```

**Tests**: pantry subtraction (exact slugs, normalized); three badge states;
markdown grouping/sorting/badge text; `computeShoppingList` against fake gram
(fake shop fixture with 5 items, 2 in pantry) → 3 rows, correct scale passed
(fake gram asserts `--scale=2` in argv and fails otherwise).

**Commit:** `feat: shopping list (pantry subtraction, store badges, markdown)`.

---

## Task 10 — CLI (`src/cli.ts`)

Shebang `#!/usr/bin/env node`. No arg-parsing dep — hand-rolled
`parseArgs(process.argv.slice(2))` returning `{ command, flags }`.

Commands:

- `plan [--week YYYY-MM-DD] [--servings N] [--seed N] [--confirm]` →
  proposeMenu (+ confirmMenu if `--confirm`); print menu as Markdown
  (day name + recipe title + kcal/portion from `nutrition.total.calories /
  servings` — total is for the whole recipe at scale 1… note: build without
  scale ⇒ per-1-serving; multiply by menu.servings for the actual plate, or
  just display per-portion = total). Print: `## Lundi 5 janvier — Ratatouille
  (~418 kcal)`. Unknown flags → usage error, exit 2.
- `shop` → computeShoppingList from planned menu; print markdown.
- `check` → `checkRecipes` on all recipe files; print diagnostics grouped by
  file; exit 1 if any `severity: 'error'`.
- `import <url|file>` → spawn `gram import <url> --db data/ingredients.yaml`
  (inherits stdio); map GramMissingError → install hint.
- No command → usage. `GramMissingError` anywhere →
  "gram CLI introuvable — installez: npm install -g @gram-lang/cli", exit 3.

**Tests (`test/cli.test.ts`)**: `parseArgs` cases (flags with/without `=`,
unknown flag, missing value); `renderMenuMarkdown` (extract to an exported
pure function in `cli.ts` or `menu.ts` — put it in `menu.ts` and import).
Integration: run `node src/cli.ts plan --seed 42` via `execFile` against a
temp fixture project (cwd option) with fake gram on PATH… simpler: skip live
CLI runs in tests; test pure functions only, and add a manual smoke checklist
in the commit message.

**Commit:** `feat: localfood CLI (plan/shop/check/import)`.

---

## Task 11 — Web foundation + "This week" page (`src/web/`)

- `src/web/app.ts`: `export function createApp(deps: { dbPath?: string; recipesDir?: string }): Hono`
  — build all state fresh per request from `deps` (open db per request is fine
  at this scale; better-sqlite3 is sync). Static: serve `src/web/public/`
  (`htmx.min.js` — download from https://unpkg.com/htmx.org@2/dist/htmx.min.js
  and commit; note its license in README).
- `src/web/layout.ts`: `layout(title: string, body: string): string` — HTML
  shell, nav (This week / Shopping / Recipes / Pantry / Store / Dislikes /
  Settings), `<script src="/htmx.min.js">`, minimal CSS inline (system font,
  max-width 60rem).
- `src/web/index.ts`: `createApp` + `serve({ port: 3000 })` (node:http via
  Hono's `serve` from `hono` + `@hono/node-server` — **add dep
  `@hono/node-server`**).
- Routes (all POST return an HTMX fragment + re-render):
  - `GET /` → This week: planned menu if exists, else proposed, else empty
    state with "Propose a week" button.
  - `POST /menu/propose` → proposeMenu (seed random) → re-render.
  - `POST /menu/reroll` (form field `position`) → rerollSlot → re-render.
  - `POST /menu/lock` (field `position`) → toggle locked → re-render.
  - `POST /menu/swap` (fields `position`, `recipe`) → swapSlot → re-render.
  - `POST /menu/confirm` → confirmWeek → re-render (unlock editing).
  - Each slot row: day name, recipe title (or "—"), kcal, lock button (🔒/🔓),
    reroll button (↻, hidden when locked), `<select>` of eligible recipes +
    swap button.

**Tests (`test/web.test.ts`)**: `app.request('/', ...)` /
`app.request('/menu/propose', { method: 'POST' })` against temp fixture
project with fake gram (same harness as Task 8 — factor it into
`test/helpers.ts`: `makeFixtureProject()` returns temp dir with recipes,
ingredients.yaml, fake gram bin path). Assert: GET / 200 + contains "Propose";
POST propose → db has proposed menu with 7 slots; reroll/lock/confirm flows;
locked slot reroll returns unchanged html.

**Commit:** `feat: web app skeleton + this-week page (propose/reroll/lock/swap/confirm)`.

---

## Task 12 — Shopping page

`GET /shopping` → computeShoppingList(planned menu); if none planned → link
back to This week. Render category-grouped list with badges + `<button
hx-post>` "Copy as Markdown"? Clipboard needs JS — instead: `<textarea>`
hidden toggle showing the markdown, or simplest: a `<pre>` block with the
markdown + note "select & copy". Decision: render both the HTML list and a
collapsed `<details>` containing the raw markdown.

**Tests**: GET /shopping without planned menu → hint; with planned menu →
rows, badges, pantry items absent, `<details>` contains `- [ ]`.

**Commit:** `feat: shopping page`.

---

## Task 13 — Recipes pages

- `GET /recipes` → table: title, file, compile status (`gram check`
  diagnostics count, errors red), kcal/portion (build nutrition total ÷ 1 —
  recipes are 1-serving), eligibility badges for **next Monday**: in season?
  local? store-ok? (run `isEligible` with a context built from toggles).
  Row links to detail.
- `GET /recipes/:slug` → title, macros per portion (total + per100g +
  coverage), ingredients table (qty, unit, mass if any, category, origin,
  season months), warnings, steps rendered as plain text from
  `sections[].steps[].content` (strings + usage tokens → `@name{qty unit}`).
  Detail needs the full build JSON — extend `buildRecipeCached` to also cache
  the raw `result` under `.cache/raw-<key>.json` and export
  `getRawRecipe(file, opts)` in `gram.ts`.

**Tests**: list page shows a recipe with error badge (fake gram check
fixture with an error diagnostic); detail page contains title, macro numbers,
step text with `@tomate{2}`-style tokens.

**Commit:** `feat: recipes list + detail pages`.

---

## Task 14 — Pantry / Store / Dislikes pages

- `GET /pantry`, `POST /pantry/add` (free text → `findIngredientByAlias` or
  `slugify` → `addPantry`; if slug not in ingredients.yaml, `addIngredient`
  with just `{ name }` and save YAML), `POST /pantry/remove`. List shows all
  known ingredients with checkbox state (form per row, `hx-post` toggle).
- `GET /store` same + `POST /store/bulk` (textarea, one line per ingredient →
  add all).
- `GET /dislikes` two sections (recipes / ingredients), add via free text
  (recipe add validates the slug exists in recipes/), remove buttons.
- All mutations re-render the page (HTMX `hx-post` + target swap).

**Tests**: pantry add of unknown text creates YAML entry + db row; remove
deletes row (YAML entry stays); bulk store paste adds 3; dislike recipe with
unknown slug → error message, no row.

**Commit:** `feat: pantry, store, dislikes pages`.

---

## Task 15 — Settings page

`GET /settings` (form: checkboxes seasonality/locality/store_gating, number
inputs default_servings/slots_per_week) + `POST /settings` → setSetting each
present field → re-render with "saved" note. proposeMenu must read
`default_servings`/`slots_per_week` when args omitted (wire in Task 8's
proposeMenu: read settings first, args override).

**Tests**: POST settings persists; proposeMenu picks up default_servings=4
from settings when no arg.

**Commit:** `feat: settings page + defaults wiring`.

---

## Task 16 — README + recipe template

- `recipes/_template.gram`: front-matter title, one section, comment header
  stating the **1-serving convention** and that `role: main` ingredients drive
  variety/cooldown.
- `README.md`: what it is; install (Node ≥23.6, `npm install`,
  `npm install -g @gram-lang/cli`, `npm link`); first run
  (`node scripts/import-seasonality.ts`, write recipes, `localfood plan
  --confirm`, `localfood shop`); web (`npm start`); CLI reference; data notes
  (ingredients.yaml machine-managed, METRO attribution CC-BY 4.0, htmx
  license, Gram GPL-3.0 process-boundary note); test command.

**Commit:** `docs: README + recipe template`.

---

## Done criteria

- `npm test` green (all suites).
- `node scripts/import-seasonality.ts` runs clean on a fresh clone (CSV
  already committed — no network needed).
- End-to-end manual smoke: propose → confirm → `localfood shop` prints a
  markdown list with pantry items removed and badges; web UI does the same.
