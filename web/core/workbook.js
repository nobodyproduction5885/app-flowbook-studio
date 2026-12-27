import { createId, clone, collectColumns, inferSchema, sha256, stableStringify } from './utils.js';
import {
  DEFAULT_PROJECT_ACTIVE,
  DEFAULT_PROJECT_SETTINGS,
  DEFAULT_PROJECT_UI,
  PROJECT_FORMAT_VERSION,
  PROJECT_KIND,
  normalizeProject,
  serializePortableProject,
} from './project-format.js';
import { parseFlow, formatFlow } from './flow.js';
import { applyPipeline, applyCalculatedColumns } from './transforms.js';
import { applyOverlays, reconcileOverlays, validateKeys } from './reconcile.js';
import { sampleRows, sampleFlow } from '../sample-data.js';

export { PROJECT_FORMAT_VERSION };

export function createEmptyProject(name = 'Untitled Flowbook') {
  const now = new Date().toISOString();
  return {
    kind: PROJECT_KIND,
    formatVersion: PROJECT_FORMAT_VERSION,
    revision: 0,
    id: createId('project'),
    name,
    createdAt: now,
    updatedAt: now,
    settings: { ...DEFAULT_PROJECT_SETTINGS },
    sources: [],
    queries: [],
    reports: [],
    refreshRuns: [],
    active: { ...DEFAULT_PROJECT_ACTIVE },
    ui: { ...DEFAULT_PROJECT_UI },
  };
}

export async function createSampleProject() {
  const project = createEmptyProject('Accounts Payable Review');
  const source = await createSource({
    id: 'source_ap_aging',
    name: 'AP Aging Export',
    fileName: 'ap-aging-sample.csv',
    format: 'csv',
    rows: clone(sampleRows),
    columns: collectColumns(sampleRows),
  });
  project.sources.push(source);
  const query = createQuery(source, 'Open Invoice Review', sampleFlow);
  query.table.calculatedColumns = [
    { id: 'calc_age_days', name: 'age_days', formula: 'DAYS(REFRESH_DATE(), [due_date])', type: 'number' },
    { id: 'calc_status', name: 'aging_status', formula: 'IF([age_days] > 90, "Critical", IF([age_days] > 60, "Review", IF([age_days] > 30, "Monitor", "Current")))', type: 'text' },
  ];
  query.table.overlayColumns = [
    { id: 'overlay_approved', name: 'approved', type: 'boolean', defaultValue: false },
    { id: 'overlay_note', name: 'reviewer_note', type: 'text', defaultValue: null },
  ];
  project.queries.push(query);
  project.active.sourceId = source.id;
  project.active.queryId = query.id;
  const refreshed = await refreshQuery(project, query.id, null, { refreshDate: '2026-08-22T12:00:00.000Z', allowUnsafeKey: false });
  if (!refreshed.ok) throw new Error(refreshed.error ?? 'Unable to create sample project');
  return refreshed.project;
}

export async function createSource({ id = createId('source'), name, fileName, format, rows, columns, profile = {}, parts = [], batch = null }) {
  const normalizedRows = clone(rows ?? []);
  const normalizedColumns = columns?.length ? [...columns] : collectColumns(normalizedRows);
  return {
    id,
    name: name || fileName || 'Imported source',
    fileName: fileName ?? null,
    format: format ?? 'unknown',
    rows: normalizedRows,
    columns: normalizedColumns,
    schema: inferSchema(normalizedRows, normalizedColumns),
    profile: {
      skipRows: 0,
      hasHeader: true,
      delimiter: null,
      sheet: null,
      schemaPolicy: 'union',
      includeSourceColumns: true,
      ...profile,
    },
    fingerprint: await sha256(stableStringify({ columns: normalizedColumns, rows: normalizedRows })),
    importedAt: new Date().toISOString(),
    rowCount: normalizedRows.length,
    parts: clone(parts ?? []),
    batch: batch ? clone(batch) : null,
  };
}

export function createQuery(source, name = null, flowText = null) {
  const queryId = createId('query');
  return {
    id: queryId,
    name: name ?? `${source.name} Query`,
    sourceId: source.id,
    flowText: flowText ?? formatFlow(source.id, []),
    table: {
      keyColumns: [],
      calculatedColumns: [],
      overlayColumns: [],
      overlays: {},
      orphans: {},
    },
    snapshots: [],
    currentSnapshotId: null,
    lastRefreshStatus: 'never',
    lastRefreshAt: null,
  };
}

export async function addSourceToProject(project, sourceInput, { createDefaultQuery = true } = {}) {
  const next = clone(project);
  const source = await createSource(sourceInput);
  next.sources.push(source);
  next.active.sourceId = source.id;
  if (createDefaultQuery) {
    const query = createQuery(source);
    next.queries.push(query);
    next.active.queryId = query.id;
  }
  touchProject(next);
  return next;
}

export async function replaceSourceVersion(project, sourceId, sourceInput, options = {}) {
  const current = project.sources.find((source) => source.id === sourceId);
  if (!current) return { ok: false, error: `Source not found: ${sourceId}`, project };
  const candidate = await createSource({ ...sourceInput, id: sourceId, name: sourceInput.name ?? current.name });
  const dependentQueries = project.queries.filter((query) => query.sourceId === sourceId);
  let next = clone(project);
  const results = [];
  for (const query of dependentQueries) {
    const result = await refreshQuery(next, query.id, candidate, options);
    results.push(result);
    if (!result.ok) return { ok: false, error: result.error, diagnostics: result.diagnostics, project, results };
    next = result.project;
  }
  if (!dependentQueries.length) {
    next.sources = next.sources.map((source) => source.id === sourceId ? candidate : source);
  }
  touchProject(next);
  return { ok: true, project: next, results };
}

export async function refreshQuery(project, queryId, candidateSource = null, options = {}) {
  const next = clone(project);
  const query = next.queries.find((item) => item.id === queryId);
  if (!query) return { ok: false, error: `Query not found: ${queryId}`, project };
  const parsed = parseFlow(query.flowText);
  if (!parsed.valid) return recordFailedRefresh(project, queryId, 'Flow query contains errors.', parsed.diagnostics);
  const source = candidateSource
    ?? next.sources.find((item) => item.id === parsed.sourceRef || item.name === parsed.sourceRef)
    ?? next.sources.find((item) => item.id === query.sourceId);
  if (!source) return recordFailedRefresh(project, queryId, `Source not found: ${parsed.sourceRef}`, parsed.diagnostics);

  const refreshDate = options.refreshDate
    ?? next.settings.deterministicRefreshDate
    ?? new Date().toISOString();
  const runId = createId('refresh');
  const startedAt = new Date().toISOString();
  const context = { refreshDate };
  const pipeline = applyPipeline({ rows: source.rows, columns: source.columns }, parsed.steps, context);
  const fatal = pipeline.diagnostics.find((item) => item.severity === 'error');
  if (fatal) return recordFailedRefresh(project, queryId, fatal.message, pipeline.diagnostics, { runId, startedAt });

  const keyColumns = pipeline.keyColumns.length ? pipeline.keyColumns : query.table.keyColumns;
  const calculated = applyCalculatedColumns(pipeline.rows, query.table.calculatedColumns, context);
  const keyValidation = validateKeys(calculated.rows, keyColumns);
  const hasOverlayWork = Object.keys(query.table.overlays ?? {}).length > 0 || Object.keys(query.table.orphans ?? {}).length > 0;
  const overlaysConfigured = query.table.overlayColumns.length > 0;
  if (!keyValidation.valid && (hasOverlayWork || (overlaysConfigured && !options.allowUnsafeKey))) {
    return recordFailedRefresh(
      project,
      queryId,
      `Refresh blocked: ${keyValidation.message}`,
      [...pipeline.diagnostics, { severity: 'error', op: 'key', message: keyValidation.message }],
      { runId, startedAt },
    );
  }

  const reconciliation = keyValidation.valid
    ? reconcileOverlays(calculated.rows, keyColumns, query.table.overlays, query.table.orphans)
    : {
        valid: false,
        validation: keyValidation,
        overlays: query.table.overlays,
        orphans: query.table.orphans,
        stats: { matched: 0, newRows: calculated.rows.length, orphaned: Object.keys(query.table.orphans ?? {}).length, recovered: 0 },
      };

  const snapshotId = createId('snapshot');
  const snapshotPayload = {
    sourceFingerprint: source.fingerprint,
    flowText: query.flowText,
    refreshDate,
    rows: calculated.rows,
    columns: [...pipeline.columns, ...query.table.calculatedColumns.map((column) => column.name).filter((name) => !pipeline.columns.includes(name))],
    keyColumns,
  };
  const fingerprint = await sha256(stableStringify(snapshotPayload));
  const completedAt = new Date().toISOString();
  const snapshot = {
    id: snapshotId,
    createdAt: completedAt,
    refreshDate,
    sourceId: source.id,
    sourceFingerprint: source.fingerprint,
    fingerprint,
    columns: snapshotPayload.columns,
    rows: calculated.rows,
    rowCount: calculated.rows.length,
    metrics: pipeline.metrics,
    diagnostics: [...pipeline.diagnostics, ...calculated.errors.map((error) => ({ severity: 'warning', op: 'calculated_column', message: `${error.column}: ${error.message}` }))],
    validations: pipeline.validations,
    keyValidation: serializableKeyValidation(keyValidation),
    reconciliation: reconciliation.stats,
  };

  if (candidateSource) {
    next.sources = next.sources.map((item) => item.id === source.id ? source : item);
  }
  query.sourceId = source.id;
  query.table.keyColumns = keyColumns;
  query.table.overlays = reconciliation.overlays;
  query.table.orphans = reconciliation.orphans;
  query.snapshots.unshift(snapshot);
  query.snapshots = query.snapshots.slice(0, Math.max(1, next.settings.snapshotLimit ?? 10));
  query.currentSnapshotId = snapshotId;
  query.lastRefreshStatus = 'success';
  query.lastRefreshAt = completedAt;
  next.refreshRuns.unshift({
    id: runId,
    queryId,
    queryName: query.name,
    sourceId: source.id,
    startedAt,
    completedAt,
    status: 'success',
    rowsRead: source.rows.length,
    rowsWritten: snapshot.rowCount,
    sourceFingerprint: source.fingerprint,
    snapshotFingerprint: fingerprint,
    diagnostics: snapshot.diagnostics,
    reconciliation: reconciliation.stats,
  });
  next.refreshRuns = next.refreshRuns.slice(0, 100);
  touchProject(next);
  return { ok: true, project: next, snapshot, diagnostics: snapshot.diagnostics };
}

function recordFailedRefresh(project, queryId, error, diagnostics = [], metadata = {}) {
  const next = clone(project);
  const query = next.queries.find((item) => item.id === queryId);
  const completedAt = new Date().toISOString();
  if (query) {
    query.lastRefreshStatus = 'failed';
    query.lastRefreshAt = completedAt;
  }
  next.refreshRuns.unshift({
    id: metadata.runId ?? createId('refresh'),
    queryId,
    queryName: query?.name ?? queryId,
    sourceId: query?.sourceId ?? null,
    startedAt: metadata.startedAt ?? completedAt,
    completedAt,
    status: 'failed',
    error,
    diagnostics,
  });
  next.refreshRuns = next.refreshRuns.slice(0, 100);
  touchProject(next);
  return { ok: false, error, diagnostics, project: next };
}

export function getCurrentSnapshot(project, queryId = project.active.queryId) {
  const query = project.queries.find((item) => item.id === queryId);
  if (!query) return null;
  return query.snapshots.find((snapshot) => snapshot.id === query.currentSnapshotId) ?? query.snapshots[0] ?? null;
}

export function getMaterializedTable(project, queryId = project.active.queryId) {
  const query = project.queries.find((item) => item.id === queryId);
  const snapshot = getCurrentSnapshot(project, queryId);
  if (!query || !snapshot) return { columns: [], rows: [], query, snapshot };
  const rows = applyOverlays(snapshot.rows, query.table.keyColumns, query.table.overlayColumns, query.table.overlays);
  const columns = [...snapshot.columns, ...query.table.overlayColumns.map((column) => column.name).filter((name) => !snapshot.columns.includes(name))];
  return { columns, rows, query, snapshot };
}

export async function recalculateQuery(project, queryId, options = {}) {
  return refreshQuery(project, queryId, null, { ...options, allowUnsafeKey: true });
}

export function serializeProject(project) {
  return serializePortableProject(project);
}

export function parseProject(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid Flowbook JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return normalizeProject(parsed);
}

export function summarizeProject(project) {
  const snapshot = getCurrentSnapshot(project);
  return {
    sources: project.sources.length,
    queries: project.queries.length,
    rows: snapshot?.rowCount ?? 0,
    lastRefresh: project.refreshRuns[0]?.completedAt ?? null,
    lastStatus: project.refreshRuns[0]?.status ?? 'never',
    orphans: project.queries.reduce((sum, query) => sum + Object.keys(query.table.orphans ?? {}).length, 0),
  };
}

function serializableKeyValidation(validation) {
  return {
    valid: validation.valid,
    missingKeyRows: validation.missingKeyRows,
    duplicateRows: validation.duplicateRows,
    duplicateKeys: validation.duplicateKeys,
    message: validation.message,
  };
}

export function touchProject(project, timestamp = new Date().toISOString()) {
  project.revision = Number.isInteger(project.revision) ? project.revision + 1 : 1;
  project.updatedAt = timestamp;
  return project;
}
