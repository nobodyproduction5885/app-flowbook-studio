import { clone, stableStringify, stableStringifyPretty } from './utils.js';

export const PROJECT_KIND = 'flowbook-project';
export const PROJECT_FORMAT_VERSION = 2;

export const DEFAULT_PROJECT_SETTINGS = Object.freeze({
  safeCsvExport: true,
  pageSize: 50,
  snapshotLimit: 10,
  deterministicRefreshDate: null,
  autoBackup: true,
  backupLimit: 20,
});

export const DEFAULT_PROJECT_UI = Object.freeze({
  tableSearch: '',
  tablePage: 0,
  selectedReportDimension: null,
  selectedReportMeasure: null,
});

export const DEFAULT_PROJECT_ACTIVE = Object.freeze({
  view: 'home',
  sourceId: null,
  queryId: null,
});

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SUPPORTED_VIEWS = new Set(['home', 'sources', 'query', 'table', 'report', 'refresh', 'exports', 'settings']);

export function normalizeProject(rawProject) {
  if (!isRecord(rawProject)) throw new Error('Invalid Flowbook project: expected a JSON object.');
  let project = clone(rawProject);
  const detectedVersion = Number(project.formatVersion ?? (looksLikeLegacyProject(project) ? 1 : NaN));
  if (!Number.isInteger(detectedVersion)) throw new Error('Invalid Flowbook project: formatVersion is required.');
  if (detectedVersion > PROJECT_FORMAT_VERSION) {
    throw new Error(`Unsupported Flowbook format ${detectedVersion}. This build supports up to ${PROJECT_FORMAT_VERSION}.`);
  }
  if (detectedVersion < 1) throw new Error(`Unsupported Flowbook format ${detectedVersion}.`);

  let version = detectedVersion;
  while (version < PROJECT_FORMAT_VERSION) {
    const migration = MIGRATIONS.get(version);
    if (!migration) throw new Error(`No migration path exists from Flowbook format ${version}.`);
    project = migration(project);
    version = Number(project.formatVersion);
  }

  project.kind ??= PROJECT_KIND;
  project.revision = normalizeInteger(project.revision, 0, 0, Number.MAX_SAFE_INTEGER);
  project.settings = normalizeSettings(project.settings);
  project.sources = Array.isArray(project.sources) ? project.sources.map(normalizeSource) : project.sources;
  project.queries = Array.isArray(project.queries) ? project.queries.map(normalizeQuery) : project.queries;
  project.reports = Array.isArray(project.reports) ? project.reports : [];
  project.refreshRuns = Array.isArray(project.refreshRuns) ? project.refreshRuns : [];
  project.active = normalizeActive(project.active, project.sources, project.queries);
  project.ui = { ...DEFAULT_PROJECT_UI, ...(isRecord(project.ui) ? project.ui : {}) };
  project.ui.tablePage = normalizeInteger(project.ui.tablePage, 0, 0, Number.MAX_SAFE_INTEGER);
  project.ui.tableSearch = String(project.ui.tableSearch ?? '');

  const validation = validateProject(project);
  if (!validation.valid) {
    const detail = validation.diagnostics.slice(0, 6).map((item) => `${item.path}: ${item.message}`).join('; ');
    throw new Error(`Invalid Flowbook project: ${detail}${validation.diagnostics.length > 6 ? '; …' : ''}`);
  }
  return project;
}

export function validateProject(project) {
  const diagnostics = [];
  const error = (path, message) => diagnostics.push({ severity: 'error', path, message });

  if (!isRecord(project)) {
    error('$', 'Expected an object.');
    return { valid: false, diagnostics };
  }
  if (project.kind !== PROJECT_KIND) error('kind', `Expected ${JSON.stringify(PROJECT_KIND)}.`);
  if (project.formatVersion !== PROJECT_FORMAT_VERSION) error('formatVersion', `Expected ${PROJECT_FORMAT_VERSION}.`);
  validateId(project.id, 'id', error);
  validateText(project.name, 'name', error, { max: 240 });
  validateIsoDate(project.createdAt, 'createdAt', error);
  validateIsoDate(project.updatedAt, 'updatedAt', error);
  if (!Number.isInteger(project.revision) || project.revision < 0) error('revision', 'Expected a non-negative integer.');
  if (!isRecord(project.settings)) error('settings', 'Expected an object.');
  if (!Array.isArray(project.sources)) error('sources', 'Expected an array.');
  if (!Array.isArray(project.queries)) error('queries', 'Expected an array.');
  if (!Array.isArray(project.reports)) error('reports', 'Expected an array.');
  if (!Array.isArray(project.refreshRuns)) error('refreshRuns', 'Expected an array.');

  const sourceIds = new Set();
  for (const [index, source] of (project.sources ?? []).entries()) {
    const path = `sources[${index}]`;
    if (!isRecord(source)) { error(path, 'Expected an object.'); continue; }
    validateId(source.id, `${path}.id`, error);
    if (sourceIds.has(source.id)) error(`${path}.id`, `Duplicate source ID ${JSON.stringify(source.id)}.`);
    sourceIds.add(source.id);
    validateText(source.name, `${path}.name`, error, { max: 240 });
    if (!Array.isArray(source.columns) || !source.columns.every((column) => typeof column === 'string')) error(`${path}.columns`, 'Expected an array of column names.');
    if (!Array.isArray(source.rows) || !source.rows.every(isRecord)) error(`${path}.rows`, 'Expected an array of row objects.');
    if (!isRecord(source.profile)) error(`${path}.profile`, 'Expected a parsing-profile object.');
    if (source.parts !== undefined && (!Array.isArray(source.parts) || !source.parts.every(isRecord))) error(`${path}.parts`, 'Expected an array of batch-part metadata.');
    if (source.batch !== null && source.batch !== undefined && !isRecord(source.batch)) error(`${path}.batch`, 'Expected batch metadata or null.');
    if (source.profile?.schemaPolicy !== undefined && !['union', 'intersection', 'strict'].includes(source.profile.schemaPolicy)) error(`${path}.profile.schemaPolicy`, 'Expected union, intersection, or strict.');
    if (source.profile?.includeSourceColumns !== undefined && typeof source.profile.includeSourceColumns !== 'boolean') error(`${path}.profile.includeSourceColumns`, 'Expected a boolean.');
  }

  const queryIds = new Set();
  for (const [index, query] of (project.queries ?? []).entries()) {
    const path = `queries[${index}]`;
    if (!isRecord(query)) { error(path, 'Expected an object.'); continue; }
    validateId(query.id, `${path}.id`, error);
    if (queryIds.has(query.id)) error(`${path}.id`, `Duplicate query ID ${JSON.stringify(query.id)}.`);
    queryIds.add(query.id);
    validateText(query.name, `${path}.name`, error, { max: 240 });
    validateId(query.sourceId, `${path}.sourceId`, error);
    if (!sourceIds.has(query.sourceId)) error(`${path}.sourceId`, `References missing source ${JSON.stringify(query.sourceId)}.`);
    if (typeof query.flowText !== 'string') error(`${path}.flowText`, 'Expected Flow source text.');
    if (!isRecord(query.table)) {
      error(`${path}.table`, 'Expected a table definition.');
      continue;
    }
    if (!Array.isArray(query.table.keyColumns) || !query.table.keyColumns.every((column) => typeof column === 'string')) error(`${path}.table.keyColumns`, 'Expected an array of column names.');
    validateColumnDefinitions(query.table.calculatedColumns, `${path}.table.calculatedColumns`, error);
    validateColumnDefinitions(query.table.overlayColumns, `${path}.table.overlayColumns`, error);
    if (!isRecord(query.table.overlays)) error(`${path}.table.overlays`, 'Expected an object keyed by stable row identity.');
    if (!isRecord(query.table.orphans)) error(`${path}.table.orphans`, 'Expected an object keyed by stable row identity.');
    if (!Array.isArray(query.snapshots)) error(`${path}.snapshots`, 'Expected an array.');
    const snapshotIds = new Set();
    for (const [snapshotIndex, snapshot] of (query.snapshots ?? []).entries()) {
      const snapshotPath = `${path}.snapshots[${snapshotIndex}]`;
      if (!isRecord(snapshot)) { error(snapshotPath, 'Expected an object.'); continue; }
      validateId(snapshot.id, `${snapshotPath}.id`, error);
      if (snapshotIds.has(snapshot.id)) error(`${snapshotPath}.id`, `Duplicate snapshot ID ${JSON.stringify(snapshot.id)}.`);
      snapshotIds.add(snapshot.id);
      validateIsoDate(snapshot.createdAt, `${snapshotPath}.createdAt`, error);
      validateId(snapshot.sourceId, `${snapshotPath}.sourceId`, error);
      if (!sourceIds.has(snapshot.sourceId)) error(`${snapshotPath}.sourceId`, `References missing source ${JSON.stringify(snapshot.sourceId)}.`);
      if (!Array.isArray(snapshot.columns) || !snapshot.columns.every((column) => typeof column === 'string')) error(`${snapshotPath}.columns`, 'Expected an array of column names.');
      if (!Array.isArray(snapshot.rows) || !snapshot.rows.every(isRecord)) error(`${snapshotPath}.rows`, 'Expected an array of row objects.');
      if (!Number.isInteger(snapshot.rowCount) || snapshot.rowCount < 0) error(`${snapshotPath}.rowCount`, 'Expected a non-negative integer.');
    }
    if (query.currentSnapshotId !== null && query.currentSnapshotId !== undefined) {
      validateId(query.currentSnapshotId, `${path}.currentSnapshotId`, error);
      if (!snapshotIds.has(query.currentSnapshotId)) error(`${path}.currentSnapshotId`, `References missing snapshot ${JSON.stringify(query.currentSnapshotId)}.`);
    }
  }

  const refreshRunIds = new Set();
  for (const [index, run] of (project.refreshRuns ?? []).entries()) {
    const path = `refreshRuns[${index}]`;
    if (!isRecord(run)) { error(path, 'Expected an object.'); continue; }
    validateId(run.id, `${path}.id`, error);
    if (refreshRunIds.has(run.id)) error(`${path}.id`, `Duplicate refresh-run ID ${JSON.stringify(run.id)}.`);
    refreshRunIds.add(run.id);
    validateId(run.queryId, `${path}.queryId`, error);
    if (!queryIds.has(run.queryId)) error(`${path}.queryId`, `References missing query ${JSON.stringify(run.queryId)}.`);
    if (run.sourceId !== null && run.sourceId !== undefined) {
      validateId(run.sourceId, `${path}.sourceId`, error);
      if (!sourceIds.has(run.sourceId)) error(`${path}.sourceId`, `References missing source ${JSON.stringify(run.sourceId)}.`);
    }
    validateIsoDate(run.startedAt, `${path}.startedAt`, error);
    validateIsoDate(run.completedAt, `${path}.completedAt`, error);
  }

  if (!isRecord(project.active)) error('active', 'Expected an object.');
  if (!isRecord(project.ui)) error('ui', 'Expected an object.');

  return { valid: diagnostics.length === 0, diagnostics };
}

export function createPortableProject(project) {
  const normalized = normalizeProject(project);
  const portable = clone(normalized);
  delete portable.ui;
  delete portable.active;
  return portable;
}

export function serializePortableProject(project) {
  return stableStringifyPretty(createPortableProject(project), 2);
}

export function projectContentSignature(project) {
  const portable = createPortableProject(project);
  delete portable.updatedAt;
  delete portable.revision;
  return stableStringify(portable);
}

function migrateVersion1(project) {
  const migrated = clone(project);
  migrated.kind = PROJECT_KIND;
  migrated.formatVersion = 2;
  migrated.revision = Number.isInteger(migrated.revision) ? migrated.revision : 1;
  migrated.settings = { ...DEFAULT_PROJECT_SETTINGS, ...(isRecord(migrated.settings) ? migrated.settings : {}) };
  migrated.sources = Array.isArray(migrated.sources) ? migrated.sources.map(normalizeSource) : [];
  migrated.queries = Array.isArray(migrated.queries) ? migrated.queries.map(normalizeQuery) : [];
  migrated.reports = Array.isArray(migrated.reports) ? migrated.reports : [];
  migrated.refreshRuns = Array.isArray(migrated.refreshRuns) ? migrated.refreshRuns : [];
  migrated.active = normalizeActive(migrated.active, migrated.sources, migrated.queries);
  migrated.ui = { ...DEFAULT_PROJECT_UI, ...(isRecord(migrated.ui) ? migrated.ui : {}) };
  return migrated;
}

const MIGRATIONS = new Map([[1, migrateVersion1]]);

function normalizeSource(source) {
  if (!isRecord(source)) return source;
  const normalized = { ...source };
  normalized.profile = {
    skipRows: 0,
    hasHeader: true,
    delimiter: null,
    sheet: null,
    schemaPolicy: 'union',
    includeSourceColumns: true,
    ...(isRecord(source.profile) ? source.profile : {}),
  };
  normalized.rows = Array.isArray(source.rows) ? source.rows : source.rows;
  normalized.columns = Array.isArray(source.columns) ? source.columns : source.columns;
  normalized.schema = Array.isArray(source.schema) ? source.schema : [];
  normalized.rowCount = Number.isInteger(source.rowCount) ? source.rowCount : source.rows?.length ?? 0;
  normalized.parts = Array.isArray(source.parts) ? source.parts : [];
  return normalized;
}

function normalizeQuery(query) {
  if (!isRecord(query)) return query;
  const normalized = { ...query };
  const table = isRecord(query.table) ? query.table : {};
  normalized.table = {
    keyColumns: Array.isArray(table.keyColumns) ? table.keyColumns : [],
    calculatedColumns: Array.isArray(table.calculatedColumns) ? table.calculatedColumns : [],
    overlayColumns: Array.isArray(table.overlayColumns) ? table.overlayColumns : [],
    overlays: isRecord(table.overlays) ? table.overlays : {},
    orphans: isRecord(table.orphans) ? table.orphans : {},
  };
  normalized.snapshots = Array.isArray(query.snapshots) ? query.snapshots : [];
  normalized.currentSnapshotId ??= null;
  normalized.lastRefreshStatus ??= 'never';
  normalized.lastRefreshAt ??= null;
  return normalized;
}

function normalizeSettings(settings) {
  const input = isRecord(settings) ? settings : {};
  const deterministic = input.deterministicRefreshDate;
  return {
    safeCsvExport: input.safeCsvExport !== false,
    pageSize: normalizeInteger(input.pageSize, DEFAULT_PROJECT_SETTINGS.pageSize, 10, 1000),
    snapshotLimit: normalizeInteger(input.snapshotLimit, DEFAULT_PROJECT_SETTINGS.snapshotLimit, 1, 100),
    deterministicRefreshDate: deterministic && !Number.isNaN(Date.parse(deterministic)) ? new Date(deterministic).toISOString() : null,
    autoBackup: input.autoBackup !== false,
    backupLimit: normalizeInteger(input.backupLimit, DEFAULT_PROJECT_SETTINGS.backupLimit, 1, 100),
  };
}

function normalizeActive(active, sources, queries) {
  const input = isRecord(active) ? active : {};
  const sourceIds = new Set((sources ?? []).map((source) => source?.id));
  const queryIds = new Set((queries ?? []).map((query) => query?.id));
  const queryId = queryIds.has(input.queryId) ? input.queryId : queries?.[0]?.id ?? null;
  const query = queries?.find((item) => item?.id === queryId);
  const sourceId = sourceIds.has(input.sourceId) ? input.sourceId : query?.sourceId ?? sources?.[0]?.id ?? null;
  return {
    view: SUPPORTED_VIEWS.has(input.view) ? input.view : DEFAULT_PROJECT_ACTIVE.view,
    sourceId,
    queryId,
  };
}

function validateColumnDefinitions(value, path, error) {
  if (!Array.isArray(value)) {
    error(path, 'Expected an array.');
    return;
  }
  const ids = new Set();
  const names = new Set();
  for (const [index, definition] of value.entries()) {
    const itemPath = `${path}[${index}]`;
    if (!isRecord(definition)) { error(itemPath, 'Expected an object.'); continue; }
    validateId(definition.id, `${itemPath}.id`, error);
    validateText(definition.name, `${itemPath}.name`, error, { max: 240 });
    if (ids.has(definition.id)) error(`${itemPath}.id`, `Duplicate definition ID ${JSON.stringify(definition.id)}.`);
    if (names.has(definition.name)) error(`${itemPath}.name`, `Duplicate definition name ${JSON.stringify(definition.name)}.`);
    ids.add(definition.id);
    names.add(definition.name);
  }
}

function validateId(value, path, error) {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) error(path, 'Expected a safe stable identifier of 1–128 characters.');
}

function validateText(value, path, error, { max = 10_000 } = {}) {
  if (typeof value !== 'string' || value.trim() === '') error(path, 'Expected non-empty text.');
  else if (value.length > max) error(path, `Must not exceed ${max} characters.`);
}

function validateIsoDate(value, path, error) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) error(path, 'Expected an ISO-compatible date-time string.');
}

function normalizeInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, number));
}

function looksLikeLegacyProject(value) {
  return Array.isArray(value.sources) && Array.isArray(value.queries);
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
