import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFlow } from '../web/core/flow.js';
import { applyCalculatedColumns, applyPipeline } from '../web/core/transforms.js';

const input = {
  columns: ['invoice_id', 'vendor', 'amount', 'paid', 'group'],
  rows: [
    { invoice_id: 'A', vendor: ' Acme ', amount: '100', paid: '25', group: 'North' },
    { invoice_id: 'B', vendor: 'Beta', amount: '50', paid: '50', group: 'North' },
    { invoice_id: 'C', vendor: 'Acme', amount: '75', paid: '0', group: 'South' },
  ],
};

test('pipeline casts, trims, derives, filters, sorts and assigns a stable key', () => {
  const parsed = parseFlow(`from "s"\n|> cast("amount", "number")\n|> cast("paid", "number")\n|> trim(["vendor"])\n|> derive("open_amount", "[amount] - [paid]")\n|> filter("[open_amount] > 0")\n|> sort("open_amount", "desc")\n|> key(["invoice_id"])`);
  const result = applyPipeline(input, parsed.steps, { refreshDate: '2026-08-22T00:00:00.000Z' });
  assert.equal(result.diagnostics.filter((item) => item.severity === 'error').length, 0);
  assert.deepEqual(result.keyColumns, ['invoice_id']);
  assert.deepEqual(result.rows.map((row) => row.invoice_id), ['A', 'C']);
  assert.equal(result.rows[0].vendor, 'Acme');
  assert.equal(result.rows[0].open_amount, 75);
});

test('grouping and unpivot operations produce deterministic tables', () => {
  const grouped = parseFlow('from "s"\n|> cast("amount", "number")\n|> group_sum("group", "amount", "total")');
  const groupedResult = applyPipeline(input, grouped.steps);
  assert.deepEqual(groupedResult.columns, ['group', 'total']);
  assert.equal(groupedResult.rows.find((row) => row.group === 'North').total, 150);

  const unpivoted = parseFlow('from "s"\n|> unpivot(["amount", "paid"], "metric", "value")');
  const unpivotedResult = applyPipeline(input, unpivoted.steps);
  assert.equal(unpivotedResult.rows.length, 6);
  assert.ok(unpivotedResult.columns.includes('metric'));
});

test('calculated columns can depend on calculated columns declared earlier', () => {
  const result = applyCalculatedColumns(
    [{ amount: 10, paid: 3 }],
    [
      { name: 'open', formula: '[amount] - [paid]' },
      { name: 'flag', formula: 'IF([open] > 5, "Review", "Current")' },
    ],
  );
  assert.equal(result.rows[0].open, 7);
  assert.equal(result.rows[0].flag, 'Review');
});

test('bad transforms stop the pipeline with diagnostics', () => {
  const parsed = parseFlow('from "s"\n|> cast("missing", "number")');
  const result = applyPipeline(input, parsed.steps);
  assert.equal(result.metrics[0].status, 'error');
  assert.match(result.diagnostics[0].message, /Column not found/);
});

test('Flow integer cast truncates fractional values regardless of type-name casing', () => {
  const table = {
    columns: ['invoice_id', 'amount'],
    rows: [
      { invoice_id: 'A', amount: '12.75' },
      { invoice_id: 'B', amount: '(12.75)' },
    ],
  };
  const flow = parseFlow('from "s"\n|> cast("amount", "INTEGER")');
  const result = applyPipeline(table, flow.steps);
  assert.equal(result.diagnostics.filter((item) => item.severity === 'error').length, 0);
  assert.deepEqual(result.rows.map((row) => row.amount), [12, -12]);
});
