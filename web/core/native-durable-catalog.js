import {
  EXECUTION_PROTOCOL_VERSION,
  ExecutionContractError,
  normalizeExecutionPageRequest,
  resolveTauriInvoke,
} from './execution-engine.js';

export const DURABLE_CATALOG_COMMANDS = Object.freeze({
  bind: 'bind_durable_native_csv_source',
  refresh: 'refresh_durable_native_csv_binding',
  page: 'query_durable_native_snapshot',
  releaseSnapshot: 'release_durable_native_snapshot',
  removeBinding: 'remove_durable_native_csv_binding',
  clearCache: 'clear_durable_native_snapshot_cache',
  status: 'durable_native_catalog_status',
});

export const DURABLE_CATALOG_PROTOCOL_VERSION = 1;
export const DURABLE_SNAPSHOT_MANIFEST_VERSION = 1;
export const MAX_DURABLE_BINDINGS = 64;
export const MAX_DURABLE_SNAPSHOTS = 128;
export const MAX_DURABLE_SNAPSHOTS_PER_BINDING = 8;
export const MAX_DURABLE_PARQUET_BYTES = 1024 * 1024 * 1024;
export const MAX_DURABLE_MANIFEST_BYTES = 1024 * 1024;
export const MAX_DURABLE_ROWS = 5_000_000;
export const MAX_DURABLE_COLUMNS = 256;

const FORBIDDEN_FIELDS = new Set([
  'path',
  'filepath',
  'sourcepath',
  'absolutepath',
  'canonicalpath',
  'directory',
  'directorypath',
  'sql',
  'querysql',
  'canonicalsourcepath',
]);

export function createNativeDurableCatalogAdapter(options = {}) {
  const invoke = options.invoke ?? resolveTauriInvoke(options.scope ?? globalThis);
  let binding = null;
  let snapshot = null;
  let disposed = false;

  async function bind() {
    assertActive();
    assertInvoke(invoke);
    const raw = await invoke(DURABLE_CATALOG_COMMANDS.bind, {});
    if (raw === null || raw === undefined) return null;
    const nextBinding = normalizeBindingResponse(raw);
    if (binding?.bindingId !== nextBinding.bindingId) snapshot = null;
    binding = nextBinding;
    return clone(binding);
  }

  async function refresh(bindingId = binding?.bindingId) {
    assertActive();
    assertInvoke(invoke);
    const normalizedBindingId = normalizeStableId(bindingId, 'bindingId');
    const request = {
      protocolVersion: DURABLE_CATALOG_PROTOCOL_VERSION,
      bindingId: normalizedBindingId,
    };
    snapshot = normalizeRefreshResponse(
      await invoke(DURABLE_CATALOG_COMMANDS.refresh, { request }),
      normalizedBindingId,
    );
    return clone(snapshot);
  }

  async function page(options = {}) {
    assertActive();
    assertInvoke(invoke);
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
      protocolVersion: DURABLE_CATALOG_PROTOCOL_VERSION,
      snapshotHandle: normalized.tableId,
      artifactFingerprint: normalized.fingerprint,
      offset: normalized.offset,
      limit: normalized.limit,
      search: normalized.search,
      sort: normalized.sort,
    };
    return normalizePageResponse(
      await invoke(DURABLE_CATALOG_COMMANDS.page, { request }),
      current,
      request,
    );
  }

  async function status() {
    assertActive();
    if (typeof invoke !== 'function') return emptyUnavailableStatus();
    return normalizeCatalogStatus(await invoke(DURABLE_CATALOG_COMMANDS.status, {}));
  }

  async function releaseSnapshot() {
    assertActive();
    if (!snapshot) return false;
    assertInvoke(invoke);
    const current = snapshot;
    const request = {
      protocolVersion: DURABLE_CATALOG_PROTOCOL_VERSION,
      snapshotHandle: current.snapshotHandle,
      artifactFingerprint: current.artifactFingerprint,
    };
    const response = normalizeReleaseResponse(
      await invoke(DURABLE_CATALOG_COMMANDS.releaseSnapshot, { request }),
      current,
    );
    snapshot = null;
    return response.released;
  }

  async function removeBinding(options = {}) {
    assertActive();
    assertInvoke(invoke);
    const bindingId = normalizeStableId(options.bindingId ?? binding?.bindingId, 'bindingId');
    const request = {
      protocolVersion: DURABLE_CATALOG_PROTOCOL_VERSION,
      bindingId,
      deleteSnapshots: options.deleteSnapshots === true,
    };
    const response = normalizeRemoveBindingResponse(
      await invoke(DURABLE_CATALOG_COMMANDS.removeBinding, { request }),
      bindingId,
    );
    if (response.removed && binding?.bindingId === bindingId) binding = null;
    if (response.removed && snapshot?.bindingId === bindingId) snapshot = null;
    return response;
  }

  async function clearCache() {
    assertActive();
    assertInvoke(invoke);
    const response = normalizeClearCacheResponse(
      await invoke(DURABLE_CATALOG_COMMANDS.clearCache, {}),
    );
    snapshot = null;
    return response;
  }

  async function dispose() {
    disposed = true;
    binding = null;
    snapshot = null;
  }

  function describe() {
    return {
      disposed,
      binding: binding ? clone(binding) : null,
      snapshot: snapshot ? clone(snapshot) : null,
    };
  }

  function assertActive() {
    if (disposed) {
      throw contractError(
        'The durable native catalog adapter is disposed.',
        'durable_catalog_adapter_disposed',
      );
    }
  }

  return Object.freeze({
    bind,
    refresh,
    page,
    status,
    releaseSnapshot,
    removeBinding,
    clearCache,
    dispose,
    describe,
  });
}

export function normalizeBindingResponse(raw) {
  assertNoForbiddenFields(raw);
  assertObject(raw, 'invalid_durable_binding_response');
  return {
    protocolVersion: requireProtocol(raw.protocolVersion),
    bindingId: normalizeStableId(raw.bindingId, 'bindingId'),
    fileName: normalizeCsvFileName(raw.fileName),
    snapshotCount: normalizeInteger(
      raw.snapshotCount,
      0,
      MAX_DURABLE_SNAPSHOTS_PER_BINDING,
      'snapshotCount',
    ),
    sourceAvailable: requireBoolean(raw.sourceAvailable, 'sourceAvailable'),
    reused: requireBoolean(raw.reused, 'reused'),
  };
}

export function normalizeRefreshResponse(raw, expectedBindingId = null) {
  assertNoForbiddenFields(raw);
  assertObject(raw, 'invalid_durable_refresh_response');
  const bindingId = normalizeStableId(raw.bindingId, 'bindingId');
  if (expectedBindingId && bindingId !== expectedBindingId) {
    throw contractError(
      'Durable refresh binding identity does not match the request.',
      'durable_refresh_binding_mismatch',
    );
  }
  const columns = normalizeColumns(raw.columns);
  const columnCount = normalizeInteger(raw.columnCount, 1, MAX_DURABLE_COLUMNS, 'columnCount');
  if (columns.length !== columnCount) {
    throw contractError(
      'Durable refresh returned inconsistent column metadata.',
      'durable_refresh_column_count_mismatch',
    );
  }
  return {
    protocolVersion: requireProtocol(raw.protocolVersion),
    manifestVersion: normalizeInteger(
      raw.manifestVersion,
      DURABLE_SNAPSHOT_MANIFEST_VERSION,
      DURABLE_SNAPSHOT_MANIFEST_VERSION,
      'manifestVersion',
    ),
    bindingId,
    snapshotHandle: normalizeStableId(raw.snapshotHandle, 'snapshotHandle'),
    sourceFingerprint: normalizeFingerprint(raw.sourceFingerprint, 'sourceFingerprint'),
    artifactFingerprint: normalizeFingerprint(raw.artifactFingerprint, 'artifactFingerprint'),
    fileName: normalizeCsvFileName(raw.fileName),
    generation: normalizeInteger(raw.generation, 1, Number.MAX_SAFE_INTEGER, 'generation'),
    parquetBytes: normalizeInteger(raw.parquetBytes, 1, MAX_DURABLE_PARQUET_BYTES, 'parquetBytes'),
    manifestBytes: normalizeInteger(raw.manifestBytes, 1, MAX_DURABLE_MANIFEST_BYTES, 'manifestBytes'),
    rowCount: normalizeInteger(raw.rowCount, 0, MAX_DURABLE_ROWS, 'rowCount'),
    columnCount,
    columns,
    reused: requireBoolean(raw.reused, 'reused'),
    prunedSnapshotCount: normalizeInteger(
      raw.prunedSnapshotCount,
      0,
      MAX_DURABLE_SNAPSHOTS_PER_BINDING,
      'prunedSnapshotCount',
    ),
    durationMs: normalizeDuration(raw.durationMs),
  };
}

export function normalizePageResponse(raw, snapshot, request) {
  assertNoForbiddenFields(raw);
  assertObject(raw, 'invalid_durable_page_response');
  if (!Array.isArray(raw.rows)) {
    throw contractError('Durable page response omitted rows.', 'invalid_durable_page_response');
  }
  const response = {
    protocolVersion: requireProtocol(raw.protocolVersion),
    bindingId: normalizeStableId(raw.bindingId, 'bindingId'),
    snapshotHandle: normalizeStableId(raw.snapshotHandle, 'snapshotHandle'),
    sourceFingerprint: normalizeFingerprint(raw.sourceFingerprint, 'sourceFingerprint'),
    artifactFingerprint: normalizeFingerprint(raw.artifactFingerprint, 'artifactFingerprint'),
    fileName: normalizeCsvFileName(raw.fileName),
    generation: normalizeInteger(raw.generation, 1, Number.MAX_SAFE_INTEGER, 'generation'),
    columns: normalizeColumns(raw.columns),
    offset: normalizeInteger(raw.offset, 0, 10_000_000, 'offset'),
    limit: normalizeInteger(raw.limit, 1, 1_000, 'limit'),
    totalRows: normalizeInteger(raw.totalRows, 0, snapshot.rowCount, 'totalRows'),
    durationMs: normalizeDuration(raw.durationMs),
  };
  const identityFields = [
    'bindingId',
    'snapshotHandle',
    'sourceFingerprint',
    'artifactFingerprint',
    'fileName',
    'generation',
  ];
  for (const field of identityFields) {
    if (response[field] !== snapshot[field]) {
      throw contractError(
        `Durable page ${field} does not match the selected snapshot.`,
        'durable_page_identity_mismatch',
      );
    }
  }
  if (response.offset !== request.offset || response.limit !== request.limit) {
    throw contractError(
      'Durable page window does not match the request.',
      'durable_page_window_mismatch',
    );
  }
  if (!sameColumns(response.columns, snapshot.columns)) {
    throw contractError(
      'Durable page schema changed after refresh.',
      'durable_page_schema_mismatch',
    );
  }
  if (raw.rows.length > response.limit) {
    throw contractError(
      'Durable page exceeded the requested limit.',
      'durable_page_limit_mismatch',
    );
  }
  const rows = raw.rows.map((row, index) => normalizeRow(row, response.columns.length, index));
  return {
    ...response,
    rows,
    hasMore: response.offset + rows.length < response.totalRows,
  };
}

export function normalizeCatalogStatus(raw) {
  assertNoForbiddenFields(raw);
  assertObject(raw, 'invalid_durable_catalog_status');
  if (!Array.isArray(raw.bindings) || !Array.isArray(raw.snapshots)) {
    throw contractError('Durable catalog status is incomplete.', 'invalid_durable_catalog_status');
  }
  const bindingCount = normalizeInteger(raw.bindingCount, 0, MAX_DURABLE_BINDINGS, 'bindingCount');
  const snapshotCount = normalizeInteger(raw.snapshotCount, 0, MAX_DURABLE_SNAPSHOTS, 'snapshotCount');
  const seenBindings = new Set();
  const bindings = raw.bindings.map((item) => {
    const binding = {
      bindingId: normalizeStableId(item?.bindingId, 'bindingId'),
      fileName: normalizeCsvFileName(item?.fileName),
      sourceAvailable: requireBoolean(item?.sourceAvailable, 'sourceAvailable'),
      snapshotCount: normalizeInteger(
        item?.snapshotCount,
        0,
        MAX_DURABLE_SNAPSHOTS_PER_BINDING,
        'snapshotCount',
      ),
      latestSnapshotHandle:
        item?.latestSnapshotHandle === null || item?.latestSnapshotHandle === undefined
          ? null
          : normalizeStableId(item.latestSnapshotHandle, 'latestSnapshotHandle'),
    };
    if (seenBindings.has(binding.bindingId)) {
      throw contractError('Durable catalog status repeated a binding ID.', 'duplicate_durable_binding');
    }
    seenBindings.add(binding.bindingId);
    return binding;
  });
  const seenSnapshots = new Set();
  const snapshots = raw.snapshots.map((item) => {
    const snapshot = normalizeSnapshotStatus(item);
    if (seenSnapshots.has(snapshot.snapshotHandle)) {
      throw contractError('Durable catalog status repeated a snapshot handle.', 'duplicate_durable_snapshot');
    }
    seenSnapshots.add(snapshot.snapshotHandle);
    return snapshot;
  });
  if (bindingCount !== bindings.length || snapshotCount !== snapshots.length) {
    throw contractError(
      'Durable catalog status counts do not match their records.',
      'durable_catalog_status_count_mismatch',
    );
  }
  const bindingById = new Map(bindings.map((item) => [item.bindingId, item]));
  const snapshotsByBinding = new Map(bindings.map((item) => [item.bindingId, []]));
  for (const item of snapshots) {
    if (!bindingById.has(item.bindingId)) {
      throw contractError(
        'Durable snapshot status references an unknown binding.',
        'durable_catalog_snapshot_binding_mismatch',
      );
    }
    snapshotsByBinding.get(item.bindingId).push(item);
  }
  for (const item of bindings) {
    const owned = snapshotsByBinding.get(item.bindingId);
    if (item.snapshotCount !== owned.length) {
      throw contractError(
        'Durable binding status contains an inconsistent snapshot count.',
        'durable_binding_snapshot_count_mismatch',
      );
    }
    const latest = owned
      .slice()
      .sort((left, right) => right.generation - left.generation)[0]?.snapshotHandle ?? null;
    if (item.latestSnapshotHandle !== latest) {
      throw contractError(
        'Durable binding status contains an inconsistent latest snapshot.',
        'durable_binding_latest_snapshot_mismatch',
      );
    }
  }
  return {
    protocolVersion: requireProtocol(raw.protocolVersion),
    bindingCount,
    snapshotCount,
    invalidBindingCount: normalizeInteger(
      raw.invalidBindingCount,
      0,
      Number.MAX_SAFE_INTEGER,
      'invalidBindingCount',
    ),
    discardedSnapshotCount: normalizeInteger(
      raw.discardedSnapshotCount,
      0,
      Number.MAX_SAFE_INTEGER,
      'discardedSnapshotCount',
    ),
    bindings,
    snapshots,
    unavailable: false,
  };
}

function normalizeSnapshotStatus(item) {
  assertNoForbiddenFields(item);
  assertObject(item, 'invalid_durable_snapshot_status');
  return {
    bindingId: normalizeStableId(item.bindingId, 'bindingId'),
    snapshotHandle: normalizeStableId(item.snapshotHandle, 'snapshotHandle'),
    sourceFingerprint: normalizeFingerprint(item.sourceFingerprint, 'sourceFingerprint'),
    artifactFingerprint: normalizeFingerprint(item.artifactFingerprint, 'artifactFingerprint'),
    fileName: normalizeCsvFileName(item.fileName),
    generation: normalizeInteger(item.generation, 1, Number.MAX_SAFE_INTEGER, 'generation'),
    parquetBytes: normalizeInteger(item.parquetBytes, 1, MAX_DURABLE_PARQUET_BYTES, 'parquetBytes'),
    manifestBytes: normalizeInteger(item.manifestBytes, 1, MAX_DURABLE_MANIFEST_BYTES, 'manifestBytes'),
    rowCount: normalizeInteger(item.rowCount, 0, MAX_DURABLE_ROWS, 'rowCount'),
    columnCount: normalizeInteger(item.columnCount, 1, MAX_DURABLE_COLUMNS, 'columnCount'),
  };
}

function normalizeReleaseResponse(raw, snapshot) {
  assertNoForbiddenFields(raw);
  assertObject(raw, 'invalid_durable_release_response');
  const response = {
    protocolVersion: requireProtocol(raw.protocolVersion),
    snapshotHandle: normalizeStableId(raw.snapshotHandle, 'snapshotHandle'),
    artifactFingerprint: normalizeFingerprint(raw.artifactFingerprint, 'artifactFingerprint'),
    released: requireBoolean(raw.released, 'released'),
  };
  if (
    response.snapshotHandle !== snapshot.snapshotHandle
    || response.artifactFingerprint !== snapshot.artifactFingerprint
  ) {
    throw contractError(
      'Durable release identity does not match the selected snapshot.',
      'durable_release_identity_mismatch',
    );
  }
  return response;
}

function normalizeRemoveBindingResponse(raw, bindingId) {
  assertNoForbiddenFields(raw);
  assertObject(raw, 'invalid_durable_remove_binding_response');
  const response = {
    protocolVersion: requireProtocol(raw.protocolVersion),
    bindingId: normalizeStableId(raw.bindingId, 'bindingId'),
    removed: requireBoolean(raw.removed, 'removed'),
    deletedSnapshotCount: normalizeInteger(
      raw.deletedSnapshotCount,
      0,
      MAX_DURABLE_SNAPSHOTS_PER_BINDING,
      'deletedSnapshotCount',
    ),
  };
  if (response.bindingId !== bindingId) {
    throw contractError(
      'Durable binding removal identity does not match the request.',
      'durable_remove_binding_identity_mismatch',
    );
  }
  return response;
}

function normalizeClearCacheResponse(raw) {
  assertNoForbiddenFields(raw);
  assertObject(raw, 'invalid_durable_clear_cache_response');
  return {
    protocolVersion: requireProtocol(raw.protocolVersion),
    deletedSnapshotCount: normalizeInteger(
      raw.deletedSnapshotCount,
      0,
      MAX_DURABLE_SNAPSHOTS,
      'deletedSnapshotCount',
    ),
    remainingBindingCount: normalizeInteger(
      raw.remainingBindingCount,
      0,
      MAX_DURABLE_BINDINGS,
      'remainingBindingCount',
    ),
  };
}

function emptyUnavailableStatus() {
  return {
    protocolVersion: DURABLE_CATALOG_PROTOCOL_VERSION,
    bindingCount: 0,
    snapshotCount: 0,
    invalidBindingCount: 0,
    discardedSnapshotCount: 0,
    bindings: [],
    snapshots: [],
    unavailable: true,
  };
}

function normalizeColumns(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_DURABLE_COLUMNS) {
    throw contractError('Durable snapshot columns are invalid.', 'invalid_durable_columns');
  }
  const seen = new Set();
  return value.map((column, index) => {
    const name = String(column?.name ?? '');
    const dataType = String(column?.dataType ?? '').toLowerCase();
    if (!name || name.length > 512 || /[\u0000-\u001f\u007f]/u.test(name)) {
      throw contractError(`Durable column ${index + 1} has an invalid name.`, 'invalid_durable_column');
    }
    if (seen.has(name)) {
      throw contractError(`Durable column ${JSON.stringify(name)} is duplicated.`, 'duplicate_durable_column');
    }
    if (dataType !== 'text') {
      throw contractError(
        `Durable column ${JSON.stringify(name)} must remain text in Phase C3.`,
        'unsupported_durable_column_type',
      );
    }
    seen.add(name);
    return { name, dataType: 'text' };
  });
}

function normalizeRow(row, columnCount, rowIndex) {
  if (!Array.isArray(row) || row.length !== columnCount) {
    throw contractError(
      `Durable row ${rowIndex + 1} does not match the snapshot schema.`,
      'durable_row_shape_mismatch',
    );
  }
  return row.map((value, columnIndex) => {
    if (value === null || typeof value === 'string') return value;
    throw contractError(
      `Durable row ${rowIndex + 1}, column ${columnIndex + 1} is not text or null.`,
      'durable_cell_type_mismatch',
    );
  });
}

function normalizeStableId(value, field) {
  const text = String(value ?? '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(text)) {
    throw contractError(`${field} must be a safe opaque identifier.`, 'invalid_durable_stable_id');
  }
  return text;
}

function normalizeFingerprint(value, field) {
  const text = String(value ?? '').toLowerCase();
  if (!/^[0-9a-f]{16,128}$/u.test(text)) {
    throw contractError(`${field} must contain 16 to 128 hexadecimal characters.`, 'invalid_durable_fingerprint');
  }
  return text;
}

function normalizeCsvFileName(value) {
  const text = String(value ?? '');
  if (
    !text
    || text.length > 255
    || /[\\/\u0000-\u001f\u007f]/u.test(text)
    || !text.toLowerCase().endsWith('.csv')
  ) {
    throw contractError('Durable catalog metadata contains an invalid CSV file name.', 'invalid_durable_file_name');
  }
  return text;
}

function normalizeInteger(value, minimum, maximum, field) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw contractError(`${field} must be an integer from ${minimum} to ${maximum}.`, 'invalid_durable_integer');
  }
  return number;
}

function normalizeDuration(value) {
  const number = Number(value ?? 0);
  if (!Number.isFinite(number) || number < 0) {
    throw contractError('Durable duration must be a non-negative number.', 'invalid_durable_duration');
  }
  return number;
}

function requireBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw contractError(`${field} must be boolean.`, 'invalid_durable_boolean');
  }
  return value;
}

function requireProtocol(value) {
  if (value !== DURABLE_CATALOG_PROTOCOL_VERSION || value !== EXECUTION_PROTOCOL_VERSION) {
    throw contractError('Durable catalog protocol is unsupported.', 'unsupported_durable_catalog_protocol');
  }
  return value;
}

function sameColumns(left, right) {
  return left.length === right.length && left.every((column, index) => (
    column.name === right[index].name && column.dataType === right[index].dataType
  ));
}

function requireSnapshot(value) {
  if (!value) {
    throw contractError('Refresh a durable binding before requesting a page.', 'durable_snapshot_not_selected');
  }
  return value;
}

function assertInvoke(invoke) {
  if (typeof invoke !== 'function') {
    throw contractError('Tauri durable native catalog is unavailable.', 'durable_catalog_invoke_unavailable');
  }
}

function assertObject(value, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw contractError('Durable native catalog returned an invalid response.', code);
  }
}

function assertNoForbiddenFields(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replaceAll('_', '').replaceAll('-', '');
    if (FORBIDDEN_FIELDS.has(normalized)) {
      throw contractError(
        `Durable catalog response exposed forbidden field ${JSON.stringify(key)}.`,
        'durable_catalog_path_or_sql_disclosure',
      );
    }
    assertNoForbiddenFields(child, seen);
  }
}

function clone(value) {
  return structuredClone(value);
}

function contractError(message, code) {
  return new ExecutionContractError(message, code);
}
