import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate, calculate } from '../experiments/decimal.mjs';

const exact = { scale: 2, precision: 38, rounding: 'exact' };

test('decimal prototype preserves cents, credit amounts and large values', () => {
  assert.equal(calculate('0.1', '+', '0.2', exact), '0.30');
  assert.equal(calculate('9007199254740993.01', '-', '0.02', exact), '9007199254740992.99');
  assert.equal(calculate('-12.50', '*', '3', exact), '-37.50');
  assert.equal(calculate('125.00', '%', '7.2', exact), '9.00');
  assert.equal(calculate('3', '/', '-2', exact), '-1.50');
  assert.equal(calculate('-0.00', '+', '0', exact), '0.00');
});

test('ties and residual cents require explicit decisions', () => {
  for (const sign of ['', '-']) {
    for (const rounding of ['half-even', 'half-away']) {
      const options = { ...exact, rounding };
      assert.equal(calculate(sign + '1.005', '+', '0', options), sign + (rounding === 'half-even' ? '1.00' : '1.01'));
      assert.equal(calculate(sign + '1.015', '+', '0', options), sign + '1.02');
    }
  }
  assert.throws(() => calculate('10', '/', '3', exact), /Rounding required/);
  const share = calculate('10', '/', '3', { ...exact, rounding: 'half-even' });
  assert.equal(calculate('10', '-', calculate(share, '*', '3', exact), exact), '0.01');
});

test('decimal prototype rejects silent coercion, ambiguous numbers and overflow after rounding', () => {
  for (const invalid of [null, 0.1, '', '1e5', '1,005', '1.', ' 5', '9'.repeat(39)]) {
    assert.throws(() => calculate(invalid, '+', '1', exact));
  }
  assert.throws(() => calculate('1', '/', '0', exact), /Division by zero/);
  assert.throws(() => calculate('9.995', '+', '0', { precision: 3, scale: 2, rounding: 'half-even' }), /overflow/);
  assert.throws(() => calculate('1', '+', '0', { ...exact, scale: -1 }), /scale/);
  assert.throws(() => calculate('1', '+', '0', { ...exact, rounding: undefined }), /rounding/);
});

test('every output scale up to precision 38 can be consumed again', () => {
  for (let scale = 1; scale <= 38; scale++) {
    const options = { ...exact, precision: scale, scale };
    for (const sign of ['', '-']) {
      const value = calculate(sign + '1', '/', '2', options);
      assert.equal(calculate(value, '+', '0', options), sign + '0.5' + '0'.repeat(scale - 1));
    }
  }
  const full = { ...exact, scale: 38 };
  assert.throws(() => calculate('0.' + '9'.repeat(39), '+', '0', full));
  assert.throws(() => calculate('1.' + '0'.repeat(38), '+', '0', full));
  assert.throws(() => calculate('0.' + '9'.repeat(38), '+', '0.' + '0'.repeat(37) + '1', full), /overflow/);
});

const cents = { scale: 2, precision: 38, method: 'largest-remainder' };
const equal = ['C', 'A', 'B'].map(key => ({ key, weight: '1' }));

test('residual cents follow the exact key across reordered invoices and credits', () => {
  const expected = [
    { key: 'C', amount: '3.33', adjusted: false },
    { key: 'A', amount: '3.34', adjusted: true },
    { key: 'B', amount: '3.33', adjusted: false },
  ];
  assert.deepEqual(allocate('10.00', equal, cents), expected);
  assert.deepEqual(allocate('10.00', [...equal].reverse(), cents), [...expected].reverse());
  assert.deepEqual(allocate('-10', equal, cents), expected.map(row => ({ ...row, amount: '-' + row.amount })));
  assert.deepEqual(allocate('-0.02', equal, cents).map(row => row.amount), ['0.00', '-0.01', '-0.01']);
  assert.deepEqual(allocate('0', equal, cents).map(row => row.amount), ['0.00', '0.00', '0.00']);
});

test('fractional weights outrank key order, including zero and very small weights', () => {
  const rows = [{ key: 'A', weight: '0' }, { key: 'B', weight: '0.25' }, { key: 'C', weight: '0.750' }];
  assert.deepEqual(allocate('0.01', rows, cents), [
    { key: 'A', amount: '0.00', adjusted: false },
    { key: 'B', amount: '0.00', adjusted: false },
    { key: 'C', amount: '0.01', adjusted: true },
  ]);
  const tiny = '0.' + '0'.repeat(37);
  const split = allocate('9'.repeat(38), [{ key: 'X', weight: tiny + '1' }, { key: 'Y', weight: tiny + '2' }],
    { ...cents, scale: 0, method: 'exact' });
  assert.deepEqual(split.map(row => row.amount), ['3'.repeat(38), '6'.repeat(38)]);
});

test('allocation requires an explicit method and never rounds the original total', () => {
  const strict = { ...cents, method: 'exact' };
  assert.throws(() => allocate('1', equal, exact), /method/);
  assert.throws(() => allocate('1', equal, strict), /Indivisible/);
  assert.deepEqual(allocate('0.030', equal, strict).map(row => row.amount), ['0.01', '0.01', '0.01']);
  assert.throws(() => allocate('1.001', equal, cents), /Rounding required/);
  assert.throws(() => allocate('100', equal, { ...cents, precision: 4 }), /overflow/);
  assert.throws(() => allocate('1', [], cents), /entries/);
  assert.throws(() => allocate('1', [equal[0], equal[0]], cents), /keys/);
  for (const key of [undefined, ' ', 0, null]) {
    assert.throws(() => allocate('1', [{ key, weight: '1' }], cents), /keys/);
  }
  for (const weight of ['0', '-1', '1e2', 1, undefined]) {
    assert.throws(() => allocate('1', [{ key: 'A', weight }], cents));
  }
});
