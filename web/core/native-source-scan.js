import {
  EXECUTION_PROTOCOL_VERSION,
  ExecutionContractError,
  normalizeExecutionPageRequest,
  resolveTauriInvoke,
} from './execution-engine.js';

export const NATIVE_CSV_SOURCE_COMMANDS = Object.freeze({
  select: 'select_native_csv_source',
  page: 'query_native_csv_source',
  release: 'release_native_csv_source',
  status: 'native_csv_source_status',
});

export const MAX_NATIVE_CSV_FILE_BYTES = 512 * 1024 * 1024;
export const MAX_NATIVE_CSV_ROWS = 5_000_000;
export const MAX_NATIVE_CSV_COLUMNS = 256;

const DISCLOSED_FIELD_NAMES = new Set([
  'path',
  'filepath',
  'absolutepath',
  'canonicalpath',
  'sql',
  'querysql',
]);

export function createNativeCsvSourceAdapter(options = {}) {
  const runtime = {
    invoke: options.invoke ?? resolveTauriInvoke(options.scope ?? globalThis),
  };
  let selection = null;
  let disposed = false;

  async function select() {
    assertActive();
    assertInvoke(runtime.invoke);
    if (selection) {
      throw new ExecutionContractError(
        'Release the current native CSV source before selecting another one.',
        'native_csv_source_already_selected',
      );
    }
    const raw = await runtime.invoke(NATIVE_CSV_SOURCE_COMMANDS.select, {});
    if (raw === null || raw === undefined) return null;
    selection = normalizeSelectionResponse(raw);
    return cloneSelection(selection);
  }

  async function page(options = {}) {
    assertActive();
    assertInvoke(runtime.invoke);
    const current = requireSelection(selection);
    const normalized = normalizeExecutionPageRequest({
      tableId: current.sourceHandle,
      fingerprint: current.fingerprint,
      offset: options.offset,
      limit: options.limit,
      search: options.search,
      sort: options.sort,
    });
    const request = {
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      sourceHandle: normalized.tableId,
      fingerprint: normalized.fingerprint,
      offset: normalized.offset,
      limit: normalized.limit,
      search: normalized.search,
      sort: normalized.sort,
    };
    const raw = await runtime.invoke(NATIVE_CSV_SOURCE_COMMANDS.page, { request });
    return normalizePageResponse(raw, current, request);
  }

  async function status() {
    assertActive();
    if (typeof runtime.invoke !== 'function') {
      return {
        protocolVersion: EXECUTION_PROTOCOL_VERSION,
        sourceCount: 0,
        sources: [],
        unavailable: true,
      };
    }
    return normalizeStatusResponse(await runtime.invoke(NATIVE_CSV_SOURCE_COMMANDS.status, {}));
  }

  async function release() {
    assertActive();
    if (!selection) return false;
    assertInvoke(runtime.invoke);
    const current = selection;
    const request = {
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      sourceHandle: current.sourceHandle,
      fingerprint: current.fingerprint,
    };
    const raw = await runtime.invoke(NATIVE_CSV_SOURCE_COMMANDS.release, { request });
    const response = normalizeReleaseResponse(raw, current);
    selection = null;
    return response.released;
  }

  async function dispose() {
    if (disposed) return;
    if (selection) await release();
    disposed = true;
  }

  function describe() {
    return {
      disposed,
      selection: selection ? cloneSelection(selection) : null,
    };
  }

  function assertActive() {
    if (disposed) {
      throw new ExecutionContractError(
        'The native CSV source adapter is disposed.',
        'native_csv_source_adapter_disposed',
      );
    }
  }

  return Object.freeze({ select, page, status, release, dispose, describe });
}

export function normalizeSelectionResponse(raw) {
  assertNoDisclosedFields(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw contractError('Native CSV selection returned no structured response.', 'invalid_native_csv_selection');
  }
  const identity = normalizeSourceIdentity(raw.sourceHandle, raw.fingerprint);
  const columns = normalizeColumns(raw.columns);
  const columnCount = normalizeInteger(raw.columnCount, 1, MAX_NATIVE_CSV_COLUMNS, 'columnCount');
  if (columnCount !== columns.length) {
    throw contractError('Native CSV selection returned inconsistent column metadata.', 'native_csv_column_count_mismatch');
  }
  return {
    protocolVersion: requireProtocol(raw.protocolVersion),
    sourceHandle: identity.sourceHandle,
    fingerprint: identity.fingerprint,
    fileName: normalizeFileName(raw.fileName),
    fileSizeBytes: normalizeInteger(raw.fileSizeBytes, 0, MAX_NATIVE_CSV_FILE_BYTES, 'fileSizeBytes'),
    rowCount: normalizeInteger(raw.rowCount, 0, MAX_NATIVE_CSV_ROWS, 'rowCount'),
    columnCount,
    columns,
    reused: Boolean(raw.reused),
    durationMs: normalizeDuration(raw.durationMs),
  };
}

export function normalizePageResponse(raw, selection, request) {
  assertNoDisclosedFields(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.rows)) {
    throw contractError('Native CSV paging returned an invalid response.', 'invalid_native_csv_page');
  }
  const identity = normalizeSourceIdentity(raw.sourceHandle, raw.fingerprint);
  if (identity.sourceHandle !== request.sourceHandle || identity.fingerprint !== request.fingerprint) {
    throw contractError('Native CSV page identity does not match the request.', 'native_csv_page_identity_mismatch');
  }
  if (requireProtocol(raw.protocolVersion) !== request.protocolVersion) {
    throw contractError('Native CSV page protocol does not match the request.', 'native_csv_page_protocol_mismatch');
  }
  const columns = normalizeColumns(raw.columns);
  if (!sameColumns(columns, selection.columns)) {
    throw contractError('Native CSV page columns changed after source selection.', 'native_csv_page_column_mismatch');
  }
  const offset = normalizeInteger(raw.offset, 0, 10_000_000, 'offset');
  const limit = normalizeInteger(raw.limit, 1, 1_000, 'limit');
  if (offset !== request.offset || limit !== request.limit) {
    throw contractError('Native CSV page window does not match the request.', 'native_csv_page_window_mismatch');
  }
  const totalRows = normalizeInteger(raw.totalRows, 0, selection.rowCount, 'totalRows');
  if (raw.rows.length > limit) {
    throw contractError('Native CSV page exceeded the requested limit.', 'native_csv_page_limit_mismatch');
  }
  const rows = raw.rows.map((row, rowIndex) => normalizeRow(row, columns.length, rowIndex));
  const fileName = normalizeFileName(raw.fileName);
  const fileSizeBytes = normalizeInteger(raw.fileSizeBytes, 0, MAX_NATIVE_CSV_FILE_BYTES, 'fileSizeBytes');
  if (fileName !== selection.fileName || fileSizeBytes !== selection.fileSizeBytes) {
    throw contractError('Native CSV source metadata changed after selection.', 'native_csv_source_metadata_mismatch');
  }
  return {
    protocolVersion: EXECUTION_PROTOCOL_VERSION,
    sourceHandle: identity.sourceHandle,
    fingerprint: identity.fingerprint,
    fileName,
    fileSizeBytes,
    columns,
    offset,
    limit,
    totalRows,
    rows,
    hasMore: offset + rows.length < totalRows,
    durationMs: normalizeDuration(raw.durationMs),
  };
}

export function normalizeStatusResponse(raw) {
  assertNoDisclosedFields(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.sources)) {
    throw contractError('Native CSV status returned an invalid response.', 'invalid_native_csv_status');
  }
  const protocolVersion = requireProtocol(raw.protocolVersion);
  const sourceCount = normalizeInteger(raw.sourceCount, 0, 10_000, 'sourceCount');
  const seen = new Set();
  const sources = raw.sources.map((source) => {
    assertNoDisclosedFields(source);
    const identity = normalizeSourceIdentity(source?.sourceHandle, source?.fingerprint);
    if (seen.has(identity.sourceHandle)) {
      throw contractError('Native CSV status repeated an opaque source handle.', 'duplicate_native_csv_source_handle');
    }
    seen.add(identity.sourceHandle);
    return {
      sourceHandle: identity.sourceHandle,
      fingerprint: identity.fingerprint,
      fileName: normalizeFileName(source?.fileName),
      fileSizeBytes: normalizeInteger(source?.fileSizeBytes, 0, MAX_NATIVE_CSV_FILE_BYTES, 'fileSizeBytes'),
      rowCount: normalizeInteger(source?.rowCount, 0, MAX_NATIVE_CSV_ROWS, 'rowCount'),
      columnCount: normalizeInteger(source?.columnCount, 1, MAX_NATIVE_CSV_COLUMNS, 'columnCount'),
    };
  });
  if (sourceCount !== sources.length) {
    throw contractError('Native CSV status returned an inconsistent source count.', 'native_csv_status_count_mismatch');
  }
  return { protocolVersion, sourceCount, sources, unavailable: false };
}

function normalizeReleaseResponse(raw, selection) {
  assertNoDisclosedFields(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw contractError('Native CSV release returned an invalid response.', 'invalid_native_csv_release');
  }
  const identity = normalizeSourceIdentity(raw.sourceHandle, raw.fingerprint);
  if (identity.sourceHandle !== selection.sourceHandle || identity.fingerprint !== selection.fingerprint) {
    throw contractError('Native CSV release identity does not match the selected source.', 'native_csv_release_identity_mismatch');
  }
  requireProtocol(raw.protocolVersion);
  if (typeof raw.released !== 'boolean') {
    throw contractError('Native CSV release omitted its result.', 'invalid_native_csv_release');
  }
  return { ...identity, protocolVersion: EXECUTION_PROTOCOL_VERSION, released: raw.released };
}

function normalizeSourceIdentity(sourceHandle, fingerprint) {
  const normalized = normalizeExecutionPageRequest({ tableId: sourceHandle, fingerprint });
  return { sourceHandle: normalized.tableId, fingerprint: normalized.fingerprint };
}

function normalizeColumns(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_NATIVE_CSV_COLUMNS) {
    throw contractError('Native CSV columns must contain 1 to 256 descriptors.', 'invalid_native_csv_columns');
  }
  const seen = new Set();
  return value.map((column, index) => {
    const name = String(column?.name ?? '');
    const dataType = String(column?.dataType ?? '').toLowerCase();
    if (!name || name.length > 512 || /[\u0000-\u001f\u007f]/u.test(name)) {
      throw contractError(`Native CSV column ${index + 1} has an invalid name.`, 'invalid_native_csv_column');
    }
    if (seen.has(name)) {
      throw contractError(`Native CSV column ${JSON.stringify(name)} is duplicated.`, 'duplicate_native_csv_column');
    }
    if (dataType !== 'text') {
      throw contractError(
        `Native CSV column ${JSON.stringify(name)} must remain text in Phase C1.`,
        'unsupported_native_csv_column_type',
      );
    }
    seen.add(name);
    return { name, dataType: 'text' };
  });
}

function normalizeRow(row, columnCount, rowIndex) {
  if (!Array.isArray(row) || row.length !== columnCount) {
    throw contractError(`Native CSV row ${rowIndex + 1} does not match the selected schema.`, 'native_csv_row_shape_mismatch');
  }
  return row.map((value, columnIndex) => {
    if (value === null || typeof value === 'string') return value;
    throw contractError(
      `Native CSV row ${rowIndex + 1}, column ${columnIndex + 1} is not text or null.`,
      'native_csv_cell_type_mismatch',
    );
  });
}

function normalizeFileName(value) {
  const fileName = String(value ?? '');
  if (
    !fileName
    || fileName.length > 255
    || /[\\/\u0000-\u001f\u007f]/u.test(fileName)
    || !fileName.toLowerCase().endsWith('.csv')
  ) {
    throw contractError('Native CSV metadata contains an invalid file name.', 'invalid_native_csv_file_name');
  }
  return fileName;
}

function requireProtocol(value) {
  if (value !== EXECUTION_PROTOCOL_VERSION) {
    throw contractError('Native CSV source-scan protocol is unsupported.', 'unsupported_native_csv_protocol');
  }
  return value;
}

function normalizeInteger(value, minimum, maximum, path) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw contractError(`${path} must be an integer from ${minimum} to ${maximum}.`, `invalid_native_csv_${path}`);
  }
  return number;
}

function normalizeDuration(value) {
  const number = Number(value ?? 0);
  if (!Number.isFinite(number) || number < 0) {
    throw contractError('Native CSV duration must be a non-negative number.', 'invalid_native_csv_duration');
  }
  return number;
}

function sameColumns(left, right) {
  return left.length === right.length && left.every((column, index) => (
    column.name === right[index].name && column.dataType === right[index].dataType
  ));
}

function cloneSelection(selection) {
  return { ...selection, columns: selection.columns.map((column) => ({ ...column })) };
}

function requireSelection(selection) {
  if (!selection) {
    throw contractError('Select a native CSV source before requesting a page.', 'native_csv_source_not_selected');
  }
  return selection;
}

function assertInvoke(invoke) {
  if (typeof invoke !== 'function') {
    throw contractError('Tauri native CSV source scanning is unavailable.', 'native_csv_invoke_unavailable');
  }
}

function assertNoDisclosedFields(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replaceAll('_', '').replaceAll('-', '');
    if (DISCLOSED_FIELD_NAMES.has(normalized)) {
      throw contractError(
        `Native CSV response exposed forbidden field ${JSON.stringify(key)}.`,
        'native_csv_path_or_sql_disclosure',
      );
    }
    assertNoDisclosedFields(child, seen);
  }
}

function contractError(message, code) {
  return new ExecutionContractError(message, code);
}
