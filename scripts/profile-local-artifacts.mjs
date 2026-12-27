import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  BENCHMARK_REFRESH_DATE,
  buildChangedRows,
  generateApRows,
} from './benchmark-recurring-workflow.mjs';
import {
  createEmptyProject,
  createQuery,
  createSource,
  getCurrentSnapshot,
  refreshQuery,
  replaceSourceVersion,
  serializeProject,
} from '../web/core/workbook.js';
import { partitionProjectArtifacts, rehydrateProjectArtifacts } from '../web/core/local-project-artifacts.js';
import { makeRowKey, setOverlayValue } from '../web/core/reconcile.js';
import { stableStringify } from '../web/core/utils.js';
import { sampleFlow, sampleRows } from '../web/sample-data.js';

// Measurement only: no IndexedDB, native calls, project file mutations,
// installation, network requests, or new portable-project format.
export const LOCAL_ARTIFACT_PROFILE_VERSION = 1;
export const DEFAULT_LOCAL_ARTIFACT_ROWS = Object.freeze([10_000, 25_000]);
export const MAX_LOCAL_ARTIFACT_ROWS = 50_000;
export const MAX_PROFILE_RSS_MIB = 3_072;

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_ID = 'source_ap_aging';
const COLUMNS = Object.freeze(Object.keys(sampleRows[0]));
const CALCULATED_COLUMNS = Object.freeze([
  { id: 'calc_age_days', name: 'age_days', formula: 'DAYS(REFRESH_DATE(), [due_date])', type: 'number' },
  {
    id: 'calc_status',
    name: 'aging_status',
    formula: 'IF([age_days] > 90, "Critical", IF([age_days] > 60, "Review", IF([age_days] > 30, "Monitor", "Current")))',
    type: 'text',
  },
]);
const REVIEW_COLUMNS = Object.freeze([
  { id: 'overlay_approved', name: 'approved', type: 'boolean', defaultValue: false },
  { id: 'overlay_note', name: 'reviewer_note', type: 'text', defaultValue: null },
]);

export async function runLocalArtifactProfile(options = {}) {
  const rowCounts = validateRows(options.rowCounts ?? DEFAULT_LOCAL_ARTIFACT_ROWS, options.allow50k === true);
  const iterations = positiveInteger(options.iterations ?? 1, 'iterations', 3);
  const chunkRows = positiveInteger(options.chunkRows ?? 256, 'chunkRows', 1_000);
  const rssLimitMiB = positiveInteger(options.rssLimitMiB ?? MAX_PROFILE_RSS_MIB, 'rssLimitMiB', MAX_PROFILE_RSS_MIB);
  const result = {
    profileVersion: LOCAL_ARTIFACT_PROFILE_VERSION,
    generatedAt: new Date().toISOString(),
    runtime: { node: process.version, platform: process.platform, arch: process.arch, gcAvailable: typeof global.gc === 'function' },
    configuration: { rowCounts, iterations, chunkRows, rssLimitMiB },
    authority: { measurementOnly: true, productionStorageChanged: false, portableProjectFormatChanged: false, nativeAuthorityChanged: false },
    scales: [],
  };
  for (const rowCount of rowCounts) {
    const runs = [];
    for (let iteration = 1; iteration <= iterations; iteration += 1) {
      if (typeof global.gc === 'function') global.gc();
      runs.push(await runLocalArtifactScaleCase({ rowCount, chunkRows, rssLimitMiB, iteration }));
    }
    const median = (values) => {
      const ordered = [...values].sort((left, right) => left - right);
      const i = Math.floor(ordered.length / 2);
      return round(ordered.length % 2 ? ordered[i] : (ordered[i - 1] + ordered[i]) / 2);
    };
    const phaseNames = Object.keys(runs[0].timingsMs);
    result.scales.push({
      rowCount,
      iterations,
      medianTimingsMs: Object.fromEntries(phaseNames.map((name) => [name, median(runs.map((run) => run.timingsMs[name]))])),
      maxObservedHeapUsedBytes: Math.max(...runs.map((run) => run.memory.maxObservedHeapUsedBytes)),
      maxObservedRssBytes: Math.max(...runs.map((run) => run.memory.maxObservedRssBytes)),
      runs,
    });
  }
  return result;
}

export async function runLocalArtifactScaleCase({ rowCount, chunkRows = 256, rssLimitMiB = MAX_PROFILE_RSS_MIB, iteration = 1 } = {}) {
  rowCount = positiveInteger(rowCount, 'rowCount', MAX_LOCAL_ARTIFACT_ROWS);
  chunkRows = positiveInteger(chunkRows, 'chunkRows', 1_000);
  rssLimitMiB = positiveInteger(rssLimitMiB, 'rssLimitMiB', MAX_PROFILE_RSS_MIB);
  iteration = positiveInteger(iteration, 'iteration', 3);
  const timingsMs = {};
  const memorySamples = [];
  const rssLimitBytes = rssLimitMiB * 1024 * 1024;

  async function measure(name, work) {
    const start = performance.now();
    const result = await work();
    timingsMs[name] = round(performance.now() - start);
    const used = process.memoryUsage();
    memorySamples.push({ phase: name, heapUsedBytes: used.heapUsed, rssBytes: used.rss });
    if (used.rss > rssLimitBytes) throw new Error('Local artifact scale profile safety stop after ' + name + '.');
    return result;
  }
  let fixtureRows = await measure('generateFixture', () => generateApRows(rowCount));
  let project = await measure('createSource', async () => {
    const created = createEmptyProject('Synthetic AP artifact scale');
    created.settings.snapshotLimit = 3;
    const source = await createSource({
      id: SOURCE_ID,
      name: 'Synthetic AP Aging',
      fileName: 'synthetic-ap.csv',
      format: 'csv',
      rows: fixtureRows,
      columns: COLUMNS,
    });
    created.sources.push(source);
    const query = createQuery(source, 'Synthetic Open Invoice Review', sampleFlow);
    query.table.calculatedColumns = CALCULATED_COLUMNS.map((item) => ({ ...item }));
    query.table.overlayColumns = REVIEW_COLUMNS.map((item) => ({ ...item }));
    created.queries.push(query);
    created.active.sourceId = source.id;
    created.active.queryId = query.id;
    return created;
  });
  const refreshOptions = { refreshDate: BENCHMARK_REFRESH_DATE, allowUnsafeKey: false };
  const initiallyRefreshed = await measure('initialRefresh', () => refreshQuery(project, project.active.queryId, null, refreshOptions));
  if (!initiallyRefreshed.ok) throw new Error('Initial synthetic artifact refresh failed.');
  project = initiallyRefreshed.project;

  const reviewed = [];
  const query = project.queries[0];
  const snapshot = getCurrentSnapshot(project);
  const target = Math.min(200, snapshot.rows.length);
  if (target < 1) throw new Error('Synthetic artifact fixture produced no reviewed rows.');
  const stride = Math.max(1, Math.floor(snapshot.rows.length / target));
  for (let index = 0; index < snapshot.rows.length && reviewed.length < target; index += stride) {
    const row = snapshot.rows[index];
    const key = makeRowKey(row, query.table.keyColumns);
    if (!key || !row.invoice_id) throw new Error('Synthetic artifact fixture has no stable review key.');
    const note = 'synthetic-review-' + (reviewed.length + 1);
    query.table.overlays = setOverlayValue(query.table.overlays, key, 'overlay_approved', true);
    query.table.overlays = setOverlayValue(query.table.overlays, key, 'overlay_note', note);
    reviewed.push({ invoiceId: row.invoice_id, key, note });
  }
  if (reviewed.length !== target) throw new Error('Synthetic artifact fixture review count mismatch.');

  let changedRows = await measure('generateChangedRows', () => buildChangedRows(
    fixtureRows,
    reviewed.map((item) => item.invoiceId),
    rowCount,
  ));
  const changed = await measure('changedSourceRefresh', () => replaceSourceVersion(
    project,
    SOURCE_ID,
    { name: 'Synthetic AP Aging', fileName: 'synthetic-ap-changed.csv', format: 'csv', rows: changedRows.rows, columns: COLUMNS },
    refreshOptions,
  ));
  if (!changed.ok) throw new Error('Changed synthetic artifact refresh failed.');
  project = changed.project;
  const removed = new Set(changedRows.deletedInvoiceIds);
  const changedQuery = project.queries[0];
  for (const item of reviewed) {
    const values = removed.has(item.invoiceId) ? changedQuery.table.orphans[item.key] : changedQuery.table.overlays[item.key];
    if (values?.overlay_note !== item.note || values?.overlay_approved !== true) {
      throw new Error('Changed-source keyed review or orphan invariant failed.');
    }
  }

  const restored = await measure('restoredSourceRefresh', () => replaceSourceVersion(
    project,
    SOURCE_ID,
    { name: 'Synthetic AP Aging', fileName: 'synthetic-ap-restored.csv', format: 'csv', rows: fixtureRows, columns: COLUMNS },
    refreshOptions,
  ));
  if (!restored.ok) throw new Error('Restored synthetic artifact refresh failed.');
  project = restored.project;
  fixtureRows = null;
  changedRows = null;
  const finalQuery = project.queries[0];
  if (finalQuery.snapshots.length !== 3 || project.sources[0].rows.length !== rowCount
      || Object.keys(finalQuery.table.orphans).length !== 0) {
    throw new Error('Synthetic artifact fixture snapshots, source rows or restored orphans are inconsistent.');
  }
  for (const item of reviewed) {
    const values = finalQuery.table.overlays[item.key];
    if (values?.overlay_note !== item.note || values?.overlay_approved !== true) {
      throw new Error('Restored synthetic review values do not match stable keys.');
    }
  }

  const before = await measure('portableDigestBefore', () => portableFingerprint(project));
  const separated = await measure('partition', () => partitionProjectArtifacts(project, { chunkRows }));
  const stats = summarizeArtifactSizes(separated);
  const reconstructed = await measure('rehydrate', () => rehydrateProjectArtifacts(separated));
  const after = await measure('portableDigestAfter', () => portableFingerprint(reconstructed));
  if (before.digest !== after.digest || before.bytes !== after.bytes) {
    throw new Error('Synthetic v2 portable-project digest/size changed after artifact round-trip.');
  }
  if (reconstructed.queries[0].currentSnapshotId !== finalQuery.currentSnapshotId
      || reconstructed.queries[0].snapshots.length !== 3) {
    throw new Error('Synthetic current snapshot identity changed after artifact rehydration.');
  }

  return {
    rowCount,
    iteration,
    snapshotCount: finalQuery.snapshots.length,
    reviewedRows: reviewed.length,
    deletedReviewRows: removed.size,
    orphanCountAfterRestore: Object.keys(finalQuery.table.orphans).length,
    exactPortableDigestMatched: true,
    portableBytes: before.bytes,
    ...stats,
    timingsMs,
    memory: {
      sampled: true,
      maxObservedHeapUsedBytes: Math.max(...memorySamples.map((sample) => sample.heapUsedBytes)),
      maxObservedRssBytes: Math.max(...memorySamples.map((sample) => sample.rssBytes)),
      samples: memorySamples,
    },
  };
}

function portableFingerprint(project) {
  const text = serializeProject(project);
  return { digest: createHash('sha256').update(text, 'utf8').digest('hex'), bytes: Buffer.byteLength(text, 'utf8') };
}

function summarizeArtifactSizes({ manifest, artifacts }) {
  let referencedChunks = 0;
  let referencedChunkBytes = 0;
  const snapshotOwners = manifest.parts.filter((part) => part.owner === 'snapshot').length;
  const sourceOwners = manifest.parts.filter((part) => part.owner === 'source').length;
  for (const part of manifest.parts) {
    for (const chunk of part.chunks) {
      referencedChunks += 1;
      referencedChunkBytes += artifacts.get(chunk.digest).bytes;
    }
  }
  const uniqueChunkBytes = [...artifacts.values()].reduce((total, artifact) => total + artifact.bytes, 0);
  return {
    sourceOwners,
    snapshotOwners,
    manifestBytes: Buffer.byteLength(stableStringify(manifest), 'utf8'),
    uniqueChunkCount: artifacts.size,
    referencedChunkCount: referencedChunks,
    reusedChunkReferences: referencedChunks - artifacts.size,
    uniqueChunkBytes,
    referencedChunkBytes,
    estimatedManifestAndUniqueChunkBytes: Buffer.byteLength(stableStringify(manifest), 'utf8') + uniqueChunkBytes,
  };
}

export function parseLocalArtifactProfileArgs(args = process.argv.slice(2)) {
  const options = { rowCounts: [...DEFAULT_LOCAL_ARTIFACT_ROWS], iterations: 1, chunkRows: 256, allow50k: false, rssLimitMiB: MAX_PROFILE_RSS_MIB, output: null };
  for (const value of args) {
    if (value.startsWith('--rows=')) options.rowCounts = value.slice(7).split(',').map(Number);
    else if (value.startsWith('--iterations=')) options.iterations = Number(value.slice(13));
    else if (value.startsWith('--chunk-rows=')) options.chunkRows = Number(value.slice(13));
    else if (value.startsWith('--rss-limit-mib=')) options.rssLimitMiB = Number(value.slice(16));
    else if (value.startsWith('--output=')) options.output = value.slice(9);
    else if (value === '--allow-50k') options.allow50k = true;
    else throw new Error('Unknown local artifact profile argument.');
  }
  options.rowCounts = validateRows(options.rowCounts, options.allow50k);
  options.iterations = positiveInteger(options.iterations, 'iterations', 3);
  options.chunkRows = positiveInteger(options.chunkRows, 'chunkRows', 1_000);
  options.rssLimitMiB = positiveInteger(options.rssLimitMiB, 'rssLimitMiB', MAX_PROFILE_RSS_MIB);
  if (options.output !== null) {
    if (!isAbsolute(options.output)) throw new Error('Artifact evidence output must use an absolute external path.');
    const selected = resolve(options.output);
    const rel = relative(PROJECT_ROOT, selected);
    if (rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))) {
      throw new Error('Artifact evidence output must be outside the repository.');
    }
  }
  return options;
}

function validateRows(rows, allow50k) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('Provide one or more bounded row counts.');
  const result = [...new Set(rows.map((value) => positiveInteger(value, 'rows', MAX_LOCAL_ARTIFACT_ROWS)))].sort((a, b) => a - b);
  if (result.includes(50_000) && !allow50k) throw new Error('50K profiling requires explicit --allow-50k consent.');
  return result;
}

function positiveInteger(value, name, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(name + ' must be a positive bounded integer.');
  return value;
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

async function main() {
  const options = parseLocalArtifactProfileArgs();
  const result = await runLocalArtifactProfile(options);
  const output = JSON.stringify(result, null, 2) + '\n';
  if (options.output !== null) await writeFile(resolve(options.output), output, { encoding: 'utf8', flag: 'wx' });
  process.stdout.write(output);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Local artifact profile failed.');
    process.exitCode = 1;
  });
}
