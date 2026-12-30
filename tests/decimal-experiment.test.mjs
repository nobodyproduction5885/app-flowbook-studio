import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculate } from '../experiments/decimal.mjs';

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
