import { EXECUTION_PROTOCOL_VERSION } from './execution-engine.js';
import { makeRowKey } from './reconcile.js';
import { getMaterializedTable } from './workbook.js';
import { escapeHtml, formatNumber, inferSchema, sha256 } from './utils.js';

export const NATIVE_TABLE_PREFERENCE_KEY = 'flowbook:experimental-table-execution';
export const NATIVE_TABLE_PREFERENCES = Object.freeze({
  BROWSER: 'browser',
  NATIVE: 'native',
});
export const REQUIRED_NATIVE_TABLE_FEATURES = Object.freeze([
  'snapshotRegistration',
  'pagedRead',
  'search',
  'sorting',
  'release',
]);

export const MAX_NATIVE_TABLE_PAGE_SIZE = 1_000;
let memoryPreference = NATIVE_TABLE_PREFERENCES.BROWSER;
const authoritativeRowKeyIndexCache = new WeakMap();

export function normalizeNativeTablePreference(value) {
  return value === NATIVE_TABLE_PREFERENCES.NATIVE
    ? NATIVE_TABLE_PREFERENCES.NATIVE
    : NATIVE_TABLE_PREFERENCES.BROWSER;
}

export function readNativeTablePreference(storage = safeLocalStorage()) {
  try {
    const value = storage?.getItem?.(NATIVE_TABLE_PREFERENCE_KEY);
    if (value !== null && value !== undefined) {
      memoryPreference = normalizeNativeTablePreference(value);
    }
  } catch {
    // Restricted contexts use the module-local fallback.
  }
  return memoryPreference;
}

export function writeNativeTablePreference(value, storage = safeLocalStorage()) {
  memoryPreference = normalizeNativeTablePreference(value);
  try {
    storage?.setItem?.(NATIVE_TABLE_PREFERENCE_KEY, memoryPreference);
  } catch {
    // Restricted contexts retain the module-local preference.
  }
  return memoryPreference;
}

export function nativeTableCapabilityReason(capabilities) {
  const native = capabilities?.native;
  if (!native?.available) {
    return native?.error ?? 'Native execution is unavailable in this runtime.';
  }
  if (native.protocolVersion !== EXECUTION_PROTOCOL_VERSION) {
    return `Native execution protocol version ${EXECUTION_PROTOCOL_VERSION} is unavailable.`;
  }
  const missing = REQUIRED_NATIVE_TABLE_FEATURES.filter((feature) => !native.features?.[feature]);
  return missing.length
    ? `Native Table integration requires these capabilities: ${missing.join(', ')}.`
    : null;
}

export async function buildNativeExecutionTableId(projectId, queryId) {
  if (!projectId || !queryId) throw new Error('Project and query identities are required for native execution.');
  const digest = await sha256(`${String(projectId)}\u0000${String(queryId)}`);
  const safeDigest = String(digest).replace(/[^A-Za-z0-9]/g, '').slice(0, 64);
  if (!safeDigest) throw new Error('Unable to derive a stable native execution identity.');
  return `flowbook_${safeDigest}`;
}

export async function buildNativeTableContext(project) {
  const table = getMaterializedTable(project);
  if (!table.query || !table.snapshot) return null;

  const tableId = await buildNativeExecutionTableId(project.id, table.query.id);
  const schema = inferSchema(table.rows, table.columns);
  const columnTypes = Object.fromEntries(schema.map((column) => [column.name, column.type]));
  const keyColumns = [...(table.query.table.keyColumns ?? [])];
  const context = {
    projectId: project.id,
    queryId: table.query.id,
    tableId,
    fingerprint: table.snapshot.fingerprint,
    rows: table.rows,
    columns: [...table.columns],
    snapshotColumns: [...table.snapshot.columns],
    overlayColumns: table.query.table.overlayColumns.map((column) => ({ ...column })),
    columnTypes,
    query: table.query,
    snapshot: table.snapshot,
    keyColumns,
    keyValid: Boolean(table.snapshot.keyValidation?.valid),
  };
  context.ineligibilityReason = nativeTableIneligibilityReason(context);
  return context;
}

export function nativeTableIneligibilityReason(context) {
  if (!context?.snapshot?.fingerprint) return 'The active query has no published snapshot fingerprint.';
  if (!Array.isArray(context.rows) || !Array.isArray(context.columns)) {
    return 'The active table is not materialized as rows and columns.';
  }
  const calculatedDiagnostics = context.snapshot?.diagnostics?.some((item) => (
    item?.op === 'calculated_column' && item?.severity !== 'info'
  ));
  if (calculatedDiagnostics || context.rows.some((row) => (
    Object.keys(row ?? {}).some((name) => name.startsWith('__error_'))
  ))) {
    return 'Formula-error metadata remains browser-authoritative in this experimental slice.';
  }
  if (context.overlayColumns?.length && !context.keyValid) {
    return 'Native paging is unavailable because configured overlays do not have a valid stable row key.';
  }
  return null;
}

export function clampNativePageSize(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0
    ? Math.min(number, MAX_NATIVE_TABLE_PAGE_SIZE)
    : 50;
}

export function normalizeNativeOverlayInputValue(definition, rawValue, checked = false) {
  if (definition?.type === 'boolean') return Boolean(checked);
  if (rawValue === '') return definition?.defaultValue ?? null;
  if (definition?.type === 'number') return Number(rawValue);
  return rawValue;
}

export function pageSummary({ offset = 0, limit = 1, totalRows = 0, rowCount = 0 } = {}) {
  const safeLimit = Math.max(1, Number(limit) || 1);
  const safeTotal = Math.max(0, Number(totalRows) || 0);
  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeRowCount = Math.max(0, Number(rowCount) || 0);
  const pageCount = Math.max(1, Math.ceil(safeTotal / safeLimit));
  const pageNumber = Math.min(pageCount, Math.floor(safeOffset / safeLimit) + 1);
  return {
    first: safeTotal && safeRowCount ? safeOffset + 1 : 0,
    last: Math.min(safeOffset + safeRowCount, safeTotal),
    pageNumber,
    pageCount,
  };
}

export function renderNativeTableGrid(rows, columns, query, options = {}) {
  if (!Array.isArray(columns) || columns.length === 0) {
    return '<div class="empty-state" style="min-height:180px"><div><h3>No table columns</h3><p>The current execution page returned no columns.</p></div></div>';
  }
  const calculatedNames = new Set(query?.table?.calculatedColumns?.map((column) => column.name) ?? []);
  const overlaysByName = new Map(query?.table?.overlayColumns?.map((column) => [column.name, column]) ?? []);
  const startIndex = Math.max(0, Number(options.startIndex) || 0);
  const editableOverlays = Boolean(options.editableOverlays);

  return `<table class="data-grid native-execution-grid"><thead><tr><th>#</th>${columns.map((column) => {
    const kind = overlaysByName.has(column) ? 'review' : calculatedNames.has(column) ? 'calc' : 'source';
    return `<th title="${escapeHtml(column)}">${escapeHtml(column)}<span class="column-kind">${kind}</span></th>`;
  }).join('')}</tr></thead><tbody>${rows.map((row, index) => `<tr><td>${startIndex + index + 1}</td>${columns.map((column) => renderNativeCell(row, column, overlaysByName.get(column), editableOverlays)).join('')}</tr>`).join('')}</tbody></table>`;
}

export function reattachNativePageRowKeys(rows, sourceRows, keyColumns) {
  if (!Array.isArray(rows) || !Array.isArray(sourceRows) || !Array.isArray(keyColumns) || keyColumns.length === 0) {
    throw new Error('Native page row keys require page rows, source rows, and stable key columns.');
  }

  const sourceKeys = authoritativeRowKeyIndex(sourceRows, keyColumns);
  return rows.map((row) => {
    const signature = makeRowKey(row, keyColumns);
    const rowKey = signature ? sourceKeys.get(signature) : null;
    if (!rowKey) {
      throw new Error('A native page row could not be matched to the authoritative stable key.');
    }
    return { ...row, __row_key: rowKey };
  });
}

function authoritativeRowKeyIndex(sourceRows, keyColumns) {
  const keySignature = JSON.stringify(keyColumns);
  const cached = authoritativeRowKeyIndexCache.get(sourceRows);
  if (cached?.keySignature === keySignature) return cached.index;

  const index = new Map();
  for (const row of sourceRows) {
    const rowKey = row?.__row_key;
    const signature = makeRowKey(row, keyColumns);
    if (typeof rowKey !== 'string' || rowKey.length === 0 || !signature) {
      throw new Error('The authoritative table contains an invalid stable row key.');
    }
    if (index.has(signature)) {
      throw new Error('The authoritative table contains duplicate stable key values.');
    }
    index.set(signature, rowKey);
  }

  authoritativeRowKeyIndexCache.set(sourceRows, { keySignature, index });
  return index;
}

function renderNativeCell(row, column, overlayDefinition, editableOverlays) {
  const value = row?.[column];
  if (overlayDefinition) {
    const disabled = !editableOverlays || !row?.__row_key;
    if (overlayDefinition.type === 'boolean') {
      return `<td class="overlay-cell boolean" title="Manual overlay"><input class="grid-checkbox" type="checkbox" data-overlay-change data-row-key="${escapeHtml(row?.__row_key ?? '')}" data-column-id="${escapeHtml(overlayDefinition.id)}" ${value ? 'checked' : ''} ${disabled ? 'disabled' : ''} aria-label="${escapeHtml(column)}" /></td>`;
    }
    return `<td class="overlay-cell" title="Manual overlay"><input class="grid-input" type="${overlayDefinition.type === 'number' ? 'number' : 'text'}" data-overlay-change data-row-key="${escapeHtml(row?.__row_key ?? '')}" data-column-id="${escapeHtml(overlayDefinition.id)}" value="${escapeHtml(value ?? '')}" ${disabled ? 'disabled' : ''} aria-label="${escapeHtml(column)}" /></td>`;
  }
  const type = typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : '';
  const display = typeof value === 'number'
    ? formatNumber(value, 2)
    : typeof value === 'boolean'
      ? (value ? 'Yes' : 'No')
      : value === null || value === undefined
        ? ''
        : String(value);
  return `<td class="${type}" title="${escapeHtml(display)}">${escapeHtml(display)}</td>`;
}

function safeLocalStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}
