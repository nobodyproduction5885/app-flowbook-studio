import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { generateApRows, BENCHMARK_REFRESH_DATE } from './benchmark-recurring-workflow.mjs';
import { parseDelimited, serializeDelimited } from '../web/core/csv.js';
import { parseFlow } from '../web/core/flow.js';
import { applyPipeline } from '../web/core/transforms.js';
import { sampleFlow } from '../web/sample-data.js';
import { checkComparatorEquivalence, profileSortRows } from './sort-profile-core.mjs';

export function prepareSortInput(rowCount) {
  if (!Number.isSafeInteger(rowCount) || rowCount < 1) throw new Error('rowCount must be a positive integer');
  const fixture = generateApRows(rowCount);
  const columns = Object.keys(fixture[0]);
  const parsed = parseDelimited(serializeDelimited(fixture, columns, { safeMode: false }), { delimiter: ',', hasHeader: true });
  const steps = parseFlow(sampleFlow).steps;
  const sortIndex = steps.findIndex((step) => step.op === 'sort');
  if (sortIndex < 0) throw new Error('Representative Flow no longer contains a sort');
  const table = applyPipeline(parsed, steps.slice(0, sortIndex), { refreshDate: BENCHMARK_REFRESH_DATE });
  if (table.diagnostics.some((entry) => entry.severity === 'error')) throw new Error('Pre-sort Flow failed');
  return { rows: table.rows, column: steps[sortIndex].args[0] };
}

async function main() {
  let rowCounts = [10_000, 100_000, 250_000];
  let iterations = 3;
  let output;
  for (const argument of process.argv.slice(2)) {
    if (argument.startsWith('--rows=')) rowCounts = argument.slice(7).split(',').map(Number);
    else if (argument.startsWith('--iterations=')) iterations = Number(argument.slice(13));
    else if (argument.startsWith('--output=')) output = argument.slice(9);
    else throw new Error(`Unknown argument: ${argument}`);
  }
  const equivalence = checkComparatorEquivalence();
  if (!equivalence.passed) throw new Error(`Comparator equivalence failed: ${JSON.stringify(equivalence)}`);
  const scales = [];
  for (const rowCount of rowCounts) {
    global.gc?.();
    const { rows, column } = prepareSortInput(rowCount);
    scales.push({ inputRows: rowCount, ...profileSortRows(rows, { column, iterations }) });
    console.error(`Profiled ${rowCount} input rows (${rows.length} sorted rows)`);
  }
  const result = {
    profileVersion: 1,
    generatedAt: new Date().toISOString(),
    testedCodeSha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    runtime: { node: process.version, v8: process.versions.v8, icu: process.versions.icu, platform: process.platform, arch: process.arch },
    method: 'Browser Flow modules in Node; original AP CSV and pre-sort pipeline; sort-only clock excludes preparation, array copy, collator construction, warmup, and equality checks; comparison-count increment is included equally in both paths; alternating execution order; three repetitions of the initial-refresh input, not three workflow refreshes.',
    equivalence, scales,
  };
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (output) await writeFile(resolve(output), text);
  process.stdout.write(text);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
