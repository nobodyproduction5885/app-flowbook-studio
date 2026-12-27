import { persistProjectWithIntegrity } from './project-save-integrity.js';

export const NATIVE_REFRESH_PUBLICATION_VERSION = 1;
export const NATIVE_REFRESH_PAGE_SIZE = 1_000;
export const MAX_NATIVE_REFRESH_PUBLICATION_ROWS = 250_000;
export const MAX_NATIVE_REFRESH_PUBLICATION_COLUMNS = 256;
export const MAX_NATIVE_REFRESH_PUBLICATION_CELLS = 10_000_000;

export class NativeRefreshBridgeError extends Error {
  constructor(message, code = 'native_refresh_bridge_error', details = null) {
    super(message);
    this.name = 'NativeRefreshBridgeError';
    this.code = code;
    this.details = details;
  }
}

export function createCoalescedAsyncScheduler(task, options = {}) {
  if (typeof task !== 'function') {
    throw new TypeError('A scheduled task function is required.');
  }
  const enqueue = options.enqueue ?? queueMicrotask;
  const onError = options.onError ?? (() => {});
  if (typeof enqueue !== 'function' || typeof onError !== 'function') {
    throw new TypeError('Scheduler hooks must be functions.');
  }

  let scheduled = false;
  let running = false;
  let pending = false;

  async function drain() {
    if (running) {
      pending = true;
      return;
    }
    scheduled = false;
    running = true;
    try {
      do {
        pending = false;
        try {
          await task();
        } catch (error) {
          onError(error);
        }
      } while (pending);
    } finally {
      running = false;
      if (pending) schedule();
    }
  }

  function schedule() {
    if (running) {
      pending = true;
      return;
    }
    if (scheduled) return;
    scheduled = true;
    enqueue(drain);
  }

  return schedule;
}

export function evaluateNativeRefreshEligibility(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { eligible: false, code: 'native_refresh_source_missing', reason: 'The project source is unavailable.' };
  }
  if (String(source.format ?? '').toLowerCase() !== 'csv') {
    return { eligible: false, code: 'native_refresh_csv_only', reason: 'Native-bound refresh currently supports CSV sources only.' };
  }
  if (source.batch || (Array.isArray(source.parts) && source.parts.length > 1)) {
    return { eligible: false, code: 'native_refresh_single_file_only', reason: 'Folder and multi-file sources remain browser-authoritative.' };
  }
  const profile = source.profile ?? {};
  if (Number(profile.skipRows ?? 0) !== 0 || profile.hasHeader === false) {
    return { eligible: false, code: 'native_refresh_profile_unsupported', reason: 'Native-bound refresh requires a header on the first row.' };
  }
  const delimiter = profile.delimiter;
  if (delimiter !== null && delimiter !== undefined && delimiter !== '' && delimiter !== ',') {
    return { eligible: false, code: 'native_refresh_delimiter_unsupported', reason: 'Native-bound refresh currently requires comma-delimited CSV.' };
  }
  if (profile.sheet !== null && profile.sheet !== undefined && profile.sheet !== '') {
    return { eligible: false, code: 'native_refresh_sheet_unsupported', reason: 'Worksheet profiles are not eligible for CSV native refresh.' };
  }
  const fileName = String(source.fileName ?? 'source.csv');
  if (!fileName.toLowerCase().endsWith('.csv')) {
    return { eligible: false, code: 'native_refresh_file_name_invalid', reason: 'The source file name must use the .csv suffix.' };
  }
  return { eligible: true, code: null, reason: null };
}

export async function runTransactionalNativeRefresh(options = {}) {
  const project = options.project;
  const sourceId = String(options.sourceId ?? '');
  const bindingId = String(options.bindingId ?? '');
  const adapter = options.adapter;
  const publishCandidate = options.publishCandidate;
  if (!project || !Array.isArray(project.sources)) {
    throw new NativeRefreshBridgeError('A current Flowbook project is required.', 'native_refresh_project_missing');
  }
  const source = project.sources.find((item) => item.id === sourceId);
  if (!source) {
    throw new NativeRefreshBridgeError(`Source not found: ${sourceId}`, 'native_refresh_source_missing');
  }
  const eligibility = evaluateNativeRefreshEligibility(source);
  if (!eligibility.eligible) {
    throw new NativeRefreshBridgeError(eligibility.reason, eligibility.code, { sourceId });
  }
  if (!bindingId) {
    throw new NativeRefreshBridgeError('A machine-local source binding is required.', 'native_refresh_binding_missing');
  }
  if (!adapter || typeof adapter.refresh !== 'function' || typeof adapter.page !== 'function') {
    throw new NativeRefreshBridgeError('The durable native catalog adapter is unavailable.', 'native_refresh_adapter_unavailable');
  }
  if (typeof publishCandidate !== 'function') {
    throw new NativeRefreshBridgeError('A transactional publication function is required.', 'native_refresh_publisher_missing');
  }

  const snapshot = await adapter.refresh(bindingId);
  const materialized = await collectNativeSnapshotRows(adapter, snapshot, options);
  const sourceInput = buildNativeSourceInput(source, snapshot, materialized.rows, materialized.columns);
  const publication = await publishCandidate(project, sourceId, sourceInput, {
    snapshot,
    publicationVersion: NATIVE_REFRESH_PUBLICATION_VERSION,
  });

  if (!publication?.ok) {
    return {
      ok: false,
      stage: 'publication',
      error: publication?.error ?? 'The native refresh candidate was not published.',
      diagnostics: publication?.diagnostics ?? [],
      project,
      snapshot,
      rowsRead: materialized.rows.length,
      columnsRead: materialized.columns.length,
      publication,
    };
  }

  return {
    ok: true,
    stage: 'published',
    project: publication.project,
    snapshot,
    rowsRead: materialized.rows.length,
    columnsRead: materialized.columns.length,
    publication,
    linkRefresh: {
      snapshotHandle: snapshot.snapshotHandle,
      sourceFingerprint: snapshot.sourceFingerprint,
      artifactFingerprint: snapshot.artifactFingerprint,
      generation: snapshot.generation,
      rowCount: snapshot.rowCount,
      columnCount: snapshot.columnCount,
      publishedAt: new Date().toISOString(),
    },
  };
}

export async function persistPublishedNativeRefresh(options = {}) {
  await persistProjectWithIntegrity({
    originalProject: options.originalProject,
    publishedProject: options.project,
    loadProject: options.loadProject,
    saveProject: options.saveProject,
  });
  if (typeof options.updateLink !== 'function') {
    return { projectSaved: true, linkSummarySaved: true, warning: null };
  }
  try {
    await options.updateLink();
    return { projectSaved: true, linkSummarySaved: true, warning: null };
  } catch (error) {
    return {
      projectSaved: true,
      linkSummarySaved: false,
      warning: formatNativeRefreshError(error),
    };
  }
}

export async function collectNativeSnapshotRows(adapter, snapshot, options = {}) {
  validateSnapshot(snapshot);
  const maxRows = normalizePositiveLimit(
    options.maxRows,
    MAX_NATIVE_REFRESH_PUBLICATION_ROWS,
    MAX_NATIVE_REFRESH_PUBLICATION_ROWS,
    'maxRows',
  );
  const maxCells = normalizePositiveLimit(
    options.maxCells,
    MAX_NATIVE_REFRESH_PUBLICATION_CELLS,
    MAX_NATIVE_REFRESH_PUBLICATION_CELLS,
    'maxCells',
  );
  const pageSize = normalizePositiveLimit(
    options.pageSize,
    NATIVE_REFRESH_PAGE_SIZE,
    NATIVE_REFRESH_PAGE_SIZE,
    'pageSize',
  );
  if (snapshot.rowCount > maxRows) {
    throw new NativeRefreshBridgeError(
      `Native refresh candidates are currently limited to ${maxRows.toLocaleString()} rows while browser publication remains authoritative.`,
      'native_refresh_row_limit',
      { rowCount: snapshot.rowCount, maxRows },
    );
  }
  if (snapshot.columnCount > MAX_NATIVE_REFRESH_PUBLICATION_COLUMNS) {
    throw new NativeRefreshBridgeError(
      `Native refresh candidates are limited to ${MAX_NATIVE_REFRESH_PUBLICATION_COLUMNS} columns.`,
      'native_refresh_column_limit',
    );
  }
  if (snapshot.rowCount * snapshot.columnCount > maxCells) {
    throw new NativeRefreshBridgeError(
      `Native refresh candidates are currently limited to ${maxCells.toLocaleString()} cells.`,
      'native_refresh_cell_limit',
      { rowCount: snapshot.rowCount, columnCount: snapshot.columnCount, maxCells },
    );
  }

  const columns = snapshot.columns.map((column) => column.name);
  const rows = [];
  let offset = 0;
  while (offset < snapshot.rowCount) {
    const limit = Math.min(pageSize, snapshot.rowCount - offset);
    const page = await adapter.page({ offset, limit, search: '', sort: null });
    if (page.totalRows !== snapshot.rowCount) {
      throw new NativeRefreshBridgeError(
        'The durable snapshot row count changed while the refresh candidate was being read.',
        'native_refresh_total_mismatch',
      );
    }
    if (!sameColumns(page.columns, snapshot.columns)) {
      throw new NativeRefreshBridgeError(
        'The durable snapshot schema changed while the refresh candidate was being read.',
        'native_refresh_schema_mismatch',
      );
    }
    if (!page.rows.length && offset < snapshot.rowCount) {
      throw new NativeRefreshBridgeError(
        'The durable snapshot ended before its declared row count.',
        'native_refresh_incomplete_page',
      );
    }
    for (const row of page.rows) rows.push(rowArrayToObject(row, columns));
    offset += page.rows.length;
  }
  if (rows.length !== snapshot.rowCount) {
    throw new NativeRefreshBridgeError(
      'The durable snapshot row count did not match the collected candidate.',
      'native_refresh_row_count_mismatch',
      { expected: snapshot.rowCount, actual: rows.length },
    );
  }
  return { columns, rows };
}

export function buildNativeSourceInput(source, snapshot, rows, columns) {
  const profile = source.profile ?? {};
  return {
    name: source.name,
    fileName: snapshot.fileName,
    format: 'csv',
    rows,
    columns,
    profile: {
      ...profile,
      skipRows: 0,
      hasHeader: true,
      delimiter: ',',
      sheet: null,
      schemaPolicy: 'union',
      includeSourceColumns: false,
    },
    parts: [],
    batch: null,
  };
}

function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new NativeRefreshBridgeError('Durable refresh returned no snapshot candidate.', 'native_refresh_snapshot_missing');
  }
  if (!Number.isSafeInteger(snapshot.rowCount) || snapshot.rowCount < 0) {
    throw new NativeRefreshBridgeError('Durable refresh returned an invalid row count.', 'native_refresh_snapshot_invalid');
  }
  if (!Number.isSafeInteger(snapshot.columnCount) || snapshot.columnCount < 1) {
    throw new NativeRefreshBridgeError('Durable refresh returned an invalid column count.', 'native_refresh_snapshot_invalid');
  }
  if (!Array.isArray(snapshot.columns) || snapshot.columns.length !== snapshot.columnCount) {
    throw new NativeRefreshBridgeError('Durable refresh returned inconsistent columns.', 'native_refresh_snapshot_invalid');
  }
  const seen = new Set();
  for (const column of snapshot.columns) {
    const name = String(column?.name ?? '');
    if (!name || seen.has(name)) {
      throw new NativeRefreshBridgeError('Durable refresh returned invalid or duplicate columns.', 'native_refresh_snapshot_invalid');
    }
    seen.add(name);
  }
}

function rowArrayToObject(values, columns) {
  if (!Array.isArray(values) || values.length !== columns.length) {
    throw new NativeRefreshBridgeError('A durable snapshot row does not match its schema.', 'native_refresh_row_shape_mismatch');
  }
  const row = {};
  for (let index = 0; index < columns.length; index += 1) {
    Object.defineProperty(row, columns[index], {
      value: values[index],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return row;
}

function sameColumns(left, right) {
  return Array.isArray(left)
    && left.length === right.length
    && left.every((column, index) => column?.name === right[index]?.name && column?.dataType === right[index]?.dataType);
}

function normalizePositiveLimit(value, fallback, maximum, field) {
  const number = value === null || value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > maximum) {
    throw new NativeRefreshBridgeError(`${field} must be an integer from 1 to ${maximum}.`, 'native_refresh_limit_invalid');
  }
  return number;
}

export function formatNativeRefreshError(error) {
  if (typeof error?.message === 'string' && error.message.trim()) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}
