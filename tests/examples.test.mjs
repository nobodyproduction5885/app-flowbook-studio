import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { parseDelimited } from '../web/core/csv.js';
import { parseProject } from '../web/core/workbook.js';

test('packaged recurring-report fixtures demonstrate deletion, insertion and reorder', async () => {
  const v1 = parseDelimited(await readFile(new URL('../examples/ap-aging-v1.csv', import.meta.url), 'utf8'));
  const v2 = parseDelimited(await readFile(new URL('../examples/ap-aging-v2.csv', import.meta.url), 'utf8'));
  assert.equal(v1.rows.length, 24);
  assert.equal(v2.rows.length, 24);
  assert.ok(v1.rows.some((row) => row.invoice_id === 'INV-24001'));
  assert.ok(!v2.rows.some((row) => row.invoice_id === 'INV-24001'));
  assert.ok(v2.rows.some((row) => row.invoice_id === 'INV-NEW-9001'));
  assert.notEqual(v1.rows[0].invoice_id, v2.rows[0].invoice_id);
});

test('packaged portable project and XLSX fixture are structurally valid', async () => {
  const projectText = await readFile(new URL('../examples/accounts-payable.flowbook.json', import.meta.url), 'utf8');
  const project = parseProject(projectText);
  assert.equal(project.kind, 'flowbook-project');
  assert.equal(project.formatVersion, 2);
  assert.equal(project.sources.length, 1);
  assert.equal(project.queries.length, 1);
  assert.ok(project.queries[0].currentSnapshotId);

  const xlsx = await readFile(new URL('../examples/ap-aging-sample.xlsx', import.meta.url));
  assert.equal(xlsx[0], 0x50);
  assert.equal(xlsx[1], 0x4b);
  assert.ok(xlsx.includes(Buffer.from('xl/workbook.xml')));
  assert.ok(xlsx.includes(Buffer.from('xl/worksheets/sheet1.xml')));
});

test('packaged folder fixture contains schema drift, an unsupported file, and a parse failure', async () => {
  const directory = new URL('../examples/monthly-batch/', import.meta.url);
  const files = await readdir(directory);
  assert.deepEqual(files.sort(), ['2026-07.csv', '2026-08.csv', 'README.md', 'broken.json']);
  const july = parseDelimited(await readFile(new URL('2026-07.csv', directory), 'utf8'));
  const august = parseDelimited(await readFile(new URL('2026-08.csv', directory), 'utf8'));
  const broken = await readFile(new URL('broken.json', directory), 'utf8');
  assert.equal(july.rows.length, 6);
  assert.equal(august.rows.length, 6);
  assert.ok(!july.columns.includes('review_code'));
  assert.ok(august.columns.includes('review_code'));
  assert.throws(() => JSON.parse(broken));
});

test('packaged native CSV fixture is deterministic and spans several bounded pages', async () => {
  const source = parseDelimited(
    await readFile(new URL('../examples/native-csv-large.csv', import.meta.url), 'utf8'),
  );
  assert.deepEqual(source.columns, [
    'record_id',
    'category',
    'amount',
    'active',
    'as_of_date',
    'notes',
  ]);
  assert.equal(source.rows.length, 120);
  assert.equal(source.rows[0].record_id, 'R-001');
  assert.equal(source.rows[119].record_id, 'R-120');
  assert.equal(source.rows[9].notes, null);
  assert.ok(source.rows.length > 25);
});
