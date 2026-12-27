import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import {
  buildChangedRows,
  generateApRows,
  parseBenchmarkArgs,
  representativeFlowProfile,
  runRecurringWorkflowBenchmark,
  runWorkflowIteration,
} from '../scripts/benchmark-recurring-workflow.mjs';

test('representative AP Flow identifies browser-only native prerequisites', () => {
  const profile = representativeFlowProfile();
  assert.equal(profile.nativePlan.eligible, false);
  assert.equal(profile.nativePlan.code, 'native_flow_operation_unsupported');
  assert.equal(profile.nativePlan.unsupportedOperation, 'cast');
  assert.deepEqual(profile.unsupportedOperations, ['cast', 'derive', 'filter', 'sort']);
});

test('synthetic AP rows use unique stable invoice identities and deterministic changed rows', () => {
  const rows = generateApRows(12);
  assert.equal(rows.length, 12);
  assert.equal(new Set(rows.map((row) => row.invoice_id)).size, 12);

  const reviewed = rows.slice(0, 8).map((row) => row.invoice_id);
  const changed = buildChangedRows(rows, reviewed, rows.length);
  assert.equal(changed.rows.length, rows.length);
  assert.equal(changed.deletedInvoiceIds.length, 2);
  assert.equal(changed.insertedInvoiceIds.length, 2);
  for (const invoiceId of changed.deletedInvoiceIds) {
    assert.equal(changed.rows.some((row) => row.invoice_id === invoiceId), false);
  }
});

test('small recurring-report benchmark preserves overlays through orphan and recovery lifecycle', async () => {
  const result = await runWorkflowIteration({ rowCount: 240, iteration: 1, includeXlsx: true });
  assert.equal(result.rowCount, 240);
  assert.ok(result.semantics.initialOutputRows > 0);
  assert.equal(result.semantics.deletedOverlaysBecameOrphans, true);
  assert.equal(result.semantics.deletedOverlaysRecovered, true);
  assert.equal(result.semantics.orphanCountAfterRestore, 0);
  assert.equal(result.semantics.reopenedRowCountMatches, true);
  assert.equal(result.semantics.overlayValuesPreservedByStableKey, true);
  assert.equal(result.semantics.exportsNonEmpty, true);
  assert.ok(result.exports.projectBytes > 0);
  assert.ok(result.exports.csvBytes > 0);
  assert.ok(result.exports.xlsxBytes > 0);
  assert.ok(result.flowMetrics.initial.stepCount >= 1);
  for (const operation of ['cast', 'derive', 'filter', 'sort']) {
    assert.ok(Object.hasOwn(result.operationTotals, operation));
  }
  for (const phase of Object.values(result.phases)) {
    assert.ok(Number.isFinite(phase.durationMs));
    assert.ok(phase.durationMs >= 0);
  }
});

test('benchmark aggregation returns scale medians without source-row payloads', async () => {
  const result = await runRecurringWorkflowBenchmark({ rowCounts: [120], iterations: 2, includeXlsx: false });
  assert.equal(result.scales.length, 1);
  assert.equal(result.scales[0].runs.length, 2);
  assert.equal(result.scales[0].summary.semanticInvariantsPassed, true);
  assert.equal(result.decisionContext.currentNativeSubsetCanExecuteRepresentativeFlow, false);
  assert.deepEqual(result.decisionContext.unsupportedRepresentativeOperations, ['cast', 'derive', 'filter', 'sort']);
  const encoded = JSON.stringify(result);
  assert.doesNotMatch(encoded, /Northstar Industrial|Redwood Freight|INV-24001|BENCH-\d|"invoice_id"|"rows"\s*:/);
});

test('benchmark CLI parser supports explicit scales, iterations, output and optional 250K', () => {
  const parsed = parseBenchmarkArgs([
    '--rows=1000,10000',
    '--iterations=2',
    '--output=docs/workflow-benchmark-local.json',
    '--skip-xlsx',
    '--include-250k',
  ]);
  assert.deepEqual(parsed.rowCounts, [1000, 10000, 250000]);
  assert.equal(parsed.iterations, 2);
  assert.equal(parsed.output, 'docs/workflow-benchmark-local.json');
  assert.equal(parsed.includeXlsx, false);
});

const reviewFaults = [
  ['changed overlay values', 'workbook.js', 'async function replaceSourceVersion', `
    const result = await original(...args);
    if (args[2].fileName.endsWith('-v2.csv')) {
      const overlays = result.project.queries[0].table.overlays;
      const [first, second] = Object.keys(overlays);
      [overlays[first], overlays[second]] = [overlays[second], overlays[first]];
    }
    return result;
  `],
  ['orphan values', 'workbook.js', 'async function replaceSourceVersion', `
    const result = await original(...args);
    for (const values of Object.values(result.project.queries[0].table.orphans)) {
      values.overlay_note = 'corrupted';
    }
    return result;
  `],
  ['recovered overlay values', 'workbook.js', 'async function replaceSourceVersion', `
    const result = await original(...args);
    if (args[2].fileName.endsWith('-restored.csv')) {
      for (const values of Object.values(result.project.queries[0].table.overlays)) {
        values.overlay_approved = false;
      }
    }
    return result;
  `],
  ['materialized review values', 'workbook.js', 'function getMaterializedTable', `
    const table = original(...args);
    for (const row of table.rows) { row.approved = false; row.reviewer_note = 'corrupted'; }
    return table;
  `],
  ['reopened review values', 'workbook.js', 'function parseProject', `
    const project = original(...args);
    for (const values of Object.values(project.queries[0].table.overlays)) {
      values.overlay_note = 'corrupted';
    }
    return project;
  `],
  ['empty CSV output', 'csv.js', 'function serializeDelimited', `
    return args[2]?.safeMode === true ? '' : original(...args);
  `],
  ['empty XLSX output', 'xlsx.js', 'function createXlsxBlob', `
    return new Blob([]);
  `],
];

for (const [label, moduleName, declaration, body] of reviewFaults) {
  test(`benchmark rejects ${label} without relying on row or overlay counts`, () => {
    const functionName = declaration.split(' ').at(-1);
    const renamed = declaration.replace(functionName, 'original');
    const loader = `
      export async function load(url, context, nextLoad) {
        const result = await nextLoad(url, context);
        if (url.endsWith('/web/core/${moduleName}')) {
          result.source = String(result.source).replace(
            ${JSON.stringify(`export ${declaration}(`)}, ${JSON.stringify(`${renamed}(`)}
          ) + ${JSON.stringify(`\nexport ${declaration}(...args) { ${body} }\n`)};
        }
        return result;
      }
    `;
    const probe = `
      import { register } from 'node:module';
      register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(loader)}`)}, import.meta.url);
      const { runWorkflowIteration } = await import(${JSON.stringify(new URL('../scripts/benchmark-recurring-workflow.mjs', import.meta.url).href)});
      await runWorkflowIteration({ rowCount: 120, includeXlsx: true });
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8' });
    assert.ifError(child.error);
    assert.equal(child.status, 1, child.stderr || 'Corrupted workflow incorrectly passed.');
    assert.match(child.stderr, /Workflow benchmark semantic invariant failed/);
  });
}
