import test from 'node:test';
import assert from 'node:assert/strict';
import { compileFormula, evaluateFormula, tokenizeFormula, tryEvaluateFormula } from '../web/core/formula.js';

test('formula arithmetic and structured references', () => {
  assert.equal(evaluateFormula('[amount] - [paid]', { amount: 1250, paid: 250 }), 1000);
  assert.equal(evaluateFormula('ROUND(([amount] * 1.0825), 2)', { amount: 100 }), 108.25);
});

test('formula conditionals, text and null handling', () => {
  const row = { age_days: 95, vendor: '  Acme Supply  ', missing: null };
  assert.equal(evaluateFormula('IF([age_days] > 90, "Critical", "Current")', row), 'Critical');
  assert.equal(evaluateFormula('UPPER(TRIM([vendor]))', row), 'ACME SUPPLY');
  assert.equal(evaluateFormula('COALESCE([missing], "fallback")', row), 'fallback');
});

test('formula deterministic date context', () => {
  const context = { refreshDate: '2026-08-22T12:00:00.000Z' };
  assert.equal(evaluateFormula('REFRESH_DATE()', {}, context), '2026-08-22');
  assert.equal(evaluateFormula('DAYS(REFRESH_DATE(), [due_date])', { due_date: '2026-08-01' }, context), 21);
});

test('compiled formulas collect dependencies', () => {
  const compiled = compileFormula('IF([amount] > [paid], [amount] - [paid], 0)');
  assert.deepEqual([...compiled.dependencies].sort(), ['amount', 'paid']);
  assert.equal(evaluateFormula(compiled, { amount: 9, paid: 4 }), 5);
});

test('formula errors are returned without throwing through safe evaluator', () => {
  const result = tryEvaluateFormula('[amount] / 0', { amount: 1 });
  assert.match(result.error, /Division by zero/i);
  assert.equal(result.value, null);
  const invalid = tryEvaluateFormula('NO_SUCH_FUNCTION(1)', {});
  assert.match(invalid.error, /(Unknown|Unsupported) function/i);
});

test('tokenizer recognizes row references and operators', () => {
  const tokens = tokenizeFormula('[amount] >= 10 AND [status] != "Closed"');
  assert.ok(tokens.some((token) => token.type === 'identifier' && token.value === 'amount'));
  assert.ok(tokens.some((token) => token.value === '>='));
  assert.ok(tokens.some((token) => String(token.value).toUpperCase() === 'AND'));
});

test('branching functions evaluate only the selected value', () => {
  assert.equal(evaluateFormula('IF(FALSE, 1 / 0, 5)'), 5);
  assert.equal(evaluateFormula('IF(TRUE, 5, 1 / 0)'), 5);
  assert.equal(evaluateFormula('IFNULL("ready", 1 / 0)'), 'ready');
  assert.equal(evaluateFormula('COALESCE("ready", 1 / 0)'), 'ready');
});

test('bare boolean keywords tokenize independently', () => {
  assert.equal(evaluateFormula('TRUE AND NOT FALSE'), true);
  assert.equal(evaluateFormula('FALSE OR TRUE'), true);
});
