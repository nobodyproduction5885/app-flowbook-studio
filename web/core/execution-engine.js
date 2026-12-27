export const EXECUTION_PROTOCOL_VERSION = 1;
export const DEFAULT_EXECUTION_PAGE_SIZE = 50;
export const MAX_EXECUTION_PAGE_SIZE = 1_000;
export const MAX_EXECUTION_OFFSET = 10_000_000;
export const MAX_EXECUTION_SEARCH_LENGTH = 512;
export const EXECUTION_FLOW_PLAN_VERSION = 1;
export const MAX_EXECUTION_FLOW_STEPS = 32;
export const MAX_EXECUTION_FLOW_PLAN_BYTES = 64 * 1024;

export const EXECUTION_PREFERENCES = Object.freeze({
  AUTO: 'auto',
  BROWSER: 'browser',
  NATIVE: 'native',
});

const SAFE_EXECUTION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_FINGERPRINT = /^[A-Fa-f0-9]{16,128}$/;
const SORT_DIRECTIONS = new Set(['asc', 'desc']);

export class ExecutionContractError extends Error {
  constructor(message, code = 'execution_contract_error', details = null) {
    super(message);
    this.name = 'ExecutionContractError';
    this.code = code;
    this.details = details;
  }
}

export function createBrowserExecutionCapabilities() {
  return Object.freeze({
    available: true,
    authoritative: true,
    protocolVersion: EXECUTION_PROTOCOL_VERSION,
    engine: Object.freeze({ name: 'flowbook-browser', version: null }),
    features: Object.freeze({
      snapshotRegistration: false,
      pagedRead: true,
      search: true,
      sorting: true,
      release: false,
      executionStatus: false,
      sourceScan: false,
      immutableSnapshots: false,
      durableSnapshots: false,
      flowExecution: false,
      cancellation: false,
      fixedPrecisionDecimals: false,
    }),
    limits: Object.freeze({
      maxPageSize: MAX_EXECUTION_PAGE_SIZE,
      maxOffset: MAX_EXECUTION_OFFSET,
      maxSearchLength: MAX_EXECUTION_SEARCH_LENGTH,
      nativeFlowPlanVersion: null,
      maxFlowSteps: null,
      maxFlowPlanBytes: null,
    }),
  });
}

// The unbundled Tauri shell opts into the supported public global API.
// Private framework internals are intentionally not an invocation fallback.
export function resolveTauriInvoke(scope = globalThis) {
  const publicCore = scope?.__TAURI__?.core;
  return typeof publicCore?.invoke === 'function'
    ? publicCore.invoke.bind(publicCore)
    : null;
}

export async function discoverExecutionCapabilities({ scope = globalThis, invoke = null } = {}) {
  const browser = createBrowserExecutionCapabilities();
  const invokeCommand = invoke ?? resolveTauriInvoke(scope);
  if (typeof invokeCommand !== 'function') {
    return Object.freeze({
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      browser,
      native: unavailableNativeCapabilities('Tauri invoke is unavailable in this runtime.'),
    });
  }

  try {
    const response = await invokeCommand('native_engine_info');
    return Object.freeze({
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      browser,
      native: normalizeNativeCapabilities(response),
    });
  } catch (error) {
    return Object.freeze({
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      browser,
      native: unavailableNativeCapabilities(errorMessage(error)),
    });
  }
}

export function selectExecutionMode(capabilities, preference = EXECUTION_PREFERENCES.AUTO) {
  validateCapabilities(capabilities);
  if (!Object.values(EXECUTION_PREFERENCES).includes(preference)) {
    throw new ExecutionContractError(
      `Unknown execution preference ${JSON.stringify(preference)}.`,
      'invalid_execution_preference',
      { preference },
    );
  }

  if (preference === EXECUTION_PREFERENCES.BROWSER) {
    return { mode: 'browser', experimental: false, reason: 'Browser execution was explicitly selected.' };
  }

  const nativeReady = capabilities.native.available
    && capabilities.native.protocolVersion === EXECUTION_PROTOCOL_VERSION
    && capabilities.native.features.snapshotRegistration
    && capabilities.native.features.pagedRead;

  if (preference === EXECUTION_PREFERENCES.NATIVE) {
    if (!nativeReady) {
      throw new ExecutionContractError(
        'Native execution was requested, but the compatible snapshot-registration and paging boundary is unavailable.',
        'native_execution_unavailable',
        {
          available: capabilities.native.available,
          protocolVersion: capabilities.native.protocolVersion,
          error: capabilities.native.error,
        },
      );
    }
    return {
      mode: 'native',
      experimental: !capabilities.native.authoritative,
      reason: capabilities.native.authoritative
        ? null
        : 'Native execution is available only as an explicit non-authoritative experiment.',
    };
  }

  if (nativeReady && capabilities.native.authoritative) {
    return { mode: 'native', experimental: false, reason: null };
  }

  return {
    mode: 'browser',
    experimental: false,
    reason: capabilities.native.error
      ?? (nativeReady
        ? 'Native execution is available but not authoritative; browser execution remains selected.'
        : 'A compatible native snapshot-registration and paging boundary is not available.'),
  };
}

export function normalizeExecutionPageRequest(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ExecutionContractError('An execution page request must be an object.', 'invalid_page_request');
  }
  const tableId = normalizeStableId(input.tableId, 'tableId');
  const fingerprint = normalizeFingerprint(input.fingerprint);
  const offset = normalizeInteger(input.offset, 0, 0, MAX_EXECUTION_OFFSET, 'offset');
  const limit = normalizeInteger(input.limit, DEFAULT_EXECUTION_PAGE_SIZE, 1, MAX_EXECUTION_PAGE_SIZE, 'limit');
  const search = String(input.search ?? '').trim();
  if (search.length > MAX_EXECUTION_SEARCH_LENGTH) {
    throw new ExecutionContractError(
      `search must not exceed ${MAX_EXECUTION_SEARCH_LENGTH} characters.`,
      'search_limit',
    );
  }

  let sort = null;
  if (input.sort !== null && input.sort !== undefined) {
    if (!input.sort || typeof input.sort !== 'object' || Array.isArray(input.sort)) {
      throw new ExecutionContractError('sort must be an object or null.', 'invalid_sort');
    }
    const column = normalizeColumnName(input.sort.column, 'sort.column');
    const direction = String(input.sort.direction ?? 'asc').toLowerCase();
    if (!SORT_DIRECTIONS.has(direction)) {
      throw new ExecutionContractError('sort.direction must be asc or desc.', 'invalid_sort_direction');
    }
    sort = { column, direction };
  }

  return {
    protocolVersion: EXECUTION_PROTOCOL_VERSION,
    tableId,
    fingerprint,
    offset,
    limit,
    search,
    sort,
  };
}

function normalizeNativeCapabilities(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const features = raw.features && typeof raw.features === 'object'
    ? raw.features
    : raw.capabilities && typeof raw.capabilities === 'object'
      ? raw.capabilities
      : {};
  const limits = raw.limits && typeof raw.limits === 'object' ? raw.limits : {};
  return Object.freeze({
    available: true,
    authoritative: raw.authoritative === true,
    protocolVersion: positiveInteger(raw.protocolVersion ?? raw.protocol_version),
    engine: Object.freeze({
      name: String(raw.engine ?? raw.application ?? 'duckdb'),
      version: optionalText(raw.duckdbVersion ?? raw.duckdb_version ?? raw.engineVersion ?? raw.engine_version),
    }),
    features: Object.freeze({
      snapshotRegistration: feature(features, 'snapshotRegistration', 'snapshot_registration'),
      pagedRead: feature(features, 'pagedRead', 'paged_read'),
      search: feature(features, 'search'),
      sorting: feature(features, 'sorting'),
      release: feature(features, 'release'),
      executionStatus: feature(features, 'executionStatus', 'execution_status'),
      sourceScan: feature(features, 'sourceScan', 'source_scan'),
      immutableSnapshots: feature(features, 'immutableSnapshots', 'immutable_snapshots'),
      durableSnapshots: feature(features, 'durableSnapshots', 'durable_snapshots'),
      flowExecution: feature(features, 'flowExecution', 'flow_execution'),
      cancellation: feature(features, 'cancellation'),
      fixedPrecisionDecimals: feature(features, 'fixedPrecisionDecimals', 'fixed_precision_decimals'),
    }),
    limits: Object.freeze({
      maxPageSize: boundedCapabilityInteger(limits.maxPageSize ?? limits.max_page_size, MAX_EXECUTION_PAGE_SIZE),
      maxOffset: boundedCapabilityInteger(limits.maxOffset ?? limits.max_offset, MAX_EXECUTION_OFFSET),
      maxSearchLength: boundedCapabilityInteger(
        limits.maxSearchLength ?? limits.max_search_length,
        MAX_EXECUTION_SEARCH_LENGTH,
      ),
      nativeFlowPlanVersion: positiveInteger(
        limits.nativeFlowPlanVersion ?? limits.native_flow_plan_version,
      ),
      maxFlowSteps: boundedCapabilityInteger(
        limits.maxFlowSteps ?? limits.max_flow_steps,
        MAX_EXECUTION_FLOW_STEPS,
      ),
      maxFlowPlanBytes: boundedCapabilityInteger(
        limits.maxFlowPlanBytes ?? limits.max_flow_plan_bytes,
        MAX_EXECUTION_FLOW_PLAN_BYTES,
      ),
    }),
    error: null,
  });
}

function unavailableNativeCapabilities(error) {
  return Object.freeze({
    available: false,
    authoritative: false,
    protocolVersion: null,
    engine: null,
    features: Object.freeze({
      snapshotRegistration: false,
      pagedRead: false,
      search: false,
      sorting: false,
      release: false,
      executionStatus: false,
      sourceScan: false,
      immutableSnapshots: false,
      durableSnapshots: false,
      flowExecution: false,
      cancellation: false,
      fixedPrecisionDecimals: false,
    }),
    limits: Object.freeze({
      maxPageSize: null,
      maxOffset: null,
      maxSearchLength: null,
      nativeFlowPlanVersion: null,
      maxFlowSteps: null,
      maxFlowPlanBytes: null,
    }),
    error,
  });
}

function validateCapabilities(capabilities) {
  if (!capabilities || typeof capabilities !== 'object') {
    throw new ExecutionContractError('Execution capabilities are required.', 'missing_execution_capabilities');
  }
  if (capabilities.protocolVersion !== EXECUTION_PROTOCOL_VERSION) {
    throw new ExecutionContractError('The execution capability protocol is unsupported.', 'unsupported_execution_protocol');
  }
  if (!capabilities.browser?.available || !capabilities.browser?.features) {
    throw new ExecutionContractError('Browser execution capabilities are incomplete.', 'invalid_browser_capabilities');
  }
  if (!capabilities.native?.features) {
    throw new ExecutionContractError('Native execution capabilities are incomplete.', 'invalid_native_capabilities');
  }
}

function normalizeStableId(value, path) {
  const text = String(value ?? '');
  if (!SAFE_EXECUTION_ID.test(text)) {
    throw new ExecutionContractError(`${path} must be a safe stable identifier.`, 'invalid_stable_id', { path, value });
  }
  return text;
}

function normalizeFingerprint(value) {
  const text = String(value ?? '').toLowerCase();
  if (!SAFE_FINGERPRINT.test(text)) {
    throw new ExecutionContractError(
      'fingerprint must contain 16–128 hexadecimal characters.',
      'invalid_fingerprint',
    );
  }
  return text;
}

function normalizeColumnName(value, path) {
  const text = String(value ?? '');
  if (!text || text.length > 512 || /[\u0000-\u001f\u007f]/u.test(text)) {
    throw new ExecutionContractError(`${path} must contain 1–512 printable characters.`, 'invalid_column_name');
  }
  return text;
}

function normalizeInteger(value, fallback, minimum, maximum, path) {
  const number = value === null || value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new ExecutionContractError(
      `${path} must be an integer from ${minimum} to ${maximum}.`,
      `invalid_${path}`,
    );
  }
  return number;
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function boundedCapabilityInteger(value, maximum) {
  const number = positiveInteger(value);
  return number === null ? null : Math.min(number, maximum);
}

function feature(value, camelName, snakeName = camelName) {
  // Rust's protocol uses JSON booleans. Never interpret string/number flags as authority.
  return (value?.[camelName] ?? value?.[snakeName]) === true;
}

function optionalText(value) {
  return value === null || value === undefined || String(value).trim() === '' ? null : String(value);
}

function errorMessage(error) {
  if (typeof error?.message === 'string') return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}
