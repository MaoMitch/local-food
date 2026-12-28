import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMetroCsv, mergeSeasons } from '../scripts/import-seasonality.ts';
import type { IngredientDb } from '../src/types.ts';

// 3 rows: fruit all year, vegetable with a jan-dec subset, and an empty
// product_fr row that must be skipped. Includes a quoted field with a comma.
const FIXTURE_CSV = [
  'product_id,category_fr,category_en,type_fr,type_en,product_fr,product_en,scientific_name,month_count,recommended_months_en,jan,feb,mar,apr,may,jun,jul,aug,sep,oct,nov,dec,summary_fr,summary_en,source',
  'METRO-SAISON-001,"Fruits & légumes",Fruits & vegetables,Fruit,Fruit,Pomme,Apple,Malus domestica,12,all,1,1,1,1,1,1,1,1,1,1,1,1,"Résumé, with comma","Quoted, with a comma",METRO France',
  'METRO-SAISON-002,Fruits & légumes,Fruits & vegetables,Légume,Vegetable,Artichaut,Artichoke,Cynara cardunculus,8,spring and autumn,0,1,1,1,1,1,0,0,1,1,1,0,"Résumé","Spring and autumn",METRO France',
  'METRO-SAISON-003,Fruits & légumes,Fruits & vegetables,Fruit,Fruit,,Pear,Pyrus communis,12,all,1,1,1,1,1,1,1,1,1,1,1,1,"Résumé","All year",METRO France',
  '',
].join('\n');

test('parseMetroCsv: months from jan..dec columns, skips empty product_fr', () => {
  const rows = parseMetroCsv(FIXTURE_CSV);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    productFr: 'Pomme',
    productEn: 'Apple',
    categoryEn: 'Fruits & vegetables',
    months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  });
  assert.deepEqual(rows[1], {
    productFr: 'Artichaut',
    productEn: 'Artichoke',
    categoryEn: 'Fruits & vegetables',
    months: [2, 3, 4, 5, 6, 9, 10, 11],
  });
});

test('parseMetroCsv: missing column is an error', () => {
  assert.throws(() => parseMetroCsv('product_fr,product_en\nPomme,Apple\n'), /missing column/);
});

test('mergeSeasons: absent slug is created with name/aliases/category/season', () => {
  const db: IngredientDb = {};
  const stats = mergeSeasons(db, parseMetroCsv(FIXTURE_CSV));
  assert.deepEqual(stats, { added: 2, updated: 0, skipped: 0 });
  assert.deepEqual(db.pomme, {
    name: 'Pomme',
    season: { months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
    category: 'Fruits & vegetables',
    aliases: ['Apple'],
  });
  assert.equal(db.poire, undefined); // empty product_fr row never reaches the merge
});

test('mergeSeasons: existing entry without season gets season + English alias, fields preserved', () => {
  const db: IngredientDb = {
    artichaut: { name: 'Artichaut', category: 'Légumes', nutrition: { calories: 47, protein: 3.3, carbs: 4.5, fat: 0.2 } },
  };
  const stats = mergeSeasons(db, parseMetroCsv(FIXTURE_CSV));
  assert.deepEqual(stats, { added: 1, updated: 1, skipped: 0 });
  assert.deepEqual(db.artichaut, {
    name: 'Artichaut',
    category: 'Légumes',
    nutrition: { calories: 47, protein: 3.3, carbs: 4.5, fat: 0.2 },
    aliases: ['Artichoke'],
    season: { months: [2, 3, 4, 5, 6, 9, 10, 11] },
  });
});

test('mergeSeasons: existing alias for productEn is not duplicated', () => {
  const db: IngredientDb = { artichaut: { name: 'Artichaut', aliases: ['artichoke'] } };
  const stats = mergeSeasons(db, parseMetroCsv(FIXTURE_CSV));
  assert.deepEqual(stats, { added: 1, updated: 1, skipped: 0 });
  assert.deepEqual(db.artichaut.aliases, ['artichoke']);
});

test('mergeSeasons: entry with season is skipped unless force', () => {
  const db: IngredientDb = {
    pomme: { name: 'Pomme', season: { months: [9, 10, 11] }, origin: 'fr' },
  };
  const rows = parseMetroCsv(FIXTURE_CSV);

  const gentle = mergeSeasons(db, rows);
  assert.deepEqual(gentle, { added: 1, updated: 0, skipped: 1 });
  assert.deepEqual(db.pomme.season, { months: [9, 10, 11] }); // untouched

  const forced = mergeSeasons(db, rows, { force: true });
  // artichaut was added (with a season) by the gentle run, so the forced run
  // updates both pomme and artichaut instead of adding anything.
  assert.deepEqual(forced, { added: 0, updated: 2, skipped: 0 });
  assert.deepEqual(db.pomme, {
    name: 'Pomme',
    season: { months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
    origin: 'fr', // other fields preserved; months-only update adds no alias
  });
});
