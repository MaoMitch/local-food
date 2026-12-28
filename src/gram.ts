// Thin wrapper around the global `gram` CLI (peer binary, not a dependency).
// Shells out to `gram build / shop / check`, maps their JSON to app types, and
// caches build output keyed on recipe + DB file stats.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CheckDiagnostic, IngredientUsage, RecipeSummary, ShopItem } from './types.ts';

/** Thrown when the `gram` binary cannot be found (spawn ENOENT). */
export class GramMissingError extends Error {
  constructor(bin: string) {
    super(
      `gram CLI not found (looked for "${bin}"); install it with: npm install -g @gram-lang/cli`,
    );
    this.name = 'GramMissingError';
  }
}

/** Thrown when gram exits non-zero or emits unusable output. `stderr` has the raw stderr. */
export class GramError extends Error {
  stderr: string;
  constructor(message: string, stderr: string) {
    super(message);
    this.name = 'GramError';
    this.stderr = stderr;
  }
}

export interface GramOptions {
  dbPath: string;
  bin?: string; // default 'gram'
}

/** `gram build <file> --db <db> [--scale=N]` — one file per call (glob → JSONL otherwise). */
export function buildRecipeArgs(file: string, opts: GramOptions & { scale?: number }): string[] {
  const args = ['build', file, '--db', opts.dbPath];
  if (opts.scale !== undefined) args.push(`--scale=${opts.scale}`);
  return args;
}

/** `gram shop <files...> --db <db> --format json [--scale N]` — aggregates across files. */
export function shopArgs(files: string[], opts: GramOptions & { scale?: number }): string[] {
  const args = ['shop', ...files, '--db', opts.dbPath, '--format', 'json'];
  if (opts.scale !== undefined) args.push('--scale', String(opts.scale));
  return args;
}

/** `gram check <files...> --db <db> --format json`. */
export function checkArgs(files: string[], opts: GramOptions): string[] {
  return ['check', ...files, '--db', opts.dbPath, '--format', 'json'];
}

/**
 * Parse one `gram build` JSON document into a RecipeSummary.
 * `file` is left empty — the caller (buildRecipe) knows the source path;
 * gram's JSON does not carry it. Throws GramError on bad JSON.
 */
export function parseBuildOutput(stdout: string): RecipeSummary {
  return parseBuildDoc(stdout).summary;
}

/**
 * Shared parse used by parseBuildOutput and buildRecipeCached: returns both
 * the compact summary and the raw `result` object (undefined when the doc
 * carries none), so the cache can store the detail-page payload alongside.
 */
function parseBuildDoc(
  stdout: string,
): { summary: RecipeSummary; raw: Record<string, unknown> | undefined } {
  let doc: {
    result?: Record<string, unknown> & {
      title?: string;
      slug?: string;
      shopping_list?: unknown[];
      warnings?: { code?: string; message?: string }[];
      metrics?: { nutrition?: Record<string, unknown> };
    };
    missingIngredients?: unknown;
  };
  try {
    doc = JSON.parse(stdout);
  } catch (err) {
    throw new GramError(`gram build: unparseable JSON output: ${(err as Error).message}`, '');
  }
  const result = doc.result ?? {};
  const shopping = Array.isArray(result.shopping_list) ? result.shopping_list : [];
  const ingredients: IngredientUsage[] = shopping.map((raw) => {
    const item = raw as Record<string, unknown>;
    const usage: IngredientUsage = {
      id: String(item.id ?? ''),
      name: String(item.name ?? ''),
    };
    if (typeof item.qty === 'number') usage.qty = item.qty;
    if (typeof item.unit === 'string') usage.unit = item.unit;
    if (typeof item.normalizedMass === 'number') usage.normalizedMass = item.normalizedMass;
    return usage;
  });
  const nutritionRaw = result.metrics?.nutrition;
  const summary: RecipeSummary = {
    slug: String(result.slug ?? ''),
    title: String(result.title ?? ''),
    file: '',
    ingredients,
    warnings: (result.warnings ?? []).map((w) => ({
      code: String(w.code ?? ''),
      message: String(w.message ?? ''),
    })),
    missingIngredients: Array.isArray(doc.missingIngredients)
      ? doc.missingIngredients.map(String)
      : [],
  };
  if (nutritionRaw != null && typeof nutritionRaw === 'object') {
    const n = nutritionRaw as Record<string, unknown>;
    summary.nutrition = {
      total: (n.total ?? {}) as Record<string, number>,
      ...(n.per100g != null ? { per100g: n.per100g as Record<string, number> } : {}),
      ...(n.coverage != null ? { coverage: n.coverage as number } : {}),
    };
  }
  return { summary, raw: doc.result };
}

/** Parse `gram shop --format json` output into ShopItems (`qtyDisplay` = gram's `qty`). */
export function parseShopOutput(stdout: string): ShopItem[] {
  let doc: { items?: unknown[] };
  try {
    doc = JSON.parse(stdout);
  } catch (err) {
    throw new GramError(`gram shop: unparseable JSON output: ${(err as Error).message}`, '');
  }
  const items = Array.isArray(doc.items) ? doc.items : [];
  return items.map((raw) => {
    const item = raw as Record<string, unknown>;
    const out: ShopItem = {
      id: String(item.id ?? ''),
      name: String(item.name ?? ''),
      qtyDisplay: String(item.qty ?? ''),
      isEstimate: item.isEstimate === true,
      recipes: Array.isArray(item.recipes) ? item.recipes.map(String) : [],
    };
    if (typeof item.amount === 'number') out.amount = item.amount;
    if (typeof item.unit === 'string') out.unit = item.unit;
    if (typeof item.category === 'string') out.category = item.category;
    return out;
  });
}

/** Parse `gram check --format json` output into diagnostics. */
export function parseCheckOutput(stdout: string): CheckDiagnostic[] {
  let doc: { diagnostics?: unknown[] };
  try {
    doc = JSON.parse(stdout);
  } catch (err) {
    throw new GramError(`gram check: unparseable JSON output: ${(err as Error).message}`, '');
  }
  const diagnostics = Array.isArray(doc.diagnostics) ? doc.diagnostics : [];
  return diagnostics.map((raw) => {
    const d = raw as Record<string, unknown>;
    return {
      file: String(d.file ?? ''),
      code: String(d.code ?? ''),
      severity: String(d.severity ?? ''),
      message: String(d.message ?? ''),
    };
  });
}

const MAX_BUFFER = 64 * 1024 * 1024; // 64 MB, same cap execFile would use.

/** Run the gram CLI, resolving with stdout. ENOENT → GramMissingError; non-zero exit → GramError. */
export function runGram(args: string[], opts: GramOptions): Promise<string> {
  const bin = opts.bin ?? 'gram';
  return new Promise<string>((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const fail = (err: Error): void => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk;
      if (stdout.length > MAX_BUFFER) {
        child.kill('SIGKILL');
        fail(new GramError('gram build output exceeded 64 MB', stderr));
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk;
      if (stderr.length > MAX_BUFFER) {
        child.kill('SIGKILL');
        fail(new GramError('gram stderr exceeded 64 MB', stderr));
      }
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') fail(new GramMissingError(bin));
      else fail(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        resolve(stdout);
      } else {
        fail(new GramError(`gram ${args[0] ?? ''} exited with code ${code}`, stderr));
      }
    });
  });
}

/** Compile one recipe file to a RecipeSummary (`file` filled in from the argument). */
export async function buildRecipe(file: string, opts: GramOptions): Promise<RecipeSummary> {
  const stdout = await runGram(buildRecipeArgs(file, opts), opts);
  const summary = parseBuildOutput(stdout);
  summary.file = file;
  return summary;
}

/** Aggregated shopping list across the given recipe files. */
export function shopRecipes(
  files: string[],
  opts: GramOptions & { scale?: number },
): Promise<ShopItem[]> {
  return runGram(shopArgs(files, opts), opts).then(parseShopOutput);
}

/** Validation diagnostics for the given recipe files. */
export function checkRecipes(
  files: string[],
  opts: GramOptions,
): Promise<CheckDiagnostic[]> {
  return runGram(checkArgs(files, opts), opts).then(parseCheckOutput);
}

/**
 * buildRecipe with an on-disk cache: key = sha256(file path + file
 * mtimeMs+size + db mtimeMs+size) → `<cacheDir>/build-<key>.json` (cacheDir
 * default '.cache'). The path is part of the key so two distinct recipe files
 * that happen to share stats (same size, same mtime — e.g. restored by tar or
 * written in one batch) never collide on a single cache entry.
 *
 * Two files share the key: the compact summary (`build-<key>.json`) and the
 * raw `result` object (`raw-<key>.json`, read by getRawRecipe for the recipe
 * detail page). `opts.force` skips the cache read and refreshes both.
 */
export async function buildRecipeCached(
  file: string,
  opts: GramOptions & { cacheDir?: string; force?: boolean },
): Promise<RecipeSummary> {
  const cacheDir = opts.cacheDir ?? '.cache';
  const key = await cacheKeyFor(file, opts.dbPath);
  const cacheFile = join(cacheDir, `build-${key}.json`);
  if (!opts.force) {
    try {
      const cached = await readFile(cacheFile, 'utf8');
      return JSON.parse(cached) as RecipeSummary;
    } catch {
      // Cache is advisory: any read/parse failure (ENOENT, truncated or corrupt
      // JSON from a non-atomic write) is a miss — rebuild below and overwrite.
    }
  }
  const stdout = await runGram(buildRecipeArgs(file, opts), opts);
  const { summary, raw } = parseBuildDoc(stdout);
  summary.file = file;
  await mkdir(cacheDir, { recursive: true });
  await writeFile(cacheFile, JSON.stringify(summary));
  if (raw !== undefined) {
    await writeFile(join(cacheDir, `raw-${key}.json`), JSON.stringify(raw));
  }
  return summary;
}

/** sha256 cache key: file path + file mtimeMs/size + db mtimeMs/size. */
async function cacheKeyFor(file: string, dbPath: string): Promise<string> {
  const [fileStat, dbStat] = await Promise.all([stat(file), stat(dbPath)]);
  return createHash('sha256')
    .update(`${file}:${fileStat.mtimeMs}:${fileStat.size}:${dbStat.mtimeMs}:${dbStat.size}`)
    .digest('hex');
}

/**
 * The full `result` object from `gram build` (title, metrics.nutrition,
 * shopping_list, sections, warnings …), served through the same cache as
 * buildRecipeCached. A miss (no raw sidecar — e.g. a cache written before
 * this existed) forces one rebuild; a build that still carries no `result`
 * throws a GramError the caller can surface.
 */
export async function getRawRecipe(
  file: string,
  opts: GramOptions & { cacheDir?: string },
): Promise<Record<string, unknown>> {
  const cacheDir = opts.cacheDir ?? '.cache';
  const key = await cacheKeyFor(file, opts.dbPath);
  const readRaw = async (): Promise<Record<string, unknown> | null> => {
    try {
      const raw = JSON.parse(await readFile(join(cacheDir, `raw-${key}.json`), 'utf8'));
      return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null;
    } catch {
      return null; // miss / corrupt → caller decides to rebuild
    }
  };
  let raw = await readRaw();
  if (raw === null) {
    await buildRecipeCached(file, { ...opts, force: true });
    raw = await readRaw();
  }
  if (raw === null) {
    throw new GramError(`gram build: aucun résultat exploitable pour ${file}.`, '');
  }
  return raw;
}
