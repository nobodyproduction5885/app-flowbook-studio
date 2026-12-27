const ROW_KEY_COLUMN = '__row_key';

export class ExecutionMaterializationError extends Error {
  constructor(message, code = 'execution_materialization_error', details = null) {
    super(message);
    this.name = 'ExecutionMaterializationError';
    this.code = code;
    this.details = details;
  }
}

export function prepareExecutionMaterialization({ rows, columns, overlayColumns = [] }) {
  if (!Array.isArray(rows)) throw new ExecutionMaterializationError('rows must be an array.', 'invalid_rows');
  if (!Array.isArray(columns)) throw new ExecutionMaterializationError('columns must be an array.', 'invalid_columns');
  if (!Array.isArray(overlayColumns)) {
    throw new ExecutionMaterializationError('overlayColumns must be an array.', 'invalid_overlay_columns');
  }

  const normalizedColumns = normalizeUniqueColumns(columns);
  const displayColumnSet = new Set(normalizedColumns.filter((name) => name !== ROW_KEY_COLUMN));
  const overlayNames = normalizeOverlayNames(overlayColumns, displayColumnSet);
  const overlayNameSet = new Set(overlayNames);
  const materializedRows = rows.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new ExecutionMaterializationError(`Row ${index + 1} must be an object.`, 'invalid_row', { index });
    }
    return { ...row };
  });

  const keyAnalysis = analyzeRowKeys(materializedRows);
  const overlaysConfigured = overlayNames.length > 0;
  const nativeEligible = !overlaysConfigured || materializedRows.length === 0 || keyAnalysis.valid;
  const executionColumnNames = normalizedColumns
    .filter((name) => name !== ROW_KEY_COLUMN)
    .filter((name) => !nativeEligible || !overlayNameSet.has(name));
  if (keyAnalysis.valid && materializedRows.length > 0) executionColumnNames.push(ROW_KEY_COLUMN);

  const executionRows = materializedRows.map((row) => Object.fromEntries(
    executionColumnNames.map((name) => [name, row[name] ?? null]),
  ));
  const overlayByKey = nativeEligible && keyAnalysis.valid && overlaysConfigured
    ? new Map(materializedRows.map((row) => [
        row[ROW_KEY_COLUMN],
        Object.fromEntries(overlayNames.map((name) => [name, row[name] ?? null])),
      ]))
    : new Map();

  return {
    materializedRows,
    displayColumns: normalizedColumns.filter((name) => name !== ROW_KEY_COLUMN),
    executionColumnNames,
    executionRows,
    overlayByKey,
    overlayNames,
    hasStableRowKeys: keyAnalysis.valid,
    nativeEligible,
    ineligibilityReason: nativeEligible ? null : keyAnalysis.reason,
  };
}

export function applyCurrentOverlayValues(rows, overlayByKey) {
  if (!Array.isArray(rows)) throw new ExecutionMaterializationError('rows must be an array.', 'invalid_rows');
  if (!(overlayByKey instanceof Map)) {
    throw new ExecutionMaterializationError('overlayByKey must be a Map.', 'invalid_overlay_map');
  }
  return rows.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new ExecutionMaterializationError(`Row ${index + 1} must be an object.`, 'invalid_row', { index });
    }
    return {
      ...row,
      ...(overlayByKey.get(row[ROW_KEY_COLUMN]) ?? {}),
    };
  });
}

function normalizeUniqueColumns(columns) {
  const seen = new Set();
  return columns.map((value, index) => {
    const name = String(value ?? '');
    if (!name || name.length > 512 || /[\u0000-\u001f\u007f]/u.test(name)) {
      throw new ExecutionMaterializationError(
        `Column ${index + 1} must contain 1–512 printable characters.`,
        'invalid_column_name',
        { index },
      );
    }
    if (seen.has(name)) {
      throw new ExecutionMaterializationError(`Duplicate column ${JSON.stringify(name)}.`, 'duplicate_column');
    }
    seen.add(name);
    return name;
  });
}

function normalizeOverlayNames(overlayColumns, displayColumnSet) {
  const seen = new Set();
  return overlayColumns.map((column, index) => {
    const name = String(column?.name ?? '');
    if (!name) {
      throw new ExecutionMaterializationError(
        `Overlay column ${index + 1} must have a name.`,
        'invalid_overlay_column',
      );
    }
    if (!displayColumnSet.has(name)) {
      throw new ExecutionMaterializationError(
        `Overlay column ${JSON.stringify(name)} is not present in the materialized columns.`,
        'unknown_overlay_column',
      );
    }
    if (seen.has(name)) {
      throw new ExecutionMaterializationError(
        `Duplicate overlay column ${JSON.stringify(name)}.`,
        'duplicate_overlay_column',
      );
    }
    seen.add(name);
    return name;
  });
}

function analyzeRowKeys(rows) {
  if (rows.length === 0) return { valid: false, reason: 'The materialized table has no rows to key.' };
  const seen = new Set();
  for (let index = 0; index < rows.length; index += 1) {
    const key = rows[index][ROW_KEY_COLUMN];
    if (typeof key !== 'string' || key.length === 0) {
      return { valid: false, reason: `Row ${index + 1} does not have a stable row key.` };
    }
    if (seen.has(key)) {
      return { valid: false, reason: `Stable row key ${JSON.stringify(key)} is duplicated.` };
    }
    seen.add(key);
  }
  return { valid: true, reason: null };
}
