// Seasonality data source: METRO France, "L'Agenda des Chefs" seasonal
// products calendar (fruits/légumes, poissons, fromages), published on
// data.gouv.fr under CC-BY 4.0:
// https://www.data.gouv.fr/fr/datasets/calendrier-des-produits-de-saison-pour-les-chefs-fruits-et-legumes-poissons-fromages/
//
// One-time fetch downloads the CSV to data/seasonality.csv (committed);
// thereafter the file is read locally. Per-month data is merged into
// data/ingredients.yaml via the ingredient hub.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { addIngredient, loadIngredients, saveIngredients, slugify } from '../src/ingredients.ts';
import type { IngredientDb, IngredientEntry } from '../src/types.ts';

const CSV_URL =
  'https://static.data.gouv.fr/resources/calendrier-des-produits-de-saison-pour-les-chefs-fruits-et-legumes-poissons-fromages/20261005-142106/metro-seasonal-products-calendar.csv';
const MONTH_COLUMNS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export interface MetroRow {
  productFr: string;
  productEn: string;
  categoryEn: string;
  months: number[];
}

/** Split one CSV line, honouring double quotes ("…" and "" escapes). No embedded newlines. */
function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

/** Parse the METRO seasonality CSV; rows with empty product_fr are skipped. */
export function parseMetroCsv(text: string): MetroRow[] {
  const lines = text
    .replace(/\r/g, '')
    .split('\n')
    .filter((line) => line.length > 0);
  if (lines.length === 0) return [];
  const header = splitCsvLine(lines[0]).map((name) => name.trim());
  const required = ['product_fr', 'product_en', 'category_en', ...MONTH_COLUMNS];
  const indices = required.map((name) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`Seasonality CSV is missing column "${name}"`);
    return i;
  });
  const [iFr, iEn, iCat] = indices;
  const monthCols = indices.slice(3);
  const rows: MetroRow[] = [];
  for (const line of lines.slice(1)) {
    const fields = splitCsvLine(line);
    const productFr = (fields[iFr] ?? '').trim();
    if (!productFr) continue;
    const months: number[] = [];
    monthCols.forEach((col, month) => {
      if ((fields[col] ?? '').trim() === '1') months.push(month + 1);
    });
    rows.push({
      productFr,
      productEn: (fields[iEn] ?? '').trim(),
      categoryEn: (fields[iCat] ?? '').trim(),
      months,
    });
  }
  return rows;
}

/**
 * Merge METRO season rows into the ingredient DB (mutates `db`).
 * - new slug → create entry with name/aliases/category/season
 * - existing entry without season → set season, add English alias if missing
 * - existing entry with season → update months only when `force` is set, else skip
 * Other fields of existing entries are never touched.
 */
export function mergeSeasons(
  db: IngredientDb,
  rows: MetroRow[],
  opts: { force?: boolean } = {},
): { added: number; updated: number; skipped: number } {
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const row of rows) {
    const slug = slugify(row.productFr);
    if (!slug) {
      skipped++;
      continue;
    }
    const existing = db[slug];
    if (!existing) {
      const entry: IngredientEntry = { name: row.productFr, season: { months: row.months } };
      if (row.categoryEn) entry.category = row.categoryEn;
      if (row.productEn && row.productEn !== row.productFr) entry.aliases = [row.productEn];
      addIngredient(db, slug, entry);
      added++;
      continue;
    }
    if (existing.season) {
      if (!opts.force) {
        skipped++;
        continue;
      }
      // Update months only; complete season object (hub merges are shallow).
      existing.season = { months: row.months };
      updated++;
      continue;
    }
    // Existing entry without season: set season + English alias if missing.
    if (row.productEn) {
      const aliases = existing.aliases ?? [];
      if (!aliases.some((alias) => alias.toLowerCase() === row.productEn.toLowerCase())) {
        existing.aliases = [...aliases, row.productEn];
      }
    }
    existing.season = { months: row.months };
    updated++;
  }
  return { added, updated, skipped };
}

async function main(): Promise<void> {
  const dataDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
  const csvPath = join(dataDir, 'seasonality.csv');
  const dbPath = join(dataDir, 'ingredients.yaml');
  if (!existsSync(csvPath)) {
    console.log(`Downloading METRO seasonality CSV → ${csvPath}`);
    const res = await fetch(CSV_URL);
    if (!res.ok) throw new Error(`CSV download failed: HTTP ${res.status} ${res.statusText}`);
    writeFileSync(csvPath, await res.text(), 'utf8');
  }
  const db = loadIngredients(dbPath);
  const rows = parseMetroCsv(readFileSync(csvPath, 'utf8'));
  const stats = mergeSeasons(db, rows, { force: process.argv.includes('--force') });
  saveIngredients(dbPath, db);
  console.log(
    `Seasonality import: ${stats.added} added, ${stats.updated} updated, ${stats.skipped} skipped (${rows.length} CSV rows).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
