import {
  EXECUTION_PREFERENCES,
  EXECUTION_PROTOCOL_VERSION,
  ExecutionContractError,
  discoverExecutionCapabilities,
  normalizeExecutionPageRequest,
  resolveTauriInvoke,
  selectExecutionMode,
} from './execution-engine.js';
import {
  ExecutionMaterializationError,
  applyCurrentOverlayValues,
  prepareExecutionMaterialization,
} from './execution-materialization.js';

const ROW_KEY_COLUMN = '__row_key';
const VALID_COLUMN_TYPES = new Set(['text', 'number', 'boolean', 'date']);

export const NATIVE_EXECUTION_COMMANDS = Object.freeze({
  register: 'register_native_table',
  page: 'query_native_table',
  release: 'release_native_table',
  status: 'native_execution_status',
});

export function createTableExecutionAdapter(options = {}) {
  const runtime = {
    scope: options.scope ?? globalThis,
    invoke: options.invoke ?? resolveTauriInvoke(options.scope ?? globalThis),
    preference: options.preference ?? EXECUTION_PREFERENCES.AUTO,
    capabilities: options.capabilities ?? null,
  };
  let capabilitiesPromise = runtime.capabilities ? Promise.resolve(runtime.capabilities) : null;
  let currentOptions = { ...options };
  let context = prepareTableContext(currentOptions);
  let activeRegistration = null;
  let disposed = false;

  async function page(pageOptions = {}) {
    assertActive();
    const request = normalizeExecutionPageRequest({
      tableId: context.tableId,
      fingerprint: context.fingerprint,
      offset: pageOptions.offset,
      limit: pageOptions.limit,
      search: pageOptions.search,
      sort: pageOptions.sort,
    });
    const capabilities = await executionCapabilities();
    const selection = selectExecutionMode(capabilities, runtime.preference);

    if (selection.mode !== 'native') {
      return browserPage(context, request, selection.reason);
    }
    const overlayFallback = overlayBrowserFallbackReason(context, request);
    if (overlayFallback) {
      return browserPage(context, request, overlayFallback);
    }
    if (!context.prepared.nativeEligible) {
      throw new ExecutionMaterializationError(
        context.prepared.ineligibilityReason ?? 'The table is not eligible for native execution.',
        'native_materialization_ineligible',
      );
    }
    if (typeof runtime.invoke !== 'function') {
      throw new ExecutionContractError(
        'Native execution was selected without a Tauri invoke boundary.',
        'native_invoke_unavailable',
      );
    }

    try {
      await ensureRegistration();
      const raw = await runtime.invoke(NATIVE_EXECUTION_COMMANDS.page, { request });
      const response = normalizeNativePageResponse(raw, context, request);
      return nativePageResult(context, request, response, selection.experimental);
    } catch (error) {
      const cleanupError = await releaseAfterNativeFailure();
      return browserPage(
        context,
        request,
        errorMessage(error),
        structuredError(error),
        cleanupError ? structuredError(cleanupError) : null,
      );
    }
  }

  async function replaceTable(nextOptions = {}) {
    assertActive();
    const candidateOptions = { ...currentOptions, ...nextOptions };
    const next = prepareTableContext(candidateOptions);
    const sameTableId = next.tableId === context.tableId;
    const sameIdentity = sameTableId && next.fingerprint === context.fingerprint;
    if (sameIdentity && next.registrationSignature !== context.registrationSignature) {
      throw new ExecutionContractError(
        'The same table ID and fingerprint cannot describe different snapshot rows.',
        'fingerprint_contract_mismatch',
      );
    }

    if (activeRegistration && !sameTableId) {
      await releaseRegistration(activeRegistration);
      activeRegistration = null;
    }
    currentOptions = candidateOptions;
    context = next;
    return describeContext(context);
  }

  async function status() {
    assertActive();
    if (typeof runtime.invoke !== 'function') {
      return {
        protocolVersion: EXECUTION_PROTOCOL_VERSION,
        tableCount: 0,
        tables: [],
        unavailable: true,
      };
    }
    return runtime.invoke(NATIVE_EXECUTION_COMMANDS.status, {});
  }

  async function release() {
    assertActive();
    if (!activeRegistration) return false;
    const registration = activeRegistration;
    await releaseRegistration(registration);
    activeRegistration = null;
    return true;
  }

  async function reset() {
    return release();
  }

  async function dispose() {
    if (disposed) return;
    if (activeRegistration) {
      await releaseRegistration(activeRegistration);
      activeRegistration = null;
    }
    disposed = true;
  }

  function describe() {
    return {
      ...describeContext(context),
      preference: runtime.preference,
      registered: activeRegistration ? { ...activeRegistration } : null,
      disposed,
    };
  }

  async function executionCapabilities() {
    if (!capabilitiesPromise) {
      capabilitiesPromise = discoverExecutionCapabilities({
        scope: runtime.scope,
        invoke: runtime.invoke,
      });
    }
    return capabilitiesPromise;
  }

  async function ensureRegistration() {
    if (
      activeRegistration
      && activeRegistration.tableId === context.tableId
      && activeRegistration.fingerprint === context.fingerprint
      && activeRegistration.signature === context.registrationSignature
    ) {
      return activeRegistration;
    }

    const previous = activeRegistration;
    const request = registrationRequest(context);
    const raw = await runtime.invoke(NATIVE_EXECUTION_COMMANDS.register, { request });
    const response = normalizeRegistrationResponse(raw, context);
    const next = {
      tableId: response.tableId,
      fingerprint: response.fingerprint,
      signature: context.registrationSignature,
    };

    if (previous && previous.tableId !== next.tableId) {
      try {
        await releaseRegistration(previous);
      } catch (error) {
        try {
          await releaseRegistration(next);
        } catch {
          // Preserve the first cleanup error; status can reveal any remaining derived cache.
        }
        throw error;
      }
    }
    activeRegistration = next;
    return next;
  }

  async function releaseRegistration(registration) {
    if (typeof runtime.invoke !== 'function') return false;
    const request = {
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      tableId: registration.tableId,
      fingerprint: registration.fingerprint,
    };
    const response = await runtime.invoke(NATIVE_EXECUTION_COMMANDS.release, { request });
    if (!response || response.protocolVersion !== EXECUTION_PROTOCOL_VERSION) {
      throw new ExecutionContractError(
        'Native release returned an unsupported response.',
        'invalid_native_release_response',
      );
    }
    return Boolean(response.released);
  }

  async function releaseAfterNativeFailure() {
    if (!activeRegistration) return null;
    const registration = activeRegistration;
    activeRegistration = null;
    try {
      await releaseRegistration(registration);
      return null;
    } catch (error) {
      return error;
    }
  }

  function assertActive() {
    if (disposed) {
      throw new ExecutionContractError('The execution adapter is disposed.', 'execution_adapter_disposed');
    }
  }

  return Object.freeze({
    page,
    replaceTable,
    status,
    release,
    reset,
    dispose,
    describe,
  });
}

function prepareTableContext(options) {
  const tableId = normalizeExecutionPageRequest({
    tableId: options.tableId,
    fingerprint: options.fingerprint,
  }).tableId;
  const fingerprint = normalizeExecutionPageRequest({
    tableId,
    fingerprint: options.fingerprint,
  }).fingerprint;
  if (!Array.isArray(options.columns)) {
    throw new ExecutionContractError('columns must be an array.', 'invalid_columns');
  }
  if (options.columns.includes(ROW_KEY_COLUMN)) {
    throw new ExecutionContractError(
      `${ROW_KEY_COLUMN} is a reserved execution column and must not be displayed source data.`,
      'reserved_row_key_column',
    );
  }

  const overlayColumns = Array.isArray(options.overlayColumns) ? options.overlayColumns : [];
  const overlayNames = overlayColumns.map((column) => String(column?.name ?? ''));
  if (overlayNames.includes(ROW_KEY_COLUMN)) {
    throw new ExecutionContractError(
      `${ROW_KEY_COLUMN} cannot be used as an overlay column.`,
      'reserved_overlay_column',
    );
  }
  const snapshotColumns = normalizeSnapshotColumns(options, overlayNames);
  const snapshotSet = new Set(snapshotColumns);
  for (const overlayName of overlayNames) {
    if (snapshotSet.has(overlayName)) {
      throw new ExecutionContractError(
        `Overlay column ${JSON.stringify(overlayName)} collides with an authoritative snapshot column.`,
        'overlay_snapshot_collision',
      );
    }
  }

  const expectedDisplay = new Set([...snapshotColumns, ...overlayNames]);
  if (
    options.columns.length !== expectedDisplay.size
    || options.columns.some((column) => !expectedDisplay.has(column))
    || [...expectedDisplay].some((column) => !options.columns.includes(column))
  ) {
    throw new ExecutionContractError(
      'Displayed columns must be the exact union of snapshot and overlay columns.',
      'invalid_display_column_contract',
    );
  }

  const prepared = prepareExecutionMaterialization({
    rows: options.rows,
    columns: options.columns,
    overlayColumns,
  });
  const typeByName = resolveColumnTypes(
    prepared.displayColumns,
    options.columnTypes,
    overlayColumns,
    prepared.materializedRows,
  );
  const executionColumns = prepared.executionColumnNames.map((name) => ({
    name,
    dataType: name === ROW_KEY_COLUMN ? 'text' : typeByName.get(name),
  }));
  validateExecutionRows(prepared.executionRows, executionColumns);
  const displayTypes = new Map(
    prepared.displayColumns.map((name) => [name, typeByName.get(name)]),
  );
  const registrationSignature = JSON.stringify({
    columns: executionColumns,
    rows: prepared.executionRows.map((row) => (
      executionColumns.map((column) => row[column.name] ?? null)
    )),
  });

  return {
    tableId,
    fingerprint,
    snapshotColumns,
    overlayColumns,
    prepared,
    executionColumns,
    displayTypes,
    registrationSignature,
  };
}

function normalizeSnapshotColumns(options, overlayNames) {
  if (overlayNames.length > 0 && !Array.isArray(options.snapshotColumns)) {
    throw new ExecutionContractError(
      'snapshotColumns are required when overlays are configured.',
      'missing_snapshot_columns',
    );
  }
  const values = Array.isArray(options.snapshotColumns) ? options.snapshotColumns : options.columns;
  const seen = new Set();
  return values.map((value) => {
    const name = String(value ?? '');
    if (!name || name === ROW_KEY_COLUMN || seen.has(name)) {
      throw new ExecutionContractError(
        `Invalid snapshot column ${JSON.stringify(name)}.`,
        'invalid_snapshot_column',
      );
    }
    seen.add(name);
    return name;
  });
}

function resolveColumnTypes(columnNames, configured, overlayColumns, rows) {
  const configuredMap = new Map();
  if (configured instanceof Map) {
    for (const [name, type] of configured.entries()) configuredMap.set(String(name), String(type));
  } else if (Array.isArray(configured)) {
    for (const column of configured) configuredMap.set(String(column?.name ?? ''), String(column?.dataType ?? column?.type ?? ''));
  } else if (configured && typeof configured === 'object') {
    for (const [name, type] of Object.entries(configured)) configuredMap.set(name, String(type));
  }
  for (const overlay of overlayColumns) {
    if (overlay?.name && overlay?.type) configuredMap.set(String(overlay.name), String(overlay.type));
  }

  return new Map(columnNames.map((name) => {
    const configuredType = configuredMap.get(name)?.toLowerCase();
    const type = configuredType || inferColumnType(rows, name);
    if (!VALID_COLUMN_TYPES.has(type)) {
      throw new ExecutionContractError(
        `Column ${JSON.stringify(name)} has unsupported type ${JSON.stringify(type)}.`,
        'unsupported_execution_type',
      );
    }
    return [name, type];
  }));
}

function inferColumnType(rows, name) {
  const value = rows.find((row) => row?.[name] !== null && row?.[name] !== undefined)?.[name];
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'text';
}

function registrationRequest(context) {
  return {
    protocolVersion: EXECUTION_PROTOCOL_VERSION,
    tableId: context.tableId,
    fingerprint: context.fingerprint,
    columns: context.executionColumns,
    rows: context.prepared.executionRows.map((row) => (
      context.executionColumns.map((column) => row[column.name] ?? null)
    )),
  };
}

function normalizeRegistrationResponse(raw, context) {
  if (!raw || typeof raw !== 'object') {
    throw new ExecutionContractError('Native registration returned no response.', 'invalid_native_registration_response');
  }
  if (
    raw.protocolVersion !== EXECUTION_PROTOCOL_VERSION
    || raw.tableId !== context.tableId
    || String(raw.fingerprint).toLowerCase() !== context.fingerprint
    || raw.rowCount !== context.prepared.executionRows.length
    || raw.columnCount !== context.executionColumns.length
  ) {
    throw new ExecutionContractError(
      'Native registration response does not match the requested snapshot.',
      'native_registration_mismatch',
    );
  }
  return raw;
}

function normalizeNativePageResponse(raw, context, request) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.rows) || !Array.isArray(raw.columns)) {
    throw new ExecutionContractError('Native paging returned an invalid response.', 'invalid_native_page_response');
  }
  if (
    raw.protocolVersion !== EXECUTION_PROTOCOL_VERSION
    || raw.tableId !== request.tableId
    || String(raw.fingerprint).toLowerCase() !== request.fingerprint
    || raw.offset !== request.offset
    || raw.limit !== request.limit
    || !Number.isSafeInteger(raw.totalRows)
    || raw.totalRows < 0
  ) {
    throw new ExecutionContractError(
      'Native page metadata does not match the request.',
      'native_page_metadata_mismatch',
    );
  }
  if (
    raw.columns.length !== context.executionColumns.length
    || raw.columns.some((column, index) => (
      column?.name !== context.executionColumns[index].name
      || String(column?.dataType).toLowerCase() !== context.executionColumns[index].dataType
    ))
  ) {
    throw new ExecutionContractError('Native page columns changed after registration.', 'native_page_column_mismatch');
  }
  if (raw.rows.length > request.limit) {
    throw new ExecutionContractError('Native page exceeded the requested limit.', 'native_page_limit_mismatch');
  }
  validateArrayRows(raw.rows, context.executionColumns);
  return raw;
}

function nativePageResult(context, request, response, experimental) {
  const executionRows = response.rows.map((values) => Object.fromEntries(
    context.executionColumns.map((column, index) => [column.name, values[index] ?? null]),
  ));
  for (const row of executionRows) {
    for (const overlayName of context.prepared.overlayNames) {
      if (Object.prototype.hasOwnProperty.call(row, overlayName)) {
        throw new ExecutionContractError(
          `Native execution returned protected overlay column ${JSON.stringify(overlayName)}.`,
          'native_overlay_collision',
        );
      }
    }
  }
  const rows = applyCurrentOverlayValues(executionRows, context.prepared.overlayByKey)
    .map((row) => projectRow(row, context.prepared.displayColumns));
  return {
    protocolVersion: EXECUTION_PROTOCOL_VERSION,
    mode: 'native',
    experimental,
    tableId: context.tableId,
    fingerprint: context.fingerprint,
    columns: [...context.prepared.displayColumns],
    offset: request.offset,
    limit: request.limit,
    totalRows: response.totalRows,
    rows,
    hasMore: request.offset + rows.length < response.totalRows,
    durationMs: Number(response.durationMs ?? 0),
    fallbackReason: null,
    nativeError: null,
    cleanupError: null,
  };
}

function overlayBrowserFallbackReason(context, request) {
  if (context.prepared.overlayNames.length === 0) return null;
  if (request.search) {
    return 'Search with current overlay values remains browser-authoritative.';
  }
  if (request.sort && context.prepared.overlayNames.includes(request.sort.column)) {
    return `Sorting by overlay column ${JSON.stringify(request.sort.column)} remains browser-authoritative.`;
  }
  return null;
}

function browserPage(context, request, fallbackReason = null, nativeError = null, cleanupError = null) {
  const started = performanceNow();
  const search = request.search.toLowerCase();
  let decorated = context.prepared.materializedRows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => !search || context.prepared.displayColumns.some((column) => (
      searchableValue(row[column]).includes(search)
    )));

  if (request.sort) {
    const type = context.displayTypes.get(request.sort.column);
    if (!type) {
      throw new ExecutionContractError(
        `Unknown browser sort column ${JSON.stringify(request.sort.column)}.`,
        'unknown_sort_column',
      );
    }
    decorated = [...decorated].sort((left, right) => {
      const leftValue = left.row[request.sort.column];
      const rightValue = right.row[request.sort.column];
      const leftNull = leftValue === null || leftValue === undefined;
      const rightNull = rightValue === null || rightValue === undefined;
      if (leftNull || rightNull) {
        if (leftNull && rightNull) return left.index - right.index;
        return leftNull ? 1 : -1;
      }
      let comparison = compareTypedValues(leftValue, rightValue, type);
      if (request.sort.direction === 'desc') comparison *= -1;
      return comparison || left.index - right.index;
    });
  }

  const totalRows = decorated.length;
  const rows = decorated
    .slice(request.offset, request.offset + request.limit)
    .map(({ row }) => projectRow(row, context.prepared.displayColumns));
  return {
    protocolVersion: EXECUTION_PROTOCOL_VERSION,
    mode: 'browser',
    experimental: false,
    tableId: context.tableId,
    fingerprint: context.fingerprint,
    columns: [...context.prepared.displayColumns],
    offset: request.offset,
    limit: request.limit,
    totalRows,
    rows,
    hasMore: request.offset + rows.length < totalRows,
    durationMs: Math.max(0, performanceNow() - started),
    fallbackReason,
    nativeError,
    cleanupError,
  };
}

function validateExecutionRows(rows, columns) {
  for (const [rowIndex, row] of rows.entries()) {
    for (const [columnIndex, column] of columns.entries()) {
      validateCell(row[column.name] ?? null, column, rowIndex, columnIndex);
    }
  }
}

function validateArrayRows(rows, columns) {
  for (const [rowIndex, row] of rows.entries()) {
    if (!Array.isArray(row) || row.length !== columns.length) {
      throw new ExecutionContractError(
        `Native row ${rowIndex + 1} does not match the registered column shape.`,
        'native_row_shape_mismatch',
      );
    }
    for (const [columnIndex, column] of columns.entries()) {
      validateCell(row[columnIndex] ?? null, column, rowIndex, columnIndex);
    }
  }
}

function validateCell(value, column, rowIndex, columnIndex) {
  if (value === null || value === undefined) return;
  const valid = column.dataType === 'text'
    ? typeof value === 'string'
    : column.dataType === 'number'
      ? typeof value === 'number' && Number.isFinite(value)
      : column.dataType === 'boolean'
        ? typeof value === 'boolean'
        : column.dataType === 'date'
          ? typeof value === 'string' && isValidIsoDate(value)
          : false;
  if (!valid) {
    throw new ExecutionContractError(
      `Row ${rowIndex + 1}, column ${columnIndex + 1} does not match ${column.dataType}.`,
      'invalid_execution_cell',
      { rowIndex, columnIndex, column: column.name },
    );
  }
}

function compareTypedValues(left, right, type) {
  if (type === 'number') return left === right ? 0 : left < right ? -1 : 1;
  if (type === 'boolean') return left === right ? 0 : left ? 1 : -1;
  const leftText = String(left);
  const rightText = String(right);
  return leftText === rightText ? 0 : leftText < rightText ? -1 : 1;
}

function searchableValue(value) {
  return value === null || value === undefined ? '' : String(value).toLowerCase();
}

function projectRow(row, columns) {
  return Object.fromEntries(columns.map((column) => [column, row[column] ?? null]));
}

function isValidIsoDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year === 0 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const maximum = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= maximum;
}

function describeContext(context) {
  return {
    tableId: context.tableId,
    fingerprint: context.fingerprint,
    displayColumns: [...context.prepared.displayColumns],
    executionColumns: context.executionColumns.map((column) => ({ ...column })),
    rowCount: context.prepared.materializedRows.length,
    nativeEligible: context.prepared.nativeEligible,
    ineligibilityReason: context.prepared.ineligibilityReason,
  };
}

function structuredError(error) {
  return {
    code: String(error?.code ?? 'native_execution_failed'),
    message: errorMessage(error),
  };
}

function errorMessage(error) {
  if (typeof error?.message === 'string') return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}

function performanceNow() {
  return globalThis.performance?.now?.() ?? Date.now();
}
