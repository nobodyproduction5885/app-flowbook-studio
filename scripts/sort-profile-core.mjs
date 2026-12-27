import { applyPipeline } from '../web/core/transforms.js';
import { compareValues } from '../web/core/utils.js';

// Frozen pre-optimization oracle. Preserve even the asymmetric null/undefined
// case and numeric NaN behavior: this profile does not redefine Flow ordering.
export function legacyCompareValues(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function candidateCompareValues(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return collator.compare(String(a), String(b));
}

export const equivalenceCorpus = Object.freeze({
  nullish: [null, undefined, null, undefined, '', 'null', 'undefined'],
  numbers: [-Infinity, -100, -10, -2.5, -1, -0, 0, 0.01, 1, 2, 10, 100, Infinity, NaN],
  numericText: ['0', '00', '01', '1', '2', '02', '10', '100', '-1', '-2', '1.2', '1.10', '1e2', '+2', ' 2 ', '1,000', '$2', '(2)', '2%', '２', '٢'],
  mixed: [2, '2', '02', 10, '10', 'item2', 'item10', '2items', 'apple', true, false],
  case: ['a', 'A', 'b', 'B', 'apple', 'APPLE', 'Apple', 'I', 'i', 'İ', 'ı'],
  accents: ['e', 'é', 'E', 'É', 'e\u0301', 'è', 'ê', 'ä', 'a', 'å', 'Å', 'ö', 'o', 'ø', 'ñ', 'n', 'ß', 'ss', 'Æ', 'ae', 'résumé', 'resume'],
  punctuation: ['', ' ', '\t', '-', '_', '.', ',', '!', '?', "a'b", 'a-b', 'a_b', 'a.b', 'a b', 'ab', 'a/b', 'a\\b', '🙂', '中'],
  dates: ['2026-9-2', '2026-09-02', '2026-09-10', '2026-10-01', '09/02/2026', '9/10/2026', 'Sep 2, 2026', '2026-09-02T00:00:00Z', 'not a date'],
  equal: [7, 7, 'same', 'same', 'SAME', 'sáme', 'file2', 'file02', 'FILE002'],
});

function shuffled(rows, seed) {
  const result = [...rows];
  for (let index = result.length - 1; index > 0; index -= 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const other = seed % (index + 1);
    [result[index], result[other]] = [result[other], result[index]];
  }
  return result;
}

function sameOrder(left, right) {
  return left.length === right.length && left.every((row, index) => row.id === right[index].id);
}

export function checkComparatorEquivalence(candidate = candidateCompareValues) {
  const values = Object.values(equivalenceCorpus).flat();
  let exactReturnMismatches = 0;
  let orderingMismatches = 0;
  let productionReturnMismatches = 0;
  const sortSign = (value) => Number.isNaN(value) || value === 0 ? 0 : Math.sign(value);
  for (const a of values) {
    for (const b of values) {
      const expected = legacyCompareValues(a, b);
      const actual = candidate(a, b);
      if (!Object.is(expected, actual)) exactReturnMismatches += 1;
      if (sortSign(expected) !== sortSign(actual)) orderingMismatches += 1;
      if (!Object.is(expected, compareValues(a, b))) productionReturnMismatches += 1;
    }
  }

  const rows = values.map((value, id) => ({ id, value }));
  const permutations = [rows, [...rows].reverse(), ...Array.from({ length: 20 }, (_, index) => shuffled(rows, index + 1))];
  let sequenceMismatches = 0;
  let productionSequenceMismatches = 0;
  let inputMutations = 0;
  for (const input of permutations) {
    const before = input.map((row) => row.id);
    for (const direction of ['asc', 'desc']) {
      const multiplier = direction === 'desc' ? -1 : 1;
      const expected = [...input].sort((a, b) => legacyCompareValues(a.value, b.value) * multiplier);
      const actual = [...input].sort((a, b) => candidate(a.value, b.value) * multiplier);
      if (!sameOrder(expected, actual)) sequenceMismatches += 1;
      const production = applyPipeline({ rows: input, columns: ['id', 'value'] }, [{ op: 'sort', args: ['value', direction] }]);
      if (production.diagnostics.length || !sameOrder(expected, production.rows)) productionSequenceMismatches += 1;
      if (input.some((row, index) => row.id !== before[index])) inputMutations += 1;
    }
  }

  const stableGroups = [[null, null, null], [undefined, undefined, undefined], [2, '02', '2', 2], ['same', 'SAME', 'sáme', 'same']];
  let stableTieFailures = 0;
  for (const group of stableGroups) {
    const input = group.map((value, id) => ({ id, value }));
    for (const direction of ['asc', 'desc']) {
      const multiplier = direction === 'desc' ? -1 : 1;
      const actual = [...input].sort((a, b) => candidate(a.value, b.value) * multiplier);
      const production = applyPipeline({ rows: input, columns: ['id', 'value'] }, [{ op: 'sort', args: ['value', direction] }]);
      if (!sameOrder(input, actual) || !sameOrder(input, production.rows)) stableTieFailures += 1;
    }
  }
  return {
    categories: Object.keys(equivalenceCorpus),
    values: values.length,
    orderedPairs: values.length ** 2,
    sortSequences: permutations.length * 2,
    stableTieSequences: stableGroups.length * 2,
    exactReturnMismatches, orderingMismatches, productionReturnMismatches,
    sequenceMismatches, productionSequenceMismatches, inputMutations, stableTieFailures,
    passed: [exactReturnMismatches, orderingMismatches, productionReturnMismatches, sequenceMismatches,
      productionSequenceMismatches, inputMutations, stableTieFailures].every((count) => count === 0),
    resolvedCollator: collator.resolvedOptions(),
  };
}

function timedSort(rows, column, comparator) {
  // Allocate the copied array and callback before starting the sort-only clock.
  const copy = [...rows];
  let comparisons = 0;
  const compare = (a, b) => {
    comparisons += 1;
    return comparator(a[column], b[column]);
  };
  const start = performance.now();
  copy.sort(compare);
  return { rows: copy, durationMs: performance.now() - start, comparisons };
}

export function profileSortRows(rows, { column = 'due_date', iterations = 3 } = {}) {
  if (!Number.isSafeInteger(iterations) || iterations < 1) throw new Error('iterations must be a positive integer');
  // Both code paths receive the same untimed warmup; candidate construction is
  // outside timing, as it would be for a module-scoped production collator.
  for (const comparator of [legacyCompareValues, candidateCompareValues]) {
    timedSort(rows.slice(0, 1000), column, comparator);
  }
  const runs = [];
  for (let iteration = 1; iteration <= iterations; iteration += 1) {
    const executionOrder = iteration % 2 ? ['current', 'candidate'] : ['candidate', 'current'];
    const results = {};
    for (const name of executionOrder) {
      results[name] = timedSort(rows, column, name === 'current' ? legacyCompareValues : candidateCompareValues);
    }
    const orderingExact = results.current.rows.every((row, index) => row === results.candidate.rows[index]);
    if (!orderingExact || results.current.comparisons !== results.candidate.comparisons) {
      throw new Error('Sort profile rejected: row ordering or comparison count differs');
    }
    runs.push({
      iteration, executionOrder, orderingExact,
      currentMs: results.current.durationMs,
      candidateMs: results.candidate.durationMs,
      currentComparisons: results.current.comparisons,
      candidateComparisons: results.candidate.comparisons,
      currentOverCandidate: results.current.durationMs / results.candidate.durationMs,
    });
  }
  const median = (numbers) => {
    const sorted = [...numbers].sort((a, b) => a - b);
    return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  };
  const currentMedianMs = median(runs.map((run) => run.currentMs));
  const candidateMedianMs = median(runs.map((run) => run.candidateMs));
  return {
    sortedRows: rows.length, column, iterations, runs,
    summary: { currentMedianMs, candidateMedianMs, currentOverCandidate: currentMedianMs / candidateMedianMs },
  };
}
