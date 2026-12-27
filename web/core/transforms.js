import { castValue, collectColumns, compareValues, valueKey } from './utils.js';
import { compileFormula, tryEvaluateFormula } from './formula.js';

const formulaCache = new Map();

export function applyPipeline(input, steps = [], context = {}) {
  let rows = (input.rows ?? []).map((row, index) => ({ ...row, __source_row: row.__source_row ?? index + 2 }));
  let columns = input.columns?.length ? [...input.columns] : collectColumns(rows).filter((name) => !name.startsWith('__'));
  const metrics = [];
  const diagnostics = [];
  const validations = [];
  let keyColumns = [];

  for (const step of steps) {
    const started = performanceNow();
    const beforeRows = rows.length;
    const beforeColumns = columns.length;
    try {
      const result = applyStep({ rows, columns }, step, context, diagnostics);
      rows = result.rows;
      columns = result.columns;
      if (result.keyColumns) keyColumns = result.keyColumns;
      if (result.validation) validations.push(result.validation);
      metrics.push({
        stepId: step.id,
        op: step.op,
        beforeRows,
        afterRows: rows.length,
        beforeColumns,
        afterColumns: columns.length,
        durationMs: Math.max(0, performanceNow() - started),
        status: 'ok',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      diagnostics.push({ severity: 'error', stepId: step.id, op: step.op, message });
      metrics.push({
        stepId: step.id,
        op: step.op,
        beforeRows,
        afterRows: rows.length,
        beforeColumns,
        afterColumns: columns.length,
        durationMs: Math.max(0, performanceNow() - started),
        status: 'error',
        message,
      });
      break;
    }
  }

  return { rows, columns, metrics, diagnostics, keyColumns, validations };
}

function applyStep(table, step, context, diagnostics) {
  const args = step.args ?? [];
  switch (step.op) {
    case 'select': {
      const selected = flattenColumns(args).filter((column) => table.columns.includes(column));
      if (!selected.length) throw new Error('select() did not match any columns');
      return {
        columns: selected,
        rows: table.rows.map((row) => Object.fromEntries([...selected, '__source_row'].filter((column) => column in row).map((column) => [column, row[column]]))),
      };
    }
    case 'remove': {
      const removed = new Set(flattenColumns(args));
      const columns = table.columns.filter((column) => !removed.has(column));
      return { columns, rows: table.rows.map((row) => omit(row, removed)) };
    }
    case 'rename': {
      const [from, to] = args.map(String);
      requireColumn(table, from);
      if (!to.trim()) throw new Error('rename() requires a non-empty target name');
      if (from !== to && table.columns.includes(to)) throw new Error(`Cannot rename ${from}; ${to} already exists`);
      const columns = table.columns.map((column) => (column === from ? to : column));
      const rows = table.rows.map((row) => {
        const next = { ...row };
        next[to] = next[from];
        if (from !== to) delete next[from];
        return next;
      });
      return { columns, rows };
    }
    case 'cast': {
      const [column, type] = args.map(String);
      requireColumn(table, column);
      let errors = 0;
      const rows = table.rows.map((row) => {
        try {
          return { ...row, [column]: castValue(row[column], type) };
        } catch (error) {
          errors += 1;
          if (errors <= 25) diagnostics.push({
            severity: 'warning', stepId: step.id, op: step.op,
            message: `Row ${row.__source_row ?? '?'}: ${error instanceof Error ? error.message : String(error)}`,
          });
          return { ...row, [column]: null, [`__error_${column}`]: error instanceof Error ? error.message : String(error) };
        }
      });
      if (errors > 25) diagnostics.push({ severity: 'warning', stepId: step.id, op: step.op, message: `${errors - 25} additional cast errors omitted` });
      return { ...table, rows };
    }
    case 'filter': {
      const expression = String(args[0] ?? '');
      const compiled = cachedFormula(expression);
      let errors = 0;
      const rows = table.rows.filter((row) => {
        const result = tryEvaluateFormula(compiled, row, context);
        if (result.error) {
          errors += 1;
          if (errors <= 10) diagnostics.push({ severity: 'warning', stepId: step.id, op: step.op, message: `Filter error on source row ${row.__source_row ?? '?'}: ${result.error}` });
          return false;
        }
        return Boolean(result.value);
      });
      return { ...table, rows };
    }
    case 'sort': {
      const [column, direction = 'asc'] = args.map(String);
      requireColumn(table, column);
      const multiplier = direction.toLowerCase() === 'desc' ? -1 : 1;
      return { ...table, rows: [...table.rows].sort((a, b) => compareValues(a[column], b[column]) * multiplier) };
    }
    case 'limit': {
      const count = Math.max(0, Math.trunc(Number(args[0])));
      return { ...table, rows: table.rows.slice(0, count) };
    }
    case 'distinct': {
      const columns = flattenColumns(args);
      const keyColumns = columns.length ? columns : table.columns;
      keyColumns.forEach((column) => requireColumn(table, column));
      const seen = new Set();
      const rows = [];
      for (const row of table.rows) {
        const key = JSON.stringify(keyColumns.map((column) => row[column] ?? null));
        if (!seen.has(key)) {
          seen.add(key);
          rows.push(row);
        }
      }
      return { ...table, rows };
    }
    case 'derive': {
      const [columnRaw, expressionRaw] = args;
      const column = String(columnRaw ?? '').trim();
      const expression = String(expressionRaw ?? '').trim();
      if (!column || !expression) throw new Error('derive() requires a target column and formula');
      const compiled = cachedFormula(expression);
      let errors = 0;
      const rows = table.rows.map((row) => {
        const result = tryEvaluateFormula(compiled, row, context);
        if (result.error) {
          errors += 1;
          if (errors <= 25) diagnostics.push({ severity: 'warning', stepId: step.id, op: step.op, message: `Formula error on source row ${row.__source_row ?? '?'}: ${result.error}` });
        }
        return { ...row, [column]: result.error ? null : result.value, ...(result.error ? { [`__error_${column}`]: result.error } : {}) };
      });
      const columns = table.columns.includes(column) ? table.columns : [...table.columns, column];
      return { rows, columns };
    }
    case 'trim':
    case 'upper':
    case 'lower': {
      const columns = flattenColumns(args);
      columns.forEach((column) => requireColumn(table, column));
      const rows = table.rows.map((row) => {
        const next = { ...row };
        for (const column of columns) {
          if (next[column] === null || next[column] === undefined) continue;
          const text = String(next[column]);
          next[column] = step.op === 'trim' ? text.trim() : step.op === 'upper' ? text.toUpperCase() : text.toLowerCase();
        }
        return next;
      });
      return { ...table, rows };
    }
    case 'replace': {
      const [column, search, replacement = ''] = args;
      requireColumn(table, String(column));
      const rows = table.rows.map((row) => ({
        ...row,
        [column]: row[column] === null || row[column] === undefined ? row[column] : String(row[column]).split(String(search ?? '')).join(String(replacement ?? '')),
      }));
      return { ...table, rows };
    }
    case 'fill_down': {
      const column = String(args[0]);
      requireColumn(table, column);
      let current = null;
      return {
        ...table,
        rows: table.rows.map((row) => {
          const value = row[column];
          if (value !== null && value !== undefined && value !== '') current = value;
          return { ...row, [column]: value === null || value === undefined || value === '' ? current : value };
        }),
      };
    }
    case 'fill_up': {
      const column = String(args[0]);
      requireColumn(table, column);
      let current = null;
      const rows = [...table.rows].reverse().map((row) => {
        const value = row[column];
        if (value !== null && value !== undefined && value !== '') current = value;
        return { ...row, [column]: value === null || value === undefined || value === '' ? current : value };
      }).reverse();
      return { ...table, rows };
    }
    case 'group_sum': {
      const [groupColumn, valueColumn, outputColumn = `total_${valueColumn}`] = args.map(String);
      requireColumn(table, groupColumn);
      requireColumn(table, valueColumn);
      const groups = new Map();
      for (const row of table.rows) {
        const key = valueKey(row[groupColumn]);
        const existing = groups.get(key) ?? { [groupColumn]: row[groupColumn], [outputColumn]: 0, __source_rows: [] };
        const value = Number(row[valueColumn]);
        existing[outputColumn] += Number.isFinite(value) ? value : 0;
        existing.__source_rows.push(row.__source_row);
        groups.set(key, existing);
      }
      return { columns: [groupColumn, outputColumn], rows: [...groups.values()] };
    }
    case 'group_count': {
      const [groupColumn, outputColumn = 'row_count'] = args.map(String);
      requireColumn(table, groupColumn);
      const groups = new Map();
      for (const row of table.rows) {
        const key = valueKey(row[groupColumn]);
        const existing = groups.get(key) ?? { [groupColumn]: row[groupColumn], [outputColumn]: 0, __source_rows: [] };
        existing[outputColumn] += 1;
        existing.__source_rows.push(row.__source_row);
        groups.set(key, existing);
      }
      return { columns: [groupColumn, outputColumn], rows: [...groups.values()] };
    }
    case 'unpivot': {
      const [columnsArg, attributeColumn = 'attribute', valueColumn = 'value'] = args;
      const unpivotColumns = Array.isArray(columnsArg) ? columnsArg.map(String) : [String(columnsArg)];
      unpivotColumns.forEach((column) => requireColumn(table, column));
      const fixedColumns = table.columns.filter((column) => !unpivotColumns.includes(column));
      const rows = table.rows.flatMap((row) => unpivotColumns.map((column) => ({
        ...Object.fromEntries(fixedColumns.map((fixed) => [fixed, row[fixed]])),
        [attributeColumn]: column,
        [valueColumn]: row[column],
        __source_row: row.__source_row,
      })));
      return { columns: [...fixedColumns, String(attributeColumn), String(valueColumn)], rows };
    }
    case 'key': {
      const keyColumns = flattenColumns(args);
      if (!keyColumns.length) throw new Error('key() requires at least one column');
      keyColumns.forEach((column) => requireColumn(table, column));
      return { ...table, keyColumns };
    }
    case 'validate_not_null': {
      const column = String(args[0]);
      requireColumn(table, column);
      const failures = table.rows.filter((row) => row[column] === null || row[column] === undefined || row[column] === '');
      if (failures.length) diagnostics.push({ severity: 'warning', stepId: step.id, op: step.op, message: `${failures.length} rows have a null ${column}` });
      return { ...table, validation: { type: 'not_null', columns: [column], failures: failures.length } };
    }
    case 'validate_unique': {
      const columns = flattenColumns(args);
      columns.forEach((column) => requireColumn(table, column));
      const counts = new Map();
      for (const row of table.rows) {
        const key = JSON.stringify(columns.map((column) => row[column] ?? null));
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const failures = [...counts.values()].reduce((sum, count) => sum + (count > 1 ? count : 0), 0);
      if (failures) diagnostics.push({ severity: 'warning', stepId: step.id, op: step.op, message: `${failures} rows violate unique(${columns.join(', ')})` });
      return { ...table, validation: { type: 'unique', columns, failures } };
    }
    case 'remove_blank_rows': {
      const rows = table.rows.filter((row) => table.columns.some((column) => row[column] !== null && row[column] !== undefined && String(row[column]).trim() !== ''));
      return { ...table, rows };
    }
    case 'remove_repeated_headers': {
      const rows = table.rows.filter((row) => {
        let matches = 0;
        for (const column of table.columns) {
          if (String(row[column] ?? '').trim().toLowerCase() === column.trim().toLowerCase()) matches += 1;
        }
        return matches < Math.max(2, Math.ceil(table.columns.length * 0.5));
      });
      return { ...table, rows };
    }
    default:
      throw new Error(`Unsupported operation: ${step.op}`);
  }
}

export function applyCalculatedColumns(rows, definitions = [], context = {}) {
  const compiledDefinitions = definitions.map((definition) => ({ ...definition, compiled: cachedFormula(definition.formula) }));
  const errors = [];
  const output = rows.map((sourceRow, rowIndex) => {
    const row = { ...sourceRow };
    for (const definition of compiledDefinitions) {
      const result = tryEvaluateFormula(definition.compiled, row, context);
      row[definition.name] = result.error ? null : result.value;
      if (result.error) {
        row[`__error_${definition.name}`] = result.error;
        if (errors.length < 100) errors.push({ rowIndex, column: definition.name, message: result.error });
      }
    }
    return row;
  });
  return { rows: output, errors };
}

function cachedFormula(expression) {
  const key = String(expression);
  if (!formulaCache.has(key)) formulaCache.set(key, compileFormula(key));
  return formulaCache.get(key);
}

function flattenColumns(args) {
  return args.flatMap((value) => Array.isArray(value) ? value : [value]).filter((value) => value !== null && value !== undefined && String(value) !== '').map(String);
}

function requireColumn(table, column) {
  if (!table.columns.includes(column)) throw new Error(`Column not found: ${column}`);
}

function omit(row, removed) {
  const next = {};
  for (const [key, value] of Object.entries(row)) if (!removed.has(key)) next[key] = value;
  return next;
}

function performanceNow() {
  return globalThis.performance?.now ? performance.now() : Date.now();
}
