import test from 'node:test';
import assert from 'node:assert/strict';
import { castValue, inferSchema, inferType, isDateLike, stableStringify, stableStringifyPretty } from '../web/core/utils.js';

test('date inference rejects identifier-like strings that Date.parse accepts loosely', () => {
  assert.equal(isDateLike('INV-24001'), false);
  assert.equal(isDateLike('V-100'), false);
  assert.equal(inferType(['INV-24001', 'INV-24002']), 'text');
});

test('date inference recognizes common explicit date shapes', () => {
  assert.equal(isDateLike('2026-08-22'), true);
  assert.equal(isDateLike('08/22/2026'), true);
  assert.equal(isDateLike('Aug 22, 2026'), true);
  assert.equal(inferType(['2026-08-22', '2026-08-23']), 'date');
});

test('schema inference keeps IDs as text while recognizing dates and numbers', () => {
  const schema = inferSchema([
    { invoice_id: 'INV-24001', invoice_date: '2026-08-22', amount: '12.50' },
    { invoice_id: 'INV-24002', invoice_date: '2026-08-23', amount: '20.00' },
  ]);
  assert.deepEqual(Object.fromEntries(schema.map((column) => [column.name, column.type])), {
    invoice_id: 'text',
    invoice_date: 'date',
    amount: 'number',
  });
});


test('stable serialization sorts keys, permits repeated references, and rejects cycles', () => {
  const shared = { z: 2, a: 1 };
  assert.equal(stableStringify({ second: shared, first: shared }), '{"first":{"a":1,"z":2},"second":{"a":1,"z":2}}');
  assert.match(stableStringifyPretty({ z: 2, a: 1 }), /^\{\n  "a": 1,/);
  const circular = {};
  circular.self = circular;
  assert.throws(() => stableStringify(circular), /circular/i);
});

test('integer casting honors case-insensitive type names while keeping decimal as a number alias', () => {
  assert.equal(castValue('12.75', 'integer'), 12);
  assert.equal(castValue('12.75', 'INTEGER'), 12);
  assert.equal(castValue('(12.75)', 'InTeGeR'), -12);
  assert.equal(castValue('12.75', 'number'), 12.75);
  assert.equal(castValue('12.75', 'DeCiMaL'), 12.75);
  assert.equal(castValue(null, 'INTEGER'), null);
  assert.throws(() => castValue('12.75', 'datetime'), /Unknown type/);
});
