// Pure-function tests for the CLI layer: parseArgs (src/cli.ts) and
// renderMenuMarkdown (src/menu.ts). No live CLI spawns, no db, no gram —
// integration behavior is covered by the manual smoke checklist in the commit.

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs, UsageError } from '../src/cli.ts';
import { renderMenuMarkdown } from '../src/menu.ts';

test('parseArgs: bare command, no flags', () => {
  assert.deepEqual(parseArgs(['plan']), { command: 'plan', flags: {}, positionals: [] });
  assert.deepEqual(parseArgs([]), { command: null, flags: {}, positionals: [] });
});

test('parseArgs: --flag value and --flag=value', () => {
  const a = parseArgs(['plan', '--week', '2026-01-05', '--seed', '42']);
  assert.equal(a.command, 'plan');
  assert.equal(a.flags.week, '2026-01-05');
  assert.equal(a.flags.seed, '42');

  const b = parseArgs(['plan', '--week=2026-01-05', '--servings=4']);
  assert.equal(b.flags.week, '2026-01-05');
  assert.equal(b.flags.servings, '4');
});

test('parseArgs: --confirm is a boolean flag', () => {
  const { flags } = parseArgs(['plan', '--confirm']);
  assert.equal(flags.confirm, true);
  assert.throws(() => parseArgs(['plan', '--confirm=yes']), UsageError);
});

test('parseArgs: unknown flags throw UsageError', () => {
  assert.throws(() => parseArgs(['plan', '--nope']), { name: 'UsageError' });
  assert.throws(() => parseArgs(['plan', '--nope=1']), { name: 'UsageError' });
  assert.throws(() => parseArgs(['shop', '-x']), { name: 'UsageError' });
});

test('parseArgs: missing value throws UsageError', () => {
  assert.throws(() => parseArgs(['plan', '--week']), { name: 'UsageError' });
  // A following flag is not a value either.
  assert.throws(() => parseArgs(['plan', '--week', '--seed', '3']), { name: 'UsageError' });
});

test('parseArgs: import keeps its positional operand', () => {
  const { command, flags, positionals } = parseArgs(['import', 'https://example.com/x']);
  assert.equal(command, 'import');
  assert.deepEqual(flags, {});
  assert.deepEqual(positionals, ['https://example.com/x']);
});

const MENU = { start_date: '2026-01-05', servings: 2 };

test('renderMenuMarkdown: French day/date headers with kcal lines', () => {
  const md = renderMenuMarkdown(MENU, [
    { position: 0, recipe_slug: 'ratatouille' },
    { position: 6, recipe_slug: 'pasta' },
  ], {
    ratatouille: { title: 'Ratatouille', kcal: 418 },
    pasta: { title: 'Pasta', kcal: 350.4 },
  });
  assert.equal(
    md,
    [
      '# Menu — semaine du Lundi 5 janvier (2 parts)',
      '',
      '## Lundi 5 janvier — Ratatouille',
      '(~418 kcal)',
      '',
      '## Dimanche 11 janvier — Pasta',
      '(~350 kcal)',
      '',
    ].join('\n'),
  );
});

test('renderMenuMarkdown: slots without kcal data omit the line', () => {
  const md = renderMenuMarkdown(MENU, [{ position: 0, recipe_slug: 'carrot-stew' }], {
    'carrot-stew': { title: 'Carrot stew' }, // no nutrition in the build output
  });
  assert.equal(
    md,
    [
      '# Menu — semaine du Lundi 5 janvier (2 parts)',
      '',
      '## Lundi 5 janvier — Carrot stew',
      '',
    ].join('\n'),
  );
});

test('renderMenuMarkdown: empty slot renders a placeholder, no kcal', () => {
  const md = renderMenuMarkdown(MENU, [{ position: 3, recipe_slug: null }], {});
  assert.equal(
    md,
    [
      '# Menu — semaine du Lundi 5 janvier (2 parts)',
      '',
      '## Jeudi 8 janvier — (pas de recette)',
      '',
    ].join('\n'),
  );
});

test('renderMenuMarkdown: slots render in position order even if unsorted', () => {
  const md = renderMenuMarkdown(MENU, [
    { position: 1, recipe_slug: null },
    { position: 0, recipe_slug: null },
  ], {});
  const lines = md.trimEnd().split('\n');
  assert.match(lines[2]!, /^## Lundi/);
  assert.match(lines[4]!, /^## Mardi/);
});
