import test from 'node:test';
import assert from 'node:assert/strict';
import { compareValues } from '../web/core/utils.js';
import { applyPipeline } from '../web/core/transforms.js';
import { prepareSortInput } from '../scripts/profile-browser-sort.mjs';
import { candidateCompareValues, checkComparatorEquivalence, legacyCompareValues, profileSortRows } from '../scripts/sort-profile-core.mjs';

test('candidate and production preserve every comparator result and row identity in the equivalence corpus', () => {
  const result = checkComparatorEquivalence();
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.ok(result.orderedPairs > 10_000);
  assert.equal(result.sortSequences, 44);
  assert.equal(result.stableTieSequences, 8);
});

test('equivalence gate detects numeric-aware and case-insensitive semantic drift', () => {
  const result = checkComparatorEquivalence((a, b) => String(a).localeCompare(String(b)));
  assert.equal(result.passed, false);
  assert.ok(result.orderingMismatches > 0);
  assert.ok(result.sequenceMismatches > 0);
});

test('nullish branches, numeric subtraction, NaN and mixed numeric text retain the legacy contract', () => {
  for (const comparator of [compareValues, candidateCompareValues]) {
    assert.equal(comparator(null, undefined), 1);
    assert.equal(comparator(undefined, null), 1);
    assert.equal(comparator(null, null), 0);
    assert.equal(comparator(undefined, undefined), 0);
    assert.equal(comparator(null, ''), 1);
    assert.equal(comparator('', undefined), -1);
    assert.equal(comparator(10, 2), 8);
    assert.equal(comparator(NaN, 2), NaN);
    assert.equal(comparator(-0, 0), 0);
    assert.equal(comparator(2, '02'), 0);
    assert.ok(comparator('file2', 'file10') < 0);
    assert.equal(comparator('résumé', 'RESUME'), 0);
  }
});

test('Flow sort retains stable ties in ascending and descending order without mutating input', () => {
  const rows = ['file2', 'FILE02', 'file002', 'file10', 'FILE010'].map((value, id) => ({ id, value }));
  const original = structuredClone(rows);
  for (const direction of ['asc', 'desc']) {
    const result = applyPipeline({ rows, columns: ['id', 'value'] }, [{ op: 'sort', args: ['value', direction] }]);
    assert.deepEqual(result.rows.map((row) => row.id), direction === 'asc' ? [0, 1, 2, 3, 4] : [3, 4, 0, 1, 2]);
    assert.deepEqual(result.diagnostics, []);
  }
  assert.deepEqual(rows, original);
});

test('representative sort profiler checks exact identities and equal comparison counts on the real pre-sort input', () => {
  const input = prepareSortInput(240);
  assert.equal(input.column, 'due_date');
  assert.equal(input.rows.length, 239);
  const originalOrder = input.rows.map((row) => row.invoice_id);
  const profile = profileSortRows(input.rows, { column: input.column, iterations: 2 });
  assert.deepEqual(profile.runs.map((run) => run.executionOrder), [['current', 'candidate'], ['candidate', 'current']]);
  for (const run of profile.runs) {
    assert.equal(run.orderingExact, true);
    assert.equal(run.currentComparisons, run.candidateComparisons);
    assert.ok(run.currentComparisons > 0);
    assert.ok(run.currentMs >= 0 && run.candidateMs >= 0);
  }
  assert.deepEqual(input.rows.map((row) => row.invoice_id), originalOrder);
  assert.deepEqual([...input.rows].sort((a, b) => compareValues(a.due_date, b.due_date)),
    [...input.rows].sort((a, b) => legacyCompareValues(a.due_date, b.due_date)));
});
