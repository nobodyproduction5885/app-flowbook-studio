import { valueKey } from './utils.js';

export function makeRowKey(row, keyColumns) {
  if (!Array.isArray(keyColumns) || keyColumns.length === 0) return null;
  const values = keyColumns.map((column) => valueKey(row?.[column]));
  if (values.some((value) => value === '')) return null;
  return JSON.stringify(values);
}

export function validateKeys(rows, keyColumns) {
  if (!Array.isArray(keyColumns) || keyColumns.length === 0) {
    return { valid: false, missingKeyRows: rows.length, duplicateRows: 0, duplicateKeys: [], index: new Map(), message: 'No stable row key is configured.' };
  }
  const index = new Map();
  const duplicateKeys = new Set();
  let missingKeyRows = 0;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    const key = makeRowKey(row, keyColumns);
    if (key === null) {
      missingKeyRows += 1;
      continue;
    }
    if (index.has(key)) duplicateKeys.add(key);
    else index.set(key, rowIndex);
  }
  let duplicateRows = 0;
  if (duplicateKeys.size) {
    for (const row of rows) if (duplicateKeys.has(makeRowKey(row, keyColumns))) duplicateRows += 1;
  }
  const valid = missingKeyRows === 0 && duplicateKeys.size === 0;
  const message = valid
    ? `${rows.length} stable keys validated.`
    : `${missingKeyRows} rows have missing keys; ${duplicateRows} rows participate in duplicate keys.`;
  return { valid, missingKeyRows, duplicateRows, duplicateKeys: [...duplicateKeys], index, message };
}

export function reconcileOverlays(rows, keyColumns, overlays = {}, priorOrphans = {}) {
  const validation = validateKeys(rows, keyColumns);
  if (!validation.valid) {
    return {
      valid: false,
      validation,
      overlays: { ...overlays },
      orphans: { ...priorOrphans },
      stats: { matched: 0, newRows: 0, orphaned: Object.keys(priorOrphans).length, recovered: 0 },
    };
  }

  const activeKeys = new Set(validation.index.keys());
  const nextOverlays = {};
  const nextOrphans = { ...priorOrphans };
  let matched = 0;
  let newRows = 0;
  let recovered = 0;

  for (const key of activeKeys) {
    if (Object.prototype.hasOwnProperty.call(overlays, key)) {
      nextOverlays[key] = overlays[key];
      matched += 1;
    } else if (Object.prototype.hasOwnProperty.call(nextOrphans, key)) {
      nextOverlays[key] = nextOrphans[key];
      delete nextOrphans[key];
      recovered += 1;
    } else {
      newRows += 1;
    }
  }

  for (const [key, values] of Object.entries(overlays)) {
    if (!activeKeys.has(key) && Object.keys(values ?? {}).length) nextOrphans[key] = values;
  }

  return {
    valid: true,
    validation,
    overlays: nextOverlays,
    orphans: nextOrphans,
    stats: { matched, newRows, orphaned: Object.keys(nextOrphans).length, recovered },
  };
}

export function applyOverlays(rows, keyColumns, overlayColumns = [], overlays = {}) {
  return rows.map((row) => {
    const key = makeRowKey(row, keyColumns);
    const values = key ? overlays[key] ?? {} : {};
    const next = { ...row, __row_key: key };
    for (const column of overlayColumns) {
      next[column.name] = Object.prototype.hasOwnProperty.call(values, column.id)
        ? values[column.id]
        : column.defaultValue ?? null;
    }
    return next;
  });
}

export function setOverlayValue(overlays, rowKey, columnId, value) {
  if (!rowKey) throw new Error('Cannot store an overlay without a stable row key.');
  const next = { ...overlays, [rowKey]: { ...(overlays[rowKey] ?? {}) } };
  if (value === null || value === undefined || value === '') {
    delete next[rowKey][columnId];
    if (Object.keys(next[rowKey]).length === 0) delete next[rowKey];
  } else {
    next[rowKey][columnId] = value;
  }
  return next;
}

export function overlayAudit(overlays, overlayColumns) {
  const byColumn = Object.fromEntries(overlayColumns.map((column) => [column.id, 0]));
  let populatedRows = 0;
  for (const values of Object.values(overlays ?? {})) {
    if (!values || !Object.keys(values).length) continue;
    populatedRows += 1;
    for (const columnId of Object.keys(values)) byColumn[columnId] = (byColumn[columnId] ?? 0) + 1;
  }
  return { populatedRows, byColumn };
}
