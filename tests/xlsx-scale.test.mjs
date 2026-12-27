import test from 'node:test';
import assert from 'node:assert/strict';

import { measureXlsxMatrixWidth } from '../web/core/xlsx.js';

test('XLSX matrix width is row-count safe at 250K rows', () => {
  const rows = Array.from({ length: 250_001 }, (_, index) => (
    index % 3 === 0 ? ['a', 'b', 'c'] : index % 3 === 1 ? ['a'] : []
  ));

  assert.equal(measureXlsxMatrixWidth(rows), 3);
  assert.equal(measureXlsxMatrixWidth(rows, 1), 3);
  assert.equal(measureXlsxMatrixWidth([], 1), 1);
});

test('XLSX matrix width tolerates sparse/null row entries without argument spreading', () => {
  const rows = [null, ['a'], undefined, ['a', 'b'], []];
  assert.equal(measureXlsxMatrixWidth(rows), 2);
});
