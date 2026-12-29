# local-food

Weekly menu planner and shopping list for a local, seasonal diet. Recipes are
plain [Gram](https://gram-lang.org) `.gram` files in `recipes/`; the app
compiles them with the `gram` CLI, proposes a week (seasonality, variety,
dislikes, pantry/store), and aggregates a shopping list. TypeScript runs
directly on Node — no build step, no bundler. State lives in SQLite
(`local-food.db`), recipes stay as files in git.

## Install

Requires Node **≥ 23.6** (runs `.ts` files natively via type-stripping).

```bash
npm install                    # app dependencies (better-sqlite3 needs a C++ toolchain)
npm install -g @gram-lang/cli  # the gram CLI (v1.7.2 verified); the app exits with a hint if missing
npm link                       # puts `localfood` on your PATH
```

## First run

```bash
node scripts/import-seasonality.ts   # import METRO seasonality data into data/ingredients.yaml
mkdir -p recipes                     # write recipes as .gram files (start from recipes/_template.gram)
localfood plan --confirm             # propose a week and store it as planned
localfood shop                       # shopping list for the confirmed menu
```

Recipes are written for **one serving**: `localfood plan --servings N` records
the menu size, and `localfood shop` scales the quantities to it automatically
when it builds the shopping list. Ingredients marked `role: main` in the hub
drive variety and a 3-day cooldown (see the template).

## Web UI

```bash
npm start   # → http://localhost:3000
```

Server-rendered pages with htmx; same menu/shopping-list data as the CLI.

## CLI

```
localfood <command> [options]

Commands:
  plan [--week YYYY-MM-DD] [--servings N] [--seed N] [--confirm]
       Propose the week's menu (--confirm stores it as 'planned')
  shop                           Shopping list for the confirmed menu
  check                          Gram diagnostics on all recipes
  import <url|file>              Import an ingredient via gram

Exit codes: 0 success, 1 failure, 2 usage error, 3 gram not found.
```

Both `--flag value` and `--flag=value` forms work; `--confirm` is the only
boolean flag. `localfood shop` requires a confirmed menu (run
`localfood plan --confirm` first).

## Data notes

- `data/ingredients.yaml` is the ingredient hub, **machine-managed**: it is
  updated by `scripts/import-seasonality.ts` and `localfood import`, not by
  hand. The app always passes it to gram via `--db`.
- Seasonality data: METRO France, "L'Agenda des Chefs" seasonal products
  calendar (fruits/légumes, poissons, fromages), published on
  [data.gouv.fr](https://www.data.gouv.fr/fr/datasets/calendrier-des-produits-de-saison-pour-les-chefs-fruits-et-legumes-poissons-fromages/)
  under **CC-BY 4.0**. The CSV is fetched once to `data/seasonality.csv`
  (committed) and merged into the hub.
- `data/cookigram-ingredients.yaml` is a verbatim copy of CookiGram's
  ingredient database (MIT License, © Pierre Cousin), committed for
  reproducibility. `scripts/merge-cookigram-ingredients.ts` merges it into
  the hub (idempotent): new entries are normalized to the canonical French
  category set, overlapping slugs keep our fields and absorb aliases and
  nutrition only.
- The Gram CLI is **GPL-3.0-or-later**. This project invokes it as a separate
  subprocess (`gram build`/`check`/`shop`/`import`); it never links or embeds
  Gram code, and consumes only its JSON output — a process boundary.

## Tests

```bash
npm test   # typecheck (tsc --noEmit) then node --test; no real gram needed
           # (fake-gram fixtures); npm run typecheck runs the check alone
```

## Credits

- [CookiGram](https://github.com/CookiGram/cookigram) ingredient DB — MIT License, © Pierre Cousin. 411 ingredients merged into `data/ingredients.yaml` (verbatim copy kept at `data/cookigram-ingredients.yaml`).
- [htmx](https://htmx.org) v2 — MIT License, © the htmx.org project. Bundled unmodified at `src/web/public/htmx.min.js` (source: https://unpkg.com/htmx.org@2/dist/htmx.min.js).
