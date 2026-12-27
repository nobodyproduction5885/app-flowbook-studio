import {
  EXECUTION_PROTOCOL_VERSION,
  ExecutionContractError,
  normalizeExecutionPageRequest,
  resolveTauriInvoke,
} from './execution-engine.js';

export const NATIVE_SNAPSHOT_ARTIFACT_COMMANDS = Object.freeze({
  materialize: 'materialize_native_csv_snapshot',
  page: 'query_native_snapshot_artifact',
  release: 'release_native_snapshot_artifact',
  status: 'native_snapshot_artifact_status',
});

export const SNAPSHOT_MANIFEST_VERSION = 1;
export const MAX_NATIVE_SNAPSHOT_ARTIFACTS = 32;
export const MAX_NATIVE_SNAPSHOT_PARQUET_BYTES = 1024 * 1024 * 1024;
export const MAX_NATIVE_SNAPSHOT_MANIFEST_BYTES = 1024 * 1024;
export const MAX_NATIVE_SNAPSHOT_ROWS = 5_000_000;
export const MAX_NATIVE_SNAPSHOT_COLUMNS = 256;

const DISCLOSED_FIELD_NAMES = new Set([
  'path',
  'filepath',
  'absolutepath',
  'canonicalpath',
  'directory',
  'directorypath',
  'sql',
  'querysql',
]);

export function createNativeSnapshotArtifactAdapter(options = {}) {
  const runtime = {
    invoke: options.invoke ?? resolveTauriInvoke(options.scope ?? globalThis),
  };
  let snapshot = null;
  let disposed = false;

  async function materialize() {
    assertActive();
    assertInvoke(runtime.invoke);
    if (snapshot) {
      throw contractError(
        'Release the current native snapshot artifact before materializing another one.',
        'native_snapshot_already_materialized',
      );
    }
    const raw = await runtime.invoke(NATIVE_SNAPSHOT_ARTIFACT_COMMANDS.materialize, {});
    if (raw === null || raw === undefined) return null;
    snapshot = normalizeMaterializationResponse(raw);
    return cloneSnapshot(snapshot);
  }

  async function page(options = {}) {
    assertActive();
    assertInvoke(runtime.invoke);
    const current = requireSnapshot(snapshot);
    const normalized = normalizeExecutionPageRequest({
      tableId: current.snapshotHandle,
      fingerprint: current.artifactFingerprint,
      offset: options.offset,
      limit: options.limit,
      search: options.search,
      sort: options.sort,
    });
    const request = {
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      snapshotHandle: normalized.tableId,
      artifactFingerprint: normalized.fingerprint,
      offset: normalized.offset,
      limit: normalized.limit,
      search: normalized.search,
      sort: normalized.sort,
    };
    const raw = await runtime.invoke(NATIVE_SNAPSHOT_ARTIFACT_COMMANDS.page, { request });
    return normalizeSnapshotPageResponse(raw, current, request);
  }

  async function status() {
    assertActive();
    if (typeof runtime.invoke !== 'function') {
      return {
        protocolVersion: EXECUTION_PROTOCOL_VERSION,
        snapshotCount: 0,
        snapshots: [],
        unavailable: true,
      };
    }
    return normalizeSnapshotStatusResponse(
      await runtime.invoke(NATIVE_SNAPSHOT_ARTIFACT_COMMANDS.status, {}),
    );
  }

  async function release() {
    assertActive();
    if (!snapshot) return false;
    assertInvoke(runtime.invoke);
    const current = snapshot;
    const request = {
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      snapshotHandle: current.snapshotHandle,
      artifactFingerprint: current.artifactFingerprint,
    };
    const response = normalizeSnapshotReleaseResponse(
      await runtime.invoke(NATIVE_SNAPSHOT_ARTIFACT_COMMANDS.release, { request }),
      current,
    );
    snapshot = null;
    return response.released;
  }

  async function dispose() {
    if (disposed) return;
    if (snapshot) await release();
    disposed = true;
  }

  function describe() {
    return { disposed, snapshot: snapshot ? cloneSnapshot(snapshot) : null };
  }

  function assertActive() {
    if (disposed) {
      throw contractError(
        'The native snapshot artifact adapter is disposed.',
        'native_snapshot_adapter_disposed',
      );
    }
  }

  return Object.freeze({ materialize, page, status, release, dispose, describe });
}

export function normalizeMaterializationResponse(raw) {
  assertNoDisclosedFields(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw contractError('Native snapshot materialization returned no structured response.', 'invalid_native_snapshot_materialization');
  }
  const identity = normalizeSnapshotIdentity(raw.snapshotHandle, raw.artifactFingerprint);
  const columns = normalizeColumns(raw.columns);
  const columnCount = normalizeInteger(raw.columnCount, 1, MAX_NATIVE_SNAPSHOT_COLUMNS, 'columnCount');
  if (columnCount !== columns.length) {
    throw contractError('Native snapshot materialization returned inconsistent column metadata.', 'native_snapshot_column_count_mismatch');
  }
  return {
    protocolVersion: requireProtocol(raw.protocolVersion),
    manifestVersion: normalizeInteger(raw.manifestVersion, SNAPSHOT_MANIFEST_VERSION, SNAPSHOT_MANIFEST_VERSION, 'manifestVersion'),
    snapshotHandle: identity.snapshotHandle,
    artifactFingerprint: identity.artifactFingerprint,
    sourceFingerprint: normalizeFingerprint(raw.sourceFingerprint, 'sourceFingerprint'),
    fileName: normalizeFileName(raw.fileName),
    parquetBytes: normalizeInteger(raw.parquetBytes, 1, MAX_NATIVE_SNAPSHOT_PARQUET_BYTES, 'parquetBytes'),
    manifestBytes: normalizeInteger(raw.manifestBytes, 1, MAX_NATIVE_SNAPSHOT_MANIFEST_BYTES, 'manifestBytes'),
    rowCount: normalizeInteger(raw.rowCount, 0, MAX_NATIVE_SNAPSHOT_ROWS, 'rowCount'),
    columnCount,
    columns,
    reused: Boolean(raw.reused),
    durationMs: normalizeDuration(raw.durationMs),
  };
}

export function normalizeSnapshotPageResponse(raw, snapshot, request) {
  assertNoDisclosedFields(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.rows)) {
    throw contractError('Native snapshot paging returned an invalid response.', 'invalid_native_snapshot_page');
  }
  const identity = normalizeSnapshotIdentity(raw.snapshotHandle, raw.artifactFingerprint);
  if (
    identity.snapshotHandle !== request.snapshotHandle
    || identity.artifactFingerprint !== request.artifactFingerprint
  ) {
    throw contractError('Native snapshot page identity does not match the request.', 'native_snapshot_page_identity_mismatch');
  }
  requireProtocol(raw.protocolVersion);
  const sourceFingerprint = normalizeFingerprint(raw.sourceFingerprint, 'sourceFingerprint');
  if (sourceFingerprint !== snapshot.sourceFingerprint) {
    throw contractError('Native snapshot lineage changed after materialization.', 'native_snapshot_lineage_mismatch');
  }
  const columns = normalizeColumns(raw.columns);
  if (!sameColumns(columns, snapshot.columns)) {
    throw contractError('Native snapshot page columns changed after materialization.', 'native_snapshot_page_column_mismatch');
  }
  const offset = normalizeInteger(raw.offset, 0, 10_000_000, 'offset');
  const limit = normalizeInteger(raw.limit, 1, 1_000, 'limit');
  if (offset !== request.offset || limit !== request.limit) {
    throw contractError('Native snapshot page window does not match the request.', 'native_snapshot_page_window_mismatch');
  }
  const totalRows = normalizeInteger(raw.totalRows, 0, snapshot.rowCount, 'totalRows');
  if (raw.rows.length > limit) {
    throw contractError('Native snapshot page exceeded the requested limit.', 'native_snapshot_page_limit_mismatch');
  }
  const rows = raw.rows.map((row, index) => normalizeRow(row, columns.length, index));
  const fileName = normalizeFileName(raw.fileName);
  if (fileName !== snapshot.fileName) {
    throw contractError('Native snapshot file metadata changed after materialization.', 'native_snapshot_file_name_mismatch');
  }
  return {
    protocolVersion: EXECUTION_PROTOCOL_VERSION,
    snapshotHandle: identity.snapshotHandle,
    artifactFingerprint: identity.artifactFingerprint,
    sourceFingerprint,
    fileName,
    columns,
    offset,
    limit,
    totalRows,
    rows,
    hasMore: offset + rows.length < totalRows,
    durationMs: normalizeDuration(raw.durationMs),
  };
}

export function normalizeSnapshotStatusResponse(raw) {
  assertNoDisclosedFields(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.snapshots)) {
    throw contractError('Native snapshot status returned an invalid response.', 'invalid_native_snapshot_status');
  }
  const protocolVersion = requireProtocol(raw.protocolVersion);
  const snapshotCount = normalizeInteger(raw.snapshotCount, 0, MAX_NATIVE_SNAPSHOT_ARTIFACTS, 'snapshotCount');
  const seen = new Set();
  const snapshots = raw.snapshots.map((item) => {
    const identity = normalizeSnapshotIdentity(item?.snapshotHandle, item?.artifactFingerprint);
    if (seen.has(identity.snapshotHandle)) {
      throw contractError('Native snapshot status repeated an opaque handle.', 'duplicate_native_snapshot_handle');
    }
    seen.add(identity.snapshotHandle);
    return {
      snapshotHandle: identity.snapshotHandle,
      artifactFingerprint: identity.artifactFingerprint,
      sourceFingerprint: normalizeFingerprint(item?.sourceFingerprint, 'sourceFingerprint'),
      fileName: normalizeFileName(item?.fileName),
      parquetBytes: normalizeInteger(item?.parquetBytes, 1, MAX_NATIVE_SNAPSHOT_PARQUET_BYTES, 'parquetBytes'),
      manifestBytes: normalizeInteger(item?.manifestBytes, 1, MAX_NATIVE_SNAPSHOT_MANIFEST_BYTES, 'manifestBytes'),
      rowCount: normalizeInteger(item?.rowCount, 0, MAX_NATIVE_SNAPSHOT_ROWS, 'rowCount'),
      columnCount: normalizeInteger(item?.columnCount, 1, MAX_NATIVE_SNAPSHOT_COLUMNS, 'columnCount'),
    };
  });
  if (snapshotCount !== snapshots.length) {
    throw contractError('Native snapshot status returned an inconsistent snapshot count.', 'native_snapshot_status_count_mismatch');
  }
  return { protocolVersion, snapshotCount, snapshots, unavailable: false };
}

function normalizeSnapshotReleaseResponse(raw, snapshot) {
  assertNoDisclosedFields(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw contractError('Native snapshot release returned an invalid response.', 'invalid_native_snapshot_release');
  }
  requireProtocol(raw.protocolVersion);
  const identity = normalizeSnapshotIdentity(raw.snapshotHandle, raw.artifactFingerprint);
  if (
    identity.snapshotHandle !== snapshot.snapshotHandle
    || identity.artifactFingerprint !== snapshot.artifactFingerprint
  ) {
    throw contractError('Native snapshot release identity does not match the materialized artifact.', 'native_snapshot_release_identity_mismatch');
  }
  if (typeof raw.released !== 'boolean') {
    throw contractError('Native snapshot release omitted its result.', 'invalid_native_snapshot_release');
  }
  return { ...identity, protocolVersion: EXECUTION_PROTOCOL_VERSION, released: raw.released };
}

function normalizeSnapshotIdentity(snapshotHandle, artifactFingerprint) {
  const normalized = normalizeExecutionPageRequest({
    tableId: snapshotHandle,
    fingerprint: artifactFingerprint,
  });
  return {
    snapshotHandle: normalized.tableId,
    artifactFingerprint: normalized.fingerprint,
  };
}

function normalizeFingerprint(value, field) {
  const text = String(value ?? '').toLowerCase();
  if (text.length < 16 || text.length > 128 || !/^[0-9a-f]+$/u.test(text)) {
    throw contractError(`${field} must contain 16 to 128 hexadecimal characters.`, `invalid_native_snapshot_${field}`);
  }
  return text;
}

function normalizeColumns(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_NATIVE_SNAPSHOT_COLUMNS) {
    throw contractError('Native snapshot columns must contain 1 to 256 descriptors.', 'invalid_native_snapshot_columns');
  }
  const seen = new Set();
  return value.map((column, index) => {
    const name = String(column?.name ?? '');
    const dataType = String(column?.dataType ?? '').toLowerCase();
    if (!name || name.length > 512 || /[\u0000-\u001f\u007f]/u.test(name)) {
      throw contractError(`Native snapshot column ${index + 1} has an invalid name.`, 'invalid_native_snapshot_column');
    }
    if (seen.has(name)) {
      throw contractError(`Native snapshot column ${JSON.stringify(name)} is duplicated.`, 'duplicate_native_snapshot_column');
    }
    if (dataType !== 'text') {
      throw contractError(`Native snapshot column ${JSON.stringify(name)} must remain text in Phase C2.`, 'unsupported_native_snapshot_column_type');
    }
    seen.add(name);
    return { name, dataType: 'text' };
  });
}

function normalizeRow(row, columnCount, rowIndex) {
  if (!Array.isArray(row) || row.length !== columnCount) {
    throw contractError(`Native snapshot row ${rowIndex + 1} does not match the manifest schema.`, 'native_snapshot_row_shape_mismatch');
  }
  return row.map((value, columnIndex) => {
    if (value === null || typeof value === 'string') return value;
    throw contractError(`Native snapshot row ${rowIndex + 1}, column ${columnIndex + 1} is not text or null.`, 'native_snapshot_cell_type_mismatch');
  });
}

function normalizeFileName(value) {
  const fileName = String(value ?? '');
  if (!fileName || fileName.length > 255 || /[\\/\u0000-\u001f\u007f]/u.test(fileName) || !fileName.toLowerCase().endsWith('.csv')) {
    throw contractError('Native snapshot metadata contains an invalid source file name.', 'invalid_native_snapshot_file_name');
  }
  return fileName;
}

function requireProtocol(value) {
  if (value !== EXECUTION_PROTOCOL_VERSION) {
    throw contractError('Native snapshot artifact protocol is unsupported.', 'unsupported_native_snapshot_protocol');
  }
  return value;
}

function normalizeInteger(value, minimum, maximum, path) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw contractError(`${path} must be an integer from ${minimum} to ${maximum}.`, `invalid_native_snapshot_${path}`);
  }
  return number;
}

function normalizeDuration(value) {
  const number = Number(value ?? 0);
  if (!Number.isFinite(number) || number < 0) {
    throw contractError('Native snapshot duration must be a non-negative number.', 'invalid_native_snapshot_duration');
  }
  return number;
}

function sameColumns(left, right) {
  return left.length === right.length && left.every((column, index) => (
    column.name === right[index].name && column.dataType === right[index].dataType
  ));
}

function cloneSnapshot(snapshot) {
  return { ...snapshot, columns: snapshot.columns.map((column) => ({ ...column })) };
}

function requireSnapshot(snapshot) {
  if (!snapshot) {
    throw contractError('Materialize a native snapshot before requesting a page.', 'native_snapshot_not_materialized');
  }
  return snapshot;
}

function assertInvoke(invoke) {
  if (typeof invoke !== 'function') {
    throw contractError('Tauri native snapshot materialization is unavailable.', 'native_snapshot_invoke_unavailable');
  }
}

function assertNoDisclosedFields(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replaceAll('_', '').replaceAll('-', '');
    if (DISCLOSED_FIELD_NAMES.has(normalized)) {
      throw contractError(`Native snapshot response exposed forbidden field ${JSON.stringify(key)}.`, 'native_snapshot_path_or_sql_disclosure');
    }
    assertNoDisclosedFields(child, seen);
  }
}

function contractError(message, code) {
  return new ExecutionContractError(message, code);
}
