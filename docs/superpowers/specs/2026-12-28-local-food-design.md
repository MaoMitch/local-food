# local-food — Design

Date: 2026-12-28
Status: approved (builder check resolved 2026-12-28)

## Goal

A personal, local-first app that proposes a weekly menu from a set of Gram
recipes and generates the shopping list for it. Recipes are plain `.gram`
files (https://gram-lang.org/) — the source of truth — and custom recipes can
be imported. The app knows what's in season, what's local, what the user
already has, what the local store carries, and what the user dislikes.

Personal use only for the start; expected to stay local for a long time (no
accounts, no multi-user).

## Non-goals (for now)

- Multi-user / accounts / sync.
- Region configuration (seasonality is hardcoded to metropolitan France;
  south-of-France adjustment is future work).
- Macro-based menu optimization (macros are displayed, not optimized).
- Partial pantry quantities (presence-based subtraction only).
- Lunch slots (dinner-only weeks first; lunches optional later).

## Approach

**Gram as an external compiler, own model downstream.** Recipes live as
`.gram` files. The app shells out to the Gram CLI (`@gram-lang/cli`, requires
Node ≥22 or Bun, installed globally) with `--format json` and owns everything
afterwards: its own SQLite state, filtering, menu proposal, and shopping list.
No code imports Gram — the GPL-3.0 boundary stays a process boundary. If the
`gram` binary is missing, the app tells the user to install it.

Division of labor:

- **Gram owns**: recipe parsing, quantity standardization, per-recipe nutrition
  (`gram build`, JSON on stdout by default), cross-recipe aggregation
  (`gram shop --format json`), validation (`gram check`), import
  (`gram import`, AI-assisted, optional BYOK).
- **The app owns**: seasonality/locality data, pantry, store whitelist,
  dislikes, menu proposal, final shopping list.

**Ingredient DB access:** the app always passes `--db data/ingredients.yaml`
(and sets `database:` in `.gram/config.yaml` to the same path). No `gram db
merge`, no merged copy — one file, zero staleness.

**Servings convention:** recipes are written for **1 serving**. `--scale
<servings>` is then exactly correct, and macros-per-portion follow. The
convention is documented in the recipe template and README.

## Architecture & stack

TypeScript on Node/Bun (one runtime as the Gram CLI). SQLite for mutable
state; recipes stay as plain files in git. Web UI is server-rendered HTMX —
no bundler, no SPA.

```
local-food/
├── recipes/            # .gram files — source of truth (user's + imports)
├── data/
│   ├── ingredients.yaml    # ingredient DB (app + Gram, single source of truth)
│   └── seasonality.csv     # imported from data.gouv.fr (METRO calendar)
├── src/
│   ├── gram.ts         # thin wrapper: shell out to gram build/shop/suggest/check
│   ├── db.ts           # SQLite (better-sqlite3)
│   ├── planner.ts      # weekly menu proposal logic
│   ├── shopping.ts     # shopping list logic
│   ├── cli.ts          # localfood plan/shop/import/check
│   └── web/            # localhost web UI (Hono + HTMX)
└── package.json        # bin: localfood; deps: hono, better-sqlite3; gram CLI = peer (global)
```

## Data model

Two layers: Gram's YAML DB (recipe-facing) + SQLite (app state).

### `data/ingredients.yaml` — ingredient hub

One entry per ingredient, keyed by a stable slug (`tomate`, `courgette`):

- aliases (fr/en synonyms — Gram uses these for aggregation)
- category, tags
- nutrition per 100g, density, unit_weight (best-effort; `gram db enrich` can
  help later)
- **app extensions**: `origin` (local/fr/import), `season: { months: [...] }`
  for produce — seeded from the METRO calendar CSV (data.gouv.fr,
  "Calendrier des produits de saison pour les chefs") by an import script,
  hand-editable afterwards; `role: main` marking ingredients that count as a
  recipe's "main" (proteins, star veggies — optional, see below).

Gram ignores unknown fields, so seasonality/origin/role live in the same
file. One source of truth, no duplication: the app always points Gram at this
file via `--db` / `database:` config — no merge, no copy.

**"Main" ingredient** (used by the planner's variety penalty and cooldown):
an ingredient tagged `role: main` in the recipe, falling back to the
heaviest ingredient by mass when none is tagged.

### SQLite (`local-food.db`) — mutable app state

| table | purpose |
|---|---|
| `menus` | a planned week: id, start_date, servings, seed, status (proposed/planned) |
| `menu_slots` | meal per day/slot (dinner), recipe slug, position |
| `pantry` | ingredient slug + presence flag |
| `store_stock` | ingredient slug + in/out (what the local store carries) |
| `dislikes` | recipe slug **or** ingredient slug (both opt-out types) |
| `settings` | KV: filter toggles, default servings, meal slots per week |

Filter toggles (seasonality, locality, store-gating) live in `settings`.
Region is not configurable at start.

**Keying rule:** everything joins on the ingredient slug in
`ingredients.yaml`. Unknown ingredients flagged by `gram check` get added via
a form in the web UI (appends to the YAML).

## Weekly menu proposal

Pipeline: candidates → hard filters → ranking → slot filling → user curates.

1. **Candidates**: all `recipes/*.gram`, compiled via `gram build` (JSON on
   stdout by default; cached; recompiled when files change).
2. **Hard filters** (recipe is out if it fails any):
   - **Dislikes**: recipe opted out, or contains an opted-out ingredient.
   - **Store whitelist** (toggle, default **on**): every ingredient must be in
     `store_stock` or `pantry`.
   - **Seasonality** (toggle, default **on**): no ingredient out of season.
   - **Locality** (toggle, default **off**): no ingredient flagged non-local.
3. **Ranking** (soft): variety penalty for repeating a "main" ingredient
   (definition above) across the week + seeded randomness so re-rolls differ.
   Macros are displayed, not optimized.
4. **Slot filling**: user defines meals per week (default: 7 dinners). Greedy
   fill per slot — best-ranked candidate whose main ingredient hasn't appeared
   in the last N days (cooldown, default 3). User curates in the UI: lock a
   meal, reroll a single slot, or swap manually from the eligible list.
   "Confirm week" moves the menu to *planned*, unlocking the shopping list.
5. **Portions**: `servings` per menu (default 2), passed to Gram as
   `--scale`.

## Shopping list

One direction: planned menu → Gram aggregation → app filters → list. Never
stored; always recomputed from current state.

1. **Aggregate**: `gram shop <week's recipe files> --scale <servings> --format
   json`. Gram merges synonyms, converts units, groups by category, and keeps
   ranges/unmeasured items structured (`amount`/`unit`/`parts`/`unresolved`).
2. **Subtract pantry**: ingredients present in `pantry` are removed entirely
   (presence-based).
3. **Annotate store status**: ✅ in `store_stock`, ⚠️ not in store list (shown
   but flagged), ❓ no store data. Nothing is silently dropped — the store
   list gates *proposals*, not the list's honesty.
4. **Output**: web page grouped by category with badges + "copy as Markdown";
   CLI prints the same Markdown.
5. Editing the menu or pantry/store lists invalidates the list (recomputed).

## UI

### Web (localhost, Hono + HTMX, server-rendered)

| page | what it does |
|---|---|
| **This week** | planned menu by day/slot; lock / reroll / swap; propose week; confirm week |
| **Shopping** | list from above, category-grouped, badges, copy-as-Markdown |
| **Recipes** | list with compile status (`gram check`), macros per portion, eligibility badges (in season? local? store-ok?); detail rendered from Gram's JSON |
| **Pantry** | toggle ingredients in/out; free-text add (slug created, appended to YAML) |
| **Store** | toggle in/out; free-text add; bulk paste mode (one ingredient per line) |
| **Dislikes** | opted-out recipes, opted-out ingredients |
| **Settings** | toggles (seasonality, locality, store-gating), default servings, meal slots per week |

Everything is a form POST + re-render; HTMX swaps fragments.

### CLI (`bin: localfood`)

- `localfood plan [--week YYYY-MM-DD] [--servings N]` → proposed week as
  Markdown; `--confirm` writes to DB.
- `localfood shop` → shopping list Markdown from the confirmed week.
- `localfood import <url|file>` → wraps `gram import` (optional, BYOK).
- `localfood check` → wraps `gram check`; reports unknown ingredients, offers
  to add them.

Web and CLI share `planner.ts`/`shopping.ts`; the CLI is a thin print layer.

## Data sources

- **Seasonality**: data.gouv.fr "Calendrier des produits de saison pour les
  chefs" (METRO France) — open data, monthly, metropolitan France, CSV/JSON.
  Imported into `ingredients.yaml` season fields by a script.
- **Recipes**: user-authored `.gram` files + `gram import` (Schema.org/JSON-LD
  URLs, YouTube, AI-assisted BYOK). Optionally unitools-recipes (501 recipes,
  CC BY-SA 4.0) as a starting seed — conversion to `.gram` needed.
- **Nutrition**: Gram's ingredient DB (per 100g), best-effort; can be enriched
  later (`gram db enrich`, Open Food Facts/CIQUAL as future reference).

## License notes

Gram is GPL-3.0. Used only as a subprocess — no linking, no vendoring. Fine
for personal local use regardless.

## Open questions / future work

- South-of-France seasonality adjustment (region config deferred by design).
- Lunch slots.
- Partial pantry quantities ("low on" section).
- Macro tracking over time.
- unitools-recipes seed conversion.
