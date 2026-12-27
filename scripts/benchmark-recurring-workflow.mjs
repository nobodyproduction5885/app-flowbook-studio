import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

import { serializeDelimited, parseDelimited } from '../web/core/csv.js';
import { parseFlow } from '../web/core/flow.js';
import {
  createEmptyProject,
  createQuery,
  createSource,
  getCurrentSnapshot,
  getMaterializedTable,
  parseProject,
  refreshQuery,
  replaceSourceVersion,
  serializeProject,
} from '../web/core/workbook.js';
import {
  NATIVE_FLOW_SUPPORTED_OPERATIONS,
  analyzeNativeFlowPlan,
} from '../web/core/native-flow-plan.js';
import { makeRowKey, setOverlayValue } from '../web/core/reconcile.js';
import { createXlsxBlob } from '../web/core/xlsx.js';
import { sampleFlow, sampleRows } from '../web/sample-data.js';

export const WORKFLOW_BENCHMARK_VERSION = 1;
export const DEFAULT_BENCHMARK_ROWS = Object.freeze([10_000, 100_000]);
export const OPTIONAL_LARGE_BENCHMARK_ROWS = 250_000;
export const DEFAULT_BENCHMARK_ITERATIONS = 3;
export const BENCHMARK_REFRESH_DATE = '2026-09-08T00:00:00.000Z';

const SOURCE_ID = 'source_ap_aging';
const SOURCE_NAME = 'AP Aging Export';
const SOURCE_COLUMNS = Object.freeze(Object.keys(sampleRows[0]));
const CALCULATED_COLUMNS = Object.freeze([
  { id: 'calc_age_days', name: 'age_days', formula: 'DAYS(REFRESH_DATE(), [due_date])', type: 'number' },
  {
    id: 'calc_status',
    name: 'aging_status',
    formula: 'IF([age_days] > 90, "Critical", IF([age_days] > 60, "Review", IF([age_days] > 30, "Monitor", "Current")))',
    type: 'text',
  },
]);
const OVERLAY_COLUMNS = Object.freeze([
  { id: 'overlay_approved', name: 'approved', type: 'boolean', defaultValue: false },
  { id: 'overlay_note', name: 'reviewer_note', type: 'text', defaultValue: null },
]);

export async function runRecurringWorkflowBenchmark(options = {}) {
  const rowCounts = normalizeRowCounts(options.rowCounts ?? DEFAULT_BENCHMARK_ROWS);
  const iterations = positiveInteger(options.iterations ?? DEFAULT_BENCHMARK_ITERATIONS, 'iterations');
  const includeXlsx = options.includeXlsx !== false;
  const runs = [];

  for (const rowCount of rowCounts) {
    const scaleRuns = [];
    for (let iteration = 1; iteration <= iterations; iteration += 1) {
      maybeGc();
      scaleRuns.push(await runWorkflowIteration({ rowCount, iteration, includeXlsx }));
    }
    runs.push({
      rowCount,
      iterations,
      summary: summarizeScaleRuns(scaleRuns),
      runs: scaleRuns,
    });
  }

  const representative = representativeFlowProfile();
  return {
    benchmarkVersion: WORKFLOW_BENCHMARK_VERSION,
    generatedAt: new Date().toISOString(),
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      gcAvailable: typeof global.gc === 'function',
    },
    configuration: {
      rowCounts,
      iterations,
      includeXlsx,
      refreshDate: BENCHMARK_REFRESH_DATE,
    },
    representativeFlow: representative,
    decisionContext: {
      currentNativeSubsetCanExecuteRepresentativeFlow: representative.nativePlan.eligible,
      unsupportedRepresentativeOperations: representative.unsupportedOperations,
      directNativePublicationOfCurrentSubsetAcceleratesRepresentativeFlow: false,
      note: representative.nativePlan.eligible
        ? 'The representative Flow is currently native-plan eligible; use the measured operation profile before changing publication authority.'
        : 'The representative AP Flow still contains browser-only operations, so direct publication of the current C7 subset alone cannot replace this workflow.',
    },
    scales: runs,
  };
}

export async function runWorkflowIteration({ rowCount, iteration = 1, includeXlsx = true } = {}) {
  rowCount = positiveInteger(rowCount, 'rowCount');
  const phases = {};
  const memory = {};
  const startMemory = memorySnapshot();
  memory.start = startMemory;

  const fixture = generateApRows(rowCount);
  const initialCsv = serializeDelimited(fixture, SOURCE_COLUMNS, { delimiter: ',', safeMode: false });

  const parsedInitial = await measuredPhase(phases, memory, 'parseInitialCsv', () => (
    parseDelimited(initialCsv, { delimiter: ',', hasHeader: true })
  ));

  const projectWithSource = await measuredPhase(phases, memory, 'createSource', async () => {
    const project = createEmptyProject(`AP workflow benchmark ${rowCount}`);
    const source = await createSource({
      id: SOURCE_ID,
      name: SOURCE_NAME,
      fileName: 'benchmark-ap-aging.csv',
      format: 'csv',
      rows: parsedInitial.rows,
      columns: parsedInitial.columns,
    });
    project.sources.push(source);
    const query = createQuery(source, 'Open Invoice Review', sampleFlow);
    query.table.calculatedColumns = CALCULATED_COLUMNS.map((column) => ({ ...column }));
    query.table.overlayColumns = OVERLAY_COLUMNS.map((column) => ({ ...column }));
    project.queries.push(query);
    project.active.sourceId = source.id;
    project.active.queryId = query.id;
    return project;
  });

  const initialRefreshResult = await measuredPhase(phases, memory, 'initialRefresh', async () => {
    const result = await refreshQuery(projectWithSource, projectWithSource.active.queryId, null, {
      refreshDate: BENCHMARK_REFRESH_DATE,
      allowUnsafeKey: false,
    });
    requireSuccess(result, 'initial refresh');
    return result;
  });
  let project = initialRefreshResult.project;
  const initialSnapshot = getCurrentSnapshot(project);

  const overlaySeed = await measuredPhase(phases, memory, 'reviewOverlayEdits', async () => (
    seedReviewOverlays(project)
  ));

  const changedFixture = buildChangedRows(fixture, overlaySeed.invoiceIds, rowCount);
  const changedCsv = serializeDelimited(changedFixture.rows, SOURCE_COLUMNS, { delimiter: ',', safeMode: false });
  const parsedChanged = await measuredPhase(phases, memory, 'parseChangedCsv', () => (
    parseDelimited(changedCsv, { delimiter: ',', hasHeader: true })
  ));

  const changedResult = await measuredPhase(phases, memory, 'changedSourceRefresh', async () => {
    const result = await replaceSourceVersion(project, SOURCE_ID, sourceInput(parsedChanged, 'benchmark-ap-aging-v2.csv'), {
      refreshDate: BENCHMARK_REFRESH_DATE,
      allowUnsafeKey: false,
    });
    requireSuccess(result, 'changed-source refresh');
    return result;
  });
  project = changedResult.project;
  const changedSnapshot = getCurrentSnapshot(project);
  const changedQuery = activeQuery(project);
  const orphanCountAfterDelete = Object.keys(changedQuery.table.orphans ?? {}).length;
  const deletedIds = new Set(changedFixture.deletedInvoiceIds);
  const changedOverlayValuesMatch = reviewMapMatches(
    changedQuery.table.overlays, overlaySeed.expected.filter((entry) => !deletedIds.has(entry.invoiceId)),
  );
  const orphanValuesMatch = reviewMapMatches(
    changedQuery.table.orphans, overlaySeed.expected.filter((entry) => deletedIds.has(entry.invoiceId)),
  );

  const parsedRestore = await measuredPhase(phases, memory, 'parseRestoreCsv', () => (
    parseDelimited(initialCsv, { delimiter: ',', hasHeader: true })
  ));
  const restoreResult = await measuredPhase(phases, memory, 'restoreSourceRefresh', async () => {
    const result = await replaceSourceVersion(project, SOURCE_ID, sourceInput(parsedRestore, 'benchmark-ap-aging-restored.csv'), {
      refreshDate: BENCHMARK_REFRESH_DATE,
      allowUnsafeKey: false,
    });
    requireSuccess(result, 'restore-source refresh');
    return result;
  });
  project = restoreResult.project;
  const restoredSnapshot = getCurrentSnapshot(project);
  const restoredQuery = activeQuery(project);
  const orphanCountAfterRestore = Object.keys(restoredQuery.table.orphans ?? {}).length;

  const materialized = await measuredPhase(phases, memory, 'materializeTable', () => (
    getMaterializedTable(project)
  ));

  const projectText = await measuredPhase(phases, memory, 'serializeProject', () => serializeProject(project));
  const reopened = await measuredPhase(phases, memory, 'reopenProject', () => parseProject(projectText));
  const reopenedTable = getMaterializedTable(reopened);
  const restoredOverlayValuesMatch = reviewMapMatches(restoredQuery.table.overlays, overlaySeed.expected);
  const materializedOverlayValuesMatch = materializedReviewsMatch(materialized, overlaySeed.expected);
  const reopenedQuery = activeQuery(reopened);
  const reopenedOverlayValuesMatch = reviewMapMatches(reopenedQuery.table.overlays, overlaySeed.expected)
    && reviewMapMatches(reopenedQuery.table.orphans, []);
  const reopenedMaterializedOverlayValuesMatch = materializedReviewsMatch(reopenedTable, overlaySeed.expected);

  const csvOutput = await measuredPhase(phases, memory, 'serializeCsvExport', () => (
    serializeDelimited(materialized.rows, materialized.columns, { delimiter: ',', safeMode: true })
  ));

  let xlsxBytes = null;
  if (includeXlsx) {
    xlsxBytes = await measuredPhase(phases, memory, 'generateXlsxExport', async () => {
      const blob = createXlsxBlob(materialized.rows, materialized.columns, {
        sheetName: 'Open Invoice Review',
        title: project.name,
      });
      const bytes = await blob.arrayBuffer();
      return bytes.byteLength;
    });
  }

  const flowMetrics = {
    initial: summarizeFlowMetrics(initialSnapshot),
    changed: summarizeFlowMetrics(changedSnapshot),
    restored: summarizeFlowMetrics(restoredSnapshot),
  };
  const operationTotals = aggregateOperationMetrics(Object.values(flowMetrics));
  const measuredTotalMs = Object.values(phases).reduce((sum, phase) => sum + phase.durationMs, 0);
  const flowTotalMs = Object.values(flowMetrics).reduce((sum, phase) => sum + phase.totalMs, 0);

  const overlayCountAfterRestore = Object.keys(restoredQuery.table.overlays ?? {}).length;
  const exports = {
    projectBytes: new TextEncoder().encode(projectText).byteLength,
    csvBytes: new TextEncoder().encode(csvOutput).byteLength,
    xlsxBytes,
  };
  const overlayValuesPreservedByStableKey = changedOverlayValuesMatch && orphanValuesMatch
    && restoredOverlayValuesMatch && materializedOverlayValuesMatch
    && reopenedOverlayValuesMatch && reopenedMaterializedOverlayValuesMatch;
  const semantics = {
    inputRows: rowCount,
    initialOutputRows: initialSnapshot?.rowCount ?? 0,
    changedOutputRows: changedSnapshot?.rowCount ?? 0,
    restoredOutputRows: restoredSnapshot?.rowCount ?? 0,
    seededOverlayRows: overlaySeed.invoiceIds.length,
    deletedOverlayRows: changedFixture.deletedInvoiceIds.length,
    insertedRows: changedFixture.insertedInvoiceIds.length,
    orphanCountAfterDelete,
    orphanCountAfterRestore,
    overlayCountAfterRestore,
    deletedOverlaysBecameOrphans: orphanCountAfterDelete === changedFixture.deletedInvoiceIds.length,
    deletedOverlaysRecovered: orphanCountAfterRestore === 0 && overlayCountAfterRestore === overlaySeed.invoiceIds.length,
    reopenedRowCountMatches: reopenedTable.rows.length === materialized.rows.length,
    changedOverlayValuesMatch,
    orphanValuesMatch,
    restoredOverlayValuesMatch,
    materializedOverlayValuesMatch,
    reopenedOverlayValuesMatch,
    reopenedMaterializedOverlayValuesMatch,
    overlayValuesPreservedByStableKey,
    exportsNonEmpty: exports.projectBytes > 0 && exports.csvBytes > 0 && (!includeXlsx || exports.xlsxBytes > 0),
  };

  if (!semanticInvariantsPassed(semantics)) {
    throw new Error(`Workflow benchmark semantic invariant failed at ${rowCount} rows.`);
  }

  return {
    rowCount,
    iteration,
    phases,
    measuredTotalMs: round(measuredTotalMs),
    flowTotalMs: round(flowTotalMs),
    flowShareOfMeasuredTime: measuredTotalMs > 0 ? round(flowTotalMs / measuredTotalMs) : 0,
    residualMeasuredMs: round(Math.max(0, measuredTotalMs - flowTotalMs)),
    flowMetrics,
    operationTotals,
    semantics,
    exports,
    memory: summarizeMemory(memory, startMemory),
  };
}

export function generateApRows(count, { offset = 0, prefix = 'BENCH' } = {}) {
  count = positiveInteger(count, 'count');
  const rows = [];
  for (let index = 0; index < count; index += 1) {
    const sequence = offset + index + 1;
    const base = sampleRows[index % sampleRows.length];
    rows.push({
      ...base,
      invoice_id: `${prefix}-${String(sequence).padStart(9, '0')}`,
      invoice_amount: Number(base.invoice_amount) + (sequence % 17) / 100,
      amount_paid: Number(base.amount_paid),
    });
  }
  return rows;
}

export function buildChangedRows(originalRows, reviewedInvoiceIds, rowCount = originalRows.length) {
  const deleteCount = Math.min(
    reviewedInvoiceIds.length,
    Math.max(1, Math.floor(reviewedInvoiceIds.length / 4)),
  );
  const deletedInvoiceIds = reviewedInvoiceIds.slice(0, deleteCount);
  const deleted = new Set(deletedInvoiceIds);
  const kept = originalRows.filter((row) => !deleted.has(row.invoice_id));
  const inserted = generateApRows(deleteCount, { offset: rowCount + 1_000_000, prefix: 'BENCH-NEW' })
    .map((row) => ({ ...row, amount_paid: 0 }));
  const even = [];
  const odd = [];
  kept.forEach((row, index) => (index % 2 === 0 ? even : odd).push(row));
  const rows = [...even, ...odd.reverse(), ...inserted];
  return {
    rows,
    deletedInvoiceIds,
    insertedInvoiceIds: inserted.map((row) => row.invoice_id),
  };
}

export function representativeFlowProfile() {
  const parsed = parseFlow(sampleFlow);
  const operations = parsed.steps.map((step) => step.op);
  const supported = new Set(NATIVE_FLOW_SUPPORTED_OPERATIONS);
  const unsupportedOperations = [...new Set(operations.filter((operation) => !supported.has(operation)))];
  const nativePlan = analyzeNativeFlowPlan(sampleFlow, SOURCE_COLUMNS);
  return {
    operations,
    nativeSupportedOperations: [...NATIVE_FLOW_SUPPORTED_OPERATIONS],
    unsupportedOperations,
    nativePlan: {
      eligible: nativePlan.eligible,
      code: nativePlan.code,
      reason: nativePlan.reason,
      unsupportedStepIndex: nativePlan.unsupportedStepIndex,
      unsupportedOperation: nativePlan.unsupportedOperation,
    },
  };
}

function seedReviewOverlays(project) {
  const table = getMaterializedTable(project);
  const query = activeQuery(project);
  const target = Math.min(200, Math.max(10, Math.floor(table.rows.length / 100)));
  const stride = Math.max(1, Math.floor(table.rows.length / target));
  const invoiceIds = [];
  const expected = [];
  for (let index = 0; index < table.rows.length && invoiceIds.length < target; index += stride) {
    const row = table.rows[index];
    const key = makeRowKey(row, query.table.keyColumns);
    if (!key || !row.invoice_id) continue;
    expected.push({
      invoiceId: row.invoice_id,
      key,
      values: { overlay_approved: true, overlay_note: `review-${invoiceIds.length + 1}` },
    });
    query.table.overlays = setOverlayValue(query.table.overlays, key, 'overlay_approved', true);
    query.table.overlays = setOverlayValue(query.table.overlays, key, 'overlay_note', `review-${invoiceIds.length + 1}`);
    invoiceIds.push(row.invoice_id);
  }
  return { invoiceIds, expected };
}

function reviewMapMatches(actual = {}, expected) {
  return Object.keys(actual).length === expected.length && expected.every(({ key, values }) => (
    Object.hasOwn(actual, key)
    && Object.keys(actual[key] ?? {}).length === Object.keys(values).length
    && Object.entries(values).every(([column, value]) => actual[key]?.[column] === value)
  ));
}

function materializedReviewsMatch(table, expected) {
  const byKey = new Map(expected.map((entry) => [entry.key, entry.values]));
  const seen = new Set();
  const matches = table.rows.every((row) => {
    const key = makeRowKey(row, table.query.table.keyColumns);
    const values = byKey.get(key);
    if (values) {
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return row.__row_key === key
      && row.approved === (values?.overlay_approved ?? false)
      && row.reviewer_note === (values?.overlay_note ?? null);
  });
  return matches && seen.size === expected.length;
}

function semanticInvariantsPassed(semantics) {
  return semantics.deletedOverlaysBecameOrphans && semantics.deletedOverlaysRecovered
    && semantics.reopenedRowCountMatches && semantics.overlayValuesPreservedByStableKey
    && semantics.exportsNonEmpty;
}

function sourceInput(parsed, fileName) {
  return {
    name: SOURCE_NAME,
    fileName,
    format: 'csv',
    rows: parsed.rows,
    columns: parsed.columns,
    profile: { skipRows: 0, hasHeader: true, delimiter: ',', sheet: null },
  };
}

function activeQuery(project) {
  const query = project.queries.find((item) => item.id === project.active.queryId) ?? project.queries[0];
  if (!query) throw new Error('Benchmark project has no active query.');
  return query;
}

function summarizeFlowMetrics(snapshot) {
  const metrics = Array.isArray(snapshot?.metrics) ? snapshot.metrics : [];
  const byOperation = {};
  let totalMs = 0;
  for (const metric of metrics) {
    const durationMs = Number(metric.durationMs ?? 0);
    totalMs += durationMs;
    const operation = String(metric.op ?? 'unknown');
    byOperation[operation] = round((byOperation[operation] ?? 0) + durationMs);
  }
  return {
    totalMs: round(totalMs),
    stepCount: metrics.length,
    byOperation,
  };
}

function aggregateOperationMetrics(flowMetrics) {
  const totals = {};
  for (const metric of flowMetrics) {
    for (const [operation, durationMs] of Object.entries(metric.byOperation)) {
      totals[operation] = round((totals[operation] ?? 0) + durationMs);
    }
  }
  return Object.fromEntries(
    Object.entries(totals).sort((left, right) => right[1] - left[1]),
  );
}

function summarizeScaleRuns(runs) {
  const phaseNames = [...new Set(runs.flatMap((run) => Object.keys(run.phases)))];
  const medianPhaseMs = Object.fromEntries(phaseNames.map((name) => [
    name,
    median(runs.map((run) => run.phases[name]?.durationMs ?? 0)),
  ]));
  const operationNames = [...new Set(runs.flatMap((run) => Object.keys(run.operationTotals)))];
  const medianOperationMs = Object.fromEntries(operationNames.map((name) => [
    name,
    median(runs.map((run) => run.operationTotals[name] ?? 0)),
  ]).sort((left, right) => right[1] - left[1]));
  return {
    medianMeasuredTotalMs: median(runs.map((run) => run.measuredTotalMs)),
    medianFlowTotalMs: median(runs.map((run) => run.flowTotalMs)),
    medianFlowShareOfMeasuredTime: median(runs.map((run) => run.flowShareOfMeasuredTime)),
    medianResidualMeasuredMs: median(runs.map((run) => run.residualMeasuredMs)),
    medianPhaseMs,
    medianOperationMs,
    maxHeapUsedBytes: Math.max(...runs.map((run) => run.memory.maxHeapUsedBytes)),
    maxRssBytes: Math.max(...runs.map((run) => run.memory.maxRssBytes)),
    semanticInvariantsPassed: runs.every((run) => semanticInvariantsPassed(run.semantics)),
  };
}

async function measuredPhase(phases, memory, name, fn) {
  const before = memorySnapshot();
  const started = performance.now();
  const value = await fn();
  const durationMs = performance.now() - started;
  const after = memorySnapshot();
  phases[name] = {
    durationMs: round(durationMs),
    heapDeltaBytes: after.heapUsed - before.heapUsed,
    rssDeltaBytes: after.rss - before.rss,
  };
  memory[name] = after;
  return value;
}

function summarizeMemory(samples, start) {
  const values = Object.values(samples);
  return {
    start,
    end: values.at(-1) ?? start,
    maxHeapUsedBytes: Math.max(start.heapUsed, ...values.map((item) => item.heapUsed)),
    maxRssBytes: Math.max(start.rss, ...values.map((item) => item.rss)),
    maxArrayBuffersBytes: Math.max(start.arrayBuffers, ...values.map((item) => item.arrayBuffers)),
  };
}

function memorySnapshot() {
  const memory = process.memoryUsage();
  return {
    rss: memory.rss,
    heapTotal: memory.heapTotal,
    heapUsed: memory.heapUsed,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers,
  };
}

function requireSuccess(result, label) {
  if (!result?.ok) throw new Error(`${label} failed: ${result?.error ?? 'unknown error'}`);
}

function maybeGc() {
  if (typeof global.gc === 'function') global.gc();
}

function normalizeRowCounts(values) {
  if (!Array.isArray(values) || !values.length) throw new Error('rowCounts must contain at least one row count.');
  return values.map((value) => positiveInteger(value, 'rowCount'));
}

function positiveInteger(value, field) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${field} must be a positive integer.`);
  return number;
}

function median(values) {
  const sorted = values.map(Number).sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return round(value);
}

function round(value) {
  return Math.round(Number(value) * 1000) / 1000;
}

export function parseBenchmarkArgs(argv = process.argv.slice(2)) {
  const options = {
    rowCounts: [...DEFAULT_BENCHMARK_ROWS],
    iterations: DEFAULT_BENCHMARK_ITERATIONS,
    includeXlsx: true,
    output: null,
  };
  for (const argument of argv) {
    if (argument.startsWith('--rows=')) {
      options.rowCounts = argument.slice('--rows='.length).split(',').filter(Boolean).map(Number);
    } else if (argument.startsWith('--iterations=')) {
      options.iterations = Number(argument.slice('--iterations='.length));
    } else if (argument.startsWith('--output=')) {
      options.output = argument.slice('--output='.length);
    } else if (argument === '--skip-xlsx') {
      options.includeXlsx = false;
    } else if (argument === '--include-250k') {
      options.rowCounts = [...new Set([...options.rowCounts, OPTIONAL_LARGE_BENCHMARK_ROWS])];
    } else {
      throw new Error(`Unknown benchmark argument: ${argument}`);
    }
  }
  options.rowCounts = normalizeRowCounts(options.rowCounts);
  options.iterations = positiveInteger(options.iterations, 'iterations');
  return options;
}

async function main() {
  const options = parseBenchmarkArgs();
  const result = await runRecurringWorkflowBenchmark(options);
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (options.output) await writeFile(resolve(options.output), text, 'utf8');
  process.stdout.write(text);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
