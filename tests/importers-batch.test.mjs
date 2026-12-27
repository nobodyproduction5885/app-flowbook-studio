import test from 'node:test';
import assert from 'node:assert/strict';
import { BatchSourceError, parseSourceFiles } from '../web/core/importers.js';

function sourceFile(name, text, relativePath = name, type = 'text/csv') {
  const file = new File([text], name, { type });
  Object.defineProperty(file, 'webkitRelativePath', { value: relativePath });
  return file;
}

test('folder batch union preserves all columns and adds source lineage', async () => {
  const result = await parseSourceFiles([
    sourceFile('jan.csv', 'id,amount\nA,10\nB,20', 'reports/jan.csv'),
    sourceFile('feb.csv', 'id,memo\nC,ready', 'reports/feb.csv'),
  ], { schemaPolicy: 'union', includeSourceColumns: true });

  assert.equal(result.format, 'batch');
  assert.equal(result.batch.fileCount, 2);
  assert.equal(result.batch.parsedFileCount, 2);
  assert.equal(result.batch.hasSchemaDrift, true);
  assert.deepEqual(result.columns.slice(0, 3), ['id', 'amount', 'memo']);
  assert.equal(result.rows.length, 3);
  assert.equal(result.rows[2].amount, null);
  assert.equal(result.rows[0].memo, null);
  assert.equal(result.rows[2][result.batch.provenanceColumns.file], 'feb.csv');
  assert.equal(result.rows[2][result.batch.provenanceColumns.path], 'reports/feb.csv');
  assert.equal(result.rows[2][result.batch.provenanceColumns.row], 2);
  assert.equal(result.parts.length, 2);
  assert.ok(result.parts.every((part) => part.fingerprint));
});

test('folder batch strict policy rejects schema drift with structured diagnostics', async () => {
  await assert.rejects(
    () => parseSourceFiles([
      sourceFile('one.csv', 'id,amount\nA,10'),
      sourceFile('two.csv', 'id,total\nB,20'),
    ], { schemaPolicy: 'strict' }),
    (error) => {
      assert.ok(error instanceof BatchSourceError);
      assert.match(error.message, /strict batch schema validation rejected 1 file/i);
      assert.equal(error.details.schemaRejectedFiles.length, 1);
      assert.deepEqual(error.details.schemaRejectedFiles[0].missingColumns, ['amount']);
      assert.deepEqual(error.details.schemaRejectedFiles[0].extraColumns, ['total']);
      return true;
    },
  );
});

test('folder batch intersection keeps only shared columns', async () => {
  const result = await parseSourceFiles([
    sourceFile('one.csv', 'id,amount\nA,10'),
    sourceFile('two.csv', 'id,total\nB,20'),
  ], { schemaPolicy: 'intersection', includeSourceColumns: false });
  assert.deepEqual(result.columns, ['id']);
  assert.deepEqual(result.rows, [{ id: 'A' }, { id: 'B' }]);
});

test('folder batch records unsupported files instead of parsing them', async () => {
  const result = await parseSourceFiles([
    sourceFile('data.csv', 'id\nA'),
    sourceFile('notes.md', '# notes', 'folder/notes.md', 'text/markdown'),
  ]);
  assert.equal(result.batch.fileCount, 1);
  assert.deepEqual(result.batch.skippedFiles, ['folder/notes.md']);
  assert.equal(result.batch.unsupportedFiles[0].status, 'unsupported');
});

test('folder batch quarantines a supported file that fails parsing', async () => {
  const result = await parseSourceFiles([
    sourceFile('data.csv', 'id,amount\nA,10', 'folder/data.csv'),
    sourceFile('broken.json', '{not valid json', 'folder/broken.json', 'application/json'),
  ], { schemaPolicy: 'union' });

  assert.equal(result.batch.selectedFileCount, 2);
  assert.equal(result.batch.supportedFileCount, 2);
  assert.equal(result.batch.parsedFileCount, 1);
  assert.equal(result.batch.failedFiles.length, 1);
  assert.equal(result.batch.failedFiles[0].relativePath, 'folder/broken.json');
  assert.equal(result.batch.failedFiles[0].status, 'parse_failed');
  assert.deepEqual(result.rows.map((row) => row.id), ['A']);
});

test('folder batch fails clearly when every supported file fails parsing', async () => {
  await assert.rejects(
    () => parseSourceFiles([
      sourceFile('one.json', '{bad', 'folder/one.json', 'application/json'),
      sourceFile('two.json', '[also bad', 'folder/two.json', 'application/json'),
    ]),
    (error) => {
      assert.ok(error instanceof BatchSourceError);
      assert.match(error.message, /no supported source files could be parsed/i);
      assert.equal(error.details.failedFiles.length, 2);
      assert.equal(error.details.unsupportedFiles.length, 0);
      return true;
    },
  );
});

test('folder batch allocates provenance columns without overwriting source data', async () => {
  const result = await parseSourceFiles([
    sourceFile('data.csv', '__flowbook_source_file,id\noriginal,A'),
  ], { includeSourceColumns: true });

  assert.equal(result.rows[0].__flowbook_source_file, 'original');
  assert.equal(result.batch.provenanceColumns.file, '__flowbook_source_file_2');
  assert.equal(result.rows[0].__flowbook_source_file_2, 'data.csv');
});
