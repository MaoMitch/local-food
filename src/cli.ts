#!/usr/bin/env node
// localfood CLI: plan / shop / check / import. Hand-rolled arg parsing (no
// dep), plain stdout Markdown, French diagnostics. Exit codes: 0 ok, 1
// command failure (check errors, no planned menu), 2 usage, 3 gram missing.

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getPlannedMenu, getSlots, openDb } from './db.ts';
import { buildRecipeCached, checkRecipes, GramMissingError } from './gram.ts';
import type { MenuDeps, MenuRecipeInfo } from './menu.ts';
import { confirmWeek, listRecipeFiles, proposeMenu, renderMenuMarkdown } from './menu.ts';
import { computeShoppingList } from './shopping.ts';
import type { CheckDiagnostic } from './types.ts';

const DEFAULT_HUB = 'data/ingredients.yaml';
const DEFAULT_RECIPES_DIR = 'recipes';

/** Exact hint printed whenever the gram binary cannot be found (exit 3). */
const GRAM_MISSING_HINT = 'gram CLI introuvable — installez: npm install -g @gram-lang/cli';

const USAGE = `Usage: localfood <command> [options]

Commandes:
  plan [--week YYYY-MM-DD] [--servings N] [--seed N] [--confirm]
       Propose le menu de la semaine (--confirm le passe en 'planned')
  shop                           Liste de courses du menu confirmé
  check                          Diagnostiques gram sur toutes les recettes
  import <url|file>              Importe un ingrédient via gram

Codes de sortie: 0 succès, 1 échec, 2 usage, 3 gram introuvable.`;

/** Thrown for bad usage (unknown flag, missing value, bad operand); exit 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

const BOOLEAN_FLAGS = new Set(['confirm']);
const VALUE_FLAGS = new Set(['week', 'servings', 'seed']);

/**
 * Parse `process.argv.slice(2)`: first bare token is the command, `--flag=value`
 * and `--flag value` both work; `--confirm` is the only boolean flag. Unknown
 * flags and missing values throw UsageError (never process.exit — tests call
 * this directly).
 */
export function parseArgs(argv: string[]): {
  command: string | null;
  flags: Record<string, string | boolean>;
  positionals: string[];
} {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  let command: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--') && arg.length > 2) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (BOOLEAN_FLAGS.has(name)) {
        if (eq !== -1) throw new UsageError(`--${name} ne prend pas de valeur`);
        flags[name] = true;
      } else if (VALUE_FLAGS.has(name)) {
        if (eq !== -1) {
          flags[name] = arg.slice(eq + 1);
          continue;
        }
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new UsageError(`valeur manquante pour --${name}`);
        }
        flags[name] = next;
        i++;
      } else {
        throw new UsageError(`option inconnue --${name}`);
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      throw new UsageError(`option inconnue ${arg}`);
    } else {
      if (command === null) command = arg;
      else positionals.push(arg);
    }
  }
  return { command, flags, positionals };
}

function intFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const raw = flags[name];
  if (typeof raw !== 'string') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new UsageError(`--${name} attend un entier`);
  return n;
}

async function cmdPlan(flags: Record<string, string | boolean>): Promise<number> {
  const week = typeof flags.week === 'string' ? flags.week : undefined;
  if (week !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(week)) {
    throw new UsageError('--week attend une date YYYY-MM-DD');
  }
  const servings = intFlag(flags, 'servings');
  if (servings !== undefined && servings < 1) throw new UsageError('--servings doit être ≥ 1');
  const seed = intFlag(flags, 'seed');

  const deps: MenuDeps = { dbPath: DEFAULT_HUB, recipesDir: DEFAULT_RECIPES_DIR };
  const db = openDb();
  try {
    const menu = await proposeMenu({ startDate: week, servings, seed, deps: { ...deps, db } });
    const finalMenu = flags.confirm ? await confirmWeek(menu.id, { ...deps, db }) : menu;
    const slots = getSlots(db, finalMenu.id);

    // Titles + kcal for the render. Build is cache-warm from proposeMenu.
    const slugs = [
      ...new Set(slots.map((s) => s.recipe_slug).filter((s): s is string => s !== null)),
    ];
    const recipes: Record<string, MenuRecipeInfo> = {};
    for (const slug of slugs) {
      const summary = await buildRecipeCached(join(DEFAULT_RECIPES_DIR, `${slug}.gram`), {
        dbPath: DEFAULT_HUB,
      });
      // kcal ruling: total.calories as-is (build without --scale ⇒ per portion).
      recipes[slug] = { title: summary.title, kcal: summary.nutrition?.total.calories };
    }
    process.stdout.write(renderMenuMarkdown(finalMenu, slots, recipes));
    return 0;
  } finally {
    db.close();
  }
}

async function cmdShop(): Promise<number> {
  const db = openDb();
  try {
    const menu = getPlannedMenu(db);
    if (menu === null) {
      process.stderr.write("Aucun menu confirmé — utilisez `localfood plan --confirm` d'abord.\n");
      return 1;
    }
    const { markdown } = await computeShoppingList(menu.id, { db });
    process.stdout.write(markdown);
    return 0;
  } finally {
    db.close();
  }
}

async function cmdCheck(): Promise<number> {
  let names: string[];
  try {
    names = listRecipeFiles(DEFAULT_RECIPES_DIR);
  } catch {
    process.stderr.write(`Répertoire « ${DEFAULT_RECIPES_DIR} » introuvable.\n`);
    return 1;
  }
  if (names.length === 0) {
    process.stdout.write('Aucune recette à vérifier.\n');
    return 0;
  }
  const files = names.map((name) => join(DEFAULT_RECIPES_DIR, name));
  const diagnostics = await checkRecipes(files, { dbPath: DEFAULT_HUB });

  const byFile = new Map<string, CheckDiagnostic[]>();
  for (const d of diagnostics) {
    const bucket = byFile.get(d.file);
    if (bucket === undefined) byFile.set(d.file, [d]);
    else bucket.push(d);
  }
  const lines: string[] = [];
  for (const [file, diags] of byFile) {
    lines.push(file);
    for (const d of diags) lines.push(`  [${d.severity}] ${d.code}: ${d.message}`);
    lines.push('');
  }
  if (diagnostics.length === 0) lines.push('Aucun diagnostic.');
  process.stdout.write(`${lines.join('\n')}\n`);
  return diagnostics.some((d) => d.severity === 'error') ? 1 : 0;
}

async function cmdImport(positionals: string[]): Promise<number> {
  const target = positionals[0];
  if (target === undefined) throw new UsageError('import attend une URL ou un fichier');
  return new Promise<number>((resolve, reject) => {
    // stdio inherited: gram drives its own prompts/progress.
    const child = spawn('gram', ['import', target, '--db', DEFAULT_HUB], { stdio: 'inherit' });
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') reject(new GramMissingError('gram'));
      else reject(err);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** Entry point: dispatch + error→exit-code mapping. Returns the exit code. */
export async function main(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`${err.message}\n\n${USAGE}\n`);
      return 2;
    }
    throw err;
  }
  const { command, flags, positionals } = parsed;
  try {
    switch (command) {
      case 'plan':
        return await cmdPlan(flags);
      case 'shop':
        return await cmdShop();
      case 'check':
        return await cmdCheck();
      case 'import':
        return await cmdImport(positionals);
      default:
        process.stderr.write(`${command === null ? 'Commande manquante.' : `Commande inconnue « ${command} ».`}\n\n${USAGE}\n`);
        return 2;
    }
  } catch (err) {
    if (err instanceof GramMissingError) {
      process.stderr.write(`${GRAM_MISSING_HINT}\n`);
      return 3;
    }
    if (err instanceof UsageError) {
      process.stderr.write(`${err.message}\n\n${USAGE}\n`);
      return 2;
    }
    process.stderr.write(`Erreur: ${(err as Error).message}\n`);
    return 1;
  }
}

// Only auto-run when executed directly (tests import parseArgs from this file).
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`Erreur: ${(err as Error).message}\n`);
      process.exitCode = 1;
    },
  );
}
