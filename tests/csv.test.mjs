import test from 'node:test';
import assert from 'node:assert/strict';
import { detectDelimiter, parseDelimited, parseJsonTable, serializeDelimited } from '../web/core/csv.js';

test('detects and parses quoted CSV with embedded delimiters and newlines', () => {
  const csv = 'id,name,note\n1,"Acme, Inc.","line one\nline two"\n2,Beta,ok\n';
  assert.equal(detectDelimiter(csv), ',');
  const parsed = parseDelimited(csv);
  assert.deepEqual(parsed.columns, ['id', 'name', 'note']);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].name, 'Acme, Inc.');
  assert.equal(parsed.rows[0].note, 'line one\nline two');
});

test('parses TSV and skips rows before the header', () => {
  const text = 'Report generated 2026-08-22\ninvoice\tamount\nA-1\t12.50\n';
  const parsed = parseDelimited(text, { delimiter: '\t', skipRows: 1 });
  assert.deepEqual(parsed.columns, ['invoice', 'amount']);
  assert.equal(parsed.rows[0].amount, '12.50');
});

test('serializes safe CSV and neutralizes formula injection', () => {
  const csv = serializeDelimited([{ id: 1, content: '=HYPERLINK("bad")' }], ['id', 'content'], { safeMode: true });
  assert.match(csv, /'=HYPERLINK/);
  const parsed = parseDelimited(csv);
  assert.equal(parsed.rows[0].content.startsWith("'="), true);
});

test('parses JSON array and NDJSON', () => {
  assert.equal(parseJsonTable('[{"a":1},{"a":2}]').rows.length, 2);
  assert.equal(parseJsonTable('{"a":1}\n{"a":2}\n').rows.length, 2);
});
