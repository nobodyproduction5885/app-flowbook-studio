export function createId(prefix = 'id') {
  if (globalThis.crypto?.randomUUID) return `${prefix}_${globalThis.crypto.randomUUID()}`;
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function clone(value) {
  return globalThis.structuredClone ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

export function normalizeColumnName(name, index = 0) {
  const cleaned = String(name ?? '')
    .replace(/^\uFEFF/, '')
    .trim()
    .replace(/\s+/g, ' ');
  return cleaned || `Column ${index + 1}`;
}

export function uniqueColumnNames(names) {
  const seen = new Map();
  return names.map((raw, index) => {
    const base = normalizeColumnName(raw, index);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}_${count + 1}`;
  });
}

export function inferType(values) {
  const meaningful = values.filter((value) => value !== null && value !== undefined && String(value).trim() !== '');
  if (meaningful.length === 0) return 'text';
  if (meaningful.every((value) => typeof value === 'boolean' || /^(true|false)$/i.test(String(value).trim()))) return 'boolean';
  if (meaningful.every((value) => typeof value === 'number' || isNumericLike(value))) return 'number';
  if (meaningful.every((value) => isDateLike(value))) return 'date';
  return 'text';
}

export function inferSchema(rows, columns = null) {
  const names = columns ?? collectColumns(rows);
  return names.map((name) => ({
    name,
    type: inferType(rows.slice(0, 1000).map((row) => row?.[name])),
    nullable: rows.some((row) => row?.[name] === null || row?.[name] === undefined || row?.[name] === ''),
  }));
}

export function collectColumns(rows) {
  const columns = [];
  const seen = new Set();
  for (const row of rows) {
    for (const key of Object.keys(row ?? {})) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }
  return columns;
}

export function isNumericLike(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  const normalized = value.trim().replace(/^\((.*)\)$/, '-$1').replace(/[$,%\s,]/g, '');
  return normalized !== '' && Number.isFinite(Number(normalized));
}

export function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  const negative = /^\(.*\)$/.test(text);
  const normalized = text.replace(/[()$,%\s,]/g, '');
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  const result = negative ? -parsed : parsed;
  return text.includes('%') ? result / 100 : result;
}

export function isDateLike(value) {
  if (value instanceof Date && !Number.isNaN(value.valueOf())) return true;
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!text || /^\d+(?:\.\d+)?$/.test(text)) return false;
  const month = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
  const looksLikeDate =
    /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s].*)?$/.test(text)
    || /^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}(?:\s.*)?$/.test(text)
    || new RegExp(`^${month}\\s+\\d{1,2}(?:,)?\\s+\\d{2,4}(?:\\s.*)?$`, 'i').test(text)
    || new RegExp(`^\\d{1,2}\\s+${month}\\s+\\d{2,4}(?:\\s.*)?$`, 'i').test(text);
  return looksLikeDate && !Number.isNaN(Date.parse(text));
}

export function toDateIso(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date && !Number.isNaN(value.valueOf())) return value.toISOString().slice(0, 10);
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? null : parsed.toISOString().slice(0, 10);
}

export function castValue(value, type) {
  if (value === null || value === undefined || value === '') return null;
  const normalizedType = String(type).toLowerCase();
  switch (normalizedType) {
    case 'number':
    case 'decimal':
    case 'integer': {
      const number = toNumber(value);
      if (number === null) throw new Error(`Cannot convert ${JSON.stringify(value)} to ${type}`);
      return normalizedType === 'integer' ? Math.trunc(number) : number;
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      const text = String(value).trim().toLowerCase();
      if (['true', 'yes', 'y', '1'].includes(text)) return true;
      if (['false', 'no', 'n', '0'].includes(text)) return false;
      throw new Error(`Cannot convert ${JSON.stringify(value)} to boolean`);
    }
    case 'date': {
      const date = toDateIso(value);
      if (!date) throw new Error(`Cannot convert ${JSON.stringify(value)} to date`);
      return date;
    }
    case 'text':
    case 'string':
      return String(value);
    default:
      throw new Error(`Unknown type: ${type}`);
  }
}

function normalizeStableValue(value, ancestors = new WeakSet()) {
  if (!value || typeof value !== 'object') return value;
  if (ancestors.has(value)) throw new TypeError('Cannot stable-stringify circular data');
  ancestors.add(value);
  let normalized;
  if (Array.isArray(value)) {
    normalized = value.map((item) => normalizeStableValue(item, ancestors));
  } else {
    normalized = Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, normalizeStableValue(value[key], ancestors)]),
    );
  }
  ancestors.delete(value);
  return normalized;
}

export function stableStringify(value) {
  return JSON.stringify(normalizeStableValue(value));
}

export function stableStringifyPretty(value, space = 2) {
  return JSON.stringify(normalizeStableValue(value), null, space);
}

export async function sha256(value) {
  const data = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  let hash = 2166136261;
  for (const byte of data) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function formatNumber(value, maximumFractionDigits = 2) {
  if (value === null || value === undefined || value === '') return '';
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value);
  return new Intl.NumberFormat(undefined, { maximumFractionDigits }).format(number);
}

export function formatCurrency(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value ?? '');
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(number);
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function debounce(fn, wait = 250) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

export function safeFilename(name, fallback = 'flowbook') {
  const cleaned = String(name ?? '')
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '-')
    .replace(/\s+/g, ' ')
    .slice(0, 120);
  return cleaned || fallback;
}

const valueCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function compareValues(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return valueCollator.compare(String(a), String(b));
}

export function valueKey(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return stableStringify(value);
  return String(value).trim();
}

export function rowsToMatrix(rows, columns = collectColumns(rows)) {
  return [columns, ...rows.map((row) => columns.map((column) => row?.[column] ?? null))];
}

export function matrixToRows(matrix) {
  if (!matrix.length) return { columns: [], rows: [] };
  const columns = uniqueColumnNames(matrix[0]);
  const rows = matrix.slice(1).map((cells) => Object.fromEntries(columns.map((column, index) => [column, cells[index] ?? null])));
  return { columns, rows };
}

export function parseJsonValue(text) {
  const trimmed = String(text).trim();
  if (trimmed === '') return '';
  try {
    return JSON.parse(trimmed);
  } catch {
    return text;
  }
}
