import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  BENCHMARK_REFRESH_DATE,
  generateApRows,
} from './benchmark-recurring-workflow.mjs';
import { parseFlow } from '../web/core/flow.js';
import {
  createEmptyProject,
  createQuery,
  createSource,
  getCurrentSnapshot,
  parseProject,
  refreshQuery,
  serializeProject,
} from '../web/core/workbook.js';
import {
  normalizeProject,
  projectContentSignature,
} from '../web/core/project-format.js';
import {
  applyCalculatedColumns,
  applyPipeline,
} from '../web/core/transforms.js';
import { reconcileOverlays, validateKeys } from '../web/core/reconcile.js';
import {
  clone,
  sha256,
  stableStringify,
} from '../web/core/utils.js';
import { sampleFlow, sampleRows } from '../web/sample-data.js';

export const PROJECT_SCALE_PROFILE_VERSION = 1;
export const DEFAULT_PROJECT_SCALE_ROWS = Object.freeze([10_000, 100_000]);
export const OPTIONAL_PROJECT_SCALE_ROWS = 250_000;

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

export async function runProjectScaleProfile(options = {}) {
  const rowCounts = normalizeRowCounts(options.rowCounts ?? DEFAULT_PROJECT_SCALE_ROWS);
  const iterations = positiveInteger(options.iterations ?? 1, 'iterations');
  const scales = [];
  for (const rowCount of rowCounts) {
    const runs = [];
    for (let iteration = 1; iteration <= iterations; iteration += 1) {
      maybeGc();
      runs.push(await runProjectScaleProbe({ rowCount, iteration }));
    }
    scales.push({
      rowCount,
      iterations,
      summary: summarizeRuns(runs),
      runs,
    });
  }
  return {
    profileVersion: PROJECT_SCALE_PROFILE_VERSION,
    generatedAt: new Date().toISOString(),
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      gcAvailable: typeof global.gc === 'function',
    },
    configuration: { rowCounts, iterations },
    scope: {
      measurementOnly: true,
      projectFormatChanged: false,
      publicationAuthorityChanged: false,
      storageImplementationChanged: false,
      nativeExecutionChanged: false,
    },
    scales,
  };
}

export async function runProjectScaleProbe({ rowCount, iteration = 1 } = {}) {
  rowCount = positiveInteger(rowCount, 'rowCount');
  const timings = {};
  const memory = {};
  let rows = generateApRows(rowCount);

  const project = createEmptyProject(`AP project-scale profile ${rowCount}`);
  const source = await measure(timings, memory, 'createSource', () => createSource({
    id: SOURCE_ID,
    name: SOURCE_NAME,
    fileName: 'profile-ap-aging.csv',
    format: 'csv',
    rows,
    columns: SOURCE_COLUMNS,
  }));
  project.sources.push(source);
  rows = null;
  const query = createQuery(source, 'Open Invoice Review', sampleFlow);
  query.table.calculatedColumns = CALCULATED_COLUMNS.map((column) => ({ ...column }));
  project.queries.push(query);
  project.active.sourceId = source.id;
  project.active.queryId = query.id;

  await measure(timings, memory, 'projectCloneBeforeRefresh', () => clone(project));

  const parsed = parseFlow(query.flowText);
  if (!parsed.valid) throw new Error('Representative Flow did not parse.');
  const context = { refreshDate: BENCHMARK_REFRESH_DATE };

  let pipeline = await measure(timings, memory, 'flowPipeline', () => (
    applyPipeline({ rows: source.rows, columns: source.columns }, parsed.steps, context)
  ));
  const fatal = pipeline.diagnostics.find((item) => item.severity === 'error');
  if (fatal) throw new Error(`Representative Flow failed: ${fatal.message}`);

  let calculated = await measure(timings, memory, 'calculatedColumns', () => (
    applyCalculatedColumns(pipeline.rows, query.table.calculatedColumns, context)
  ));
  const keyColumns = pipeline.keyColumns.length ? pipeline.keyColumns : query.table.keyColumns;
  const keyValidation = await measure(timings, memory, 'keyValidation', () => (
    validateKeys(calculated.rows, keyColumns)
  ));
  if (!keyValidation.valid) throw new Error(`Representative key validation failed: ${keyValidation.message}`);

  let reconciliation = await measure(timings, memory, 'overlayReconciliation', () => (
    reconcileOverlays(calculated.rows, keyColumns, query.table.overlays, query.table.orphans)
  ));
  if (!reconciliation.valid) throw new Error('Representative overlay reconciliation failed.');

  let snapshotPayload = {
    sourceFingerprint: source.fingerprint,
    flowText: query.flowText,
    refreshDate: BENCHMARK_REFRESH_DATE,
    rows: calculated.rows,
    columns: [
      ...pipeline.columns,
      ...query.table.calculatedColumns.map((column) => column.name)
        .filter((name) => !pipeline.columns.includes(name)),
    ],
    keyColumns,
  };
  let snapshotText = await measure(timings, memory, 'snapshotStableSerialization', () => (
    stableStringify(snapshotPayload)
  ));
  await measure(timings, memory, 'snapshotHash', () => sha256(snapshotText));
  pipeline = null;
  calculated = null;
  reconciliation = null;
  snapshotPayload = null;
  snapshotText = null;
  maybeGc();

  const refresh = await measure(timings, memory, 'refreshQueryTotal', () => (
    refreshQuery(project, query.id, null, {
      refreshDate: BENCHMARK_REFRESH_DATE,
      allowUnsafeKey: false,
    })
  ));
  if (!refresh.ok) throw new Error(refresh.error ?? 'Representative refresh failed.');
  const refreshedProject = refresh.project;
  const snapshot = getCurrentSnapshot(refreshedProject);
  if (!snapshot) throw new Error('Representative refresh produced no snapshot.');

  await measure(timings, memory, 'projectCloneAfterRefresh', () => clone(refreshedProject));
  await measure(timings, memory, 'projectNormalize', () => normalizeProject(refreshedProject));
  const contentSignatureBytes = await measure(timings, memory, 'projectContentSignature', () => (
    new TextEncoder().encode(projectContentSignature(refreshedProject)).byteLength
  ));
  const portableText = await measure(timings, memory, 'portableSerialization', () => (
    serializeProject(refreshedProject)
  ));
  const reopened = await measure(timings, memory, 'portableReopen', () => parseProject(portableText));
  const reopenedSource = reopened.sources.find((item) => item.id === source.id);
  if (reopenedSource?.rowCount !== rowCount || reopenedSource?.rows?.length !== rowCount) {
    throw new Error('Project-scale portable reopen row count mismatch.');
  }

  const componentProbeMs = [
    'projectCloneBeforeRefresh',
    'flowPipeline',
    'calculatedColumns',
    'keyValidation',
    'overlayReconciliation',
    'snapshotStableSerialization',
    'snapshotHash',
  ].reduce((sum, name) => sum + timings[name].durationMs, 0);

  return {
    rowCount,
    iteration,
    sourceRows: source.rowCount,
    outputRows: snapshot.rowCount,
    portableBytes: new TextEncoder().encode(portableText).byteLength,
    contentSignatureBytes,
    refresh: {
      totalMs: round(timings.refreshQueryTotal.durationMs),
      componentProbeMs: round(componentProbeMs),
      unclassifiedVsProbeMs: round(Math.max(0, timings.refreshQueryTotal.durationMs - componentProbeMs)),
      flowMetricsMs: round((snapshot.metrics ?? []).reduce((sum, metric) => sum + Number(metric.durationMs ?? 0), 0)),
    },
    portable: {
      serializationMs: round(timings.portableSerialization.durationMs),
      reopenMs: round(timings.portableReopen.durationMs),
      normalizedRows: reopenedSource.rows.length,
    },
    timings,
    memory: summarizeMemory(memory),
  };
}

function summarizeRuns(runs) {
  const names = [...new Set(runs.flatMap((run) => Object.keys(run.timings)))];
  const medianTimingsMs = Object.fromEntries(names.map((name) => [
    name,
    median(runs.map((run) => run.timings[name]?.durationMs ?? 0)),
  ]));
  return {
    medianRefreshTotalMs: median(runs.map((run) => run.refresh.totalMs)),
    medianFlowMetricsMs: median(runs.map((run) => run.refresh.flowMetricsMs)),
    medianPortableSerializationMs: median(runs.map((run) => run.portable.serializationMs)),
    medianPortableReopenMs: median(runs.map((run) => run.portable.reopenMs)),
    medianPortableBytes: median(runs.map((run) => run.portableBytes)),
    maxHeapUsedBytes: Math.max(...runs.map((run) => run.memory.maxHeapUsedBytes)),
    maxRssBytes: Math.max(...runs.map((run) => run.memory.maxRssBytes)),
    medianTimingsMs,
  };
}

async function measure(timings, memory, name, fn) {
  const before = process.memoryUsage();
  const start = performance.now();
  const value = await fn();
  const after = process.memoryUsage();
  timings[name] = {
    durationMs: round(performance.now() - start),
    heapDeltaBytes: after.heapUsed - before.heapUsed,
    rssDeltaBytes: after.rss - before.rss,
  };
  memory[name] = after;
  return value;
}

function summarizeMemory(samples) {
  const values = Object.values(samples);
  return {
    maxHeapUsedBytes: values.length ? Math.max(...values.map((item) => item.heapUsed)) : 0,
    maxRssBytes: values.length ? Math.max(...values.map((item) => item.rss)) : 0,
    maxArrayBuffersBytes: values.length ? Math.max(...values.map((item) => item.arrayBuffers)) : 0,
  };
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
  return round(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

function round(value) {
  return Math.round(Number(value) * 1000) / 1000;
}

function maybeGc() {
  if (typeof global.gc === 'function') global.gc();
}

export function parseProjectScaleArgs(argv = process.argv.slice(2)) {
  const options = {
    rowCounts: [...DEFAULT_PROJECT_SCALE_ROWS],
    iterations: 1,
    output: null,
  };
  for (const argument of argv) {
    if (argument.startsWith('--rows=')) {
      options.rowCounts = argument.slice('--rows='.length).split(',').filter(Boolean).map(Number);
    } else if (argument.startsWith('--iterations=')) {
      options.iterations = Number(argument.slice('--iterations='.length));
    } else if (argument.startsWith('--output=')) {
      options.output = argument.slice('--output='.length);
    } else if (argument === '--include-250k') {
      options.rowCounts = [...new Set([...options.rowCounts, OPTIONAL_PROJECT_SCALE_ROWS])];
    } else {
      throw new Error(`Unknown project-scale argument: ${argument}`);
    }
  }
  options.rowCounts = normalizeRowCounts(options.rowCounts);
  options.iterations = positiveInteger(options.iterations, 'iterations');
  return options;
}

async function main() {
  const options = parseProjectScaleArgs();
  const result = await runProjectScaleProfile(options);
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
