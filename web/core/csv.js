import { matrixToRows, rowsToMatrix } from './utils.js';

export function detectDelimiter(text) {
  const sampleLines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).slice(0, 12);
  const candidates = [',', '\t', ';', '|'];
  let best = ',';
  let bestScore = -Infinity;
  for (const delimiter of candidates) {
    const counts = sampleLines.map((line) => countDelimiterOutsideQuotes(line, delimiter));
    const positive = counts.filter((count) => count > 0);
    if (!positive.length) continue;
    const avg = positive.reduce((sum, count) => sum + count, 0) / positive.length;
    const variance = positive.reduce((sum, count) => sum + Math.abs(count - avg), 0) / positive.length;
    const score = avg - variance * 1.5 + positive.length / sampleLines.length;
    if (score > bestScore) {
      bestScore = score;
      best = delimiter;
    }
  }
  return best;
}

function countDelimiterOutsideQuotes(line, delimiter) {
  let count = 0;
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') i += 1;
      else quoted = !quoted;
    } else if (!quoted && char === delimiter) {
      count += 1;
    }
  }
  return count;
}

export function parseDelimited(text, options = {}) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  const delimiter = options.delimiter ?? detectDelimiter(source);
  const skipRows = Math.max(0, Number(options.skipRows ?? 0));
  const hasHeader = options.hasHeader !== false;
  const trim = options.trim !== false;
  const nullValues = new Set((options.nullValues ?? ['', 'null', 'NULL', 'N/A']).map(String));
  const matrix = [];
  let row = [];
  let value = '';
  let quoted = false;

  for (let i = 0; i <= source.length; i += 1) {
    const char = source[i] ?? '\n';
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          value += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        value += char;
      }
      continue;
    }

    if (char === '"' && value.length === 0) {
      quoted = true;
    } else if (char === delimiter) {
      row.push(normalizeValue(value, trim, nullValues));
      value = '';
    } else if (char === '\r') {
      if (source[i + 1] === '\n') i += 1;
      row.push(normalizeValue(value, trim, nullValues));
      matrix.push(row);
      row = [];
      value = '';
    } else if (char === '\n') {
      row.push(normalizeValue(value, trim, nullValues));
      matrix.push(row);
      row = [];
      value = '';
    } else {
      value += char;
    }
  }

  while (matrix.length && matrix[matrix.length - 1].every((cell) => cell === null || cell === '')) matrix.pop();
  const sliced = matrix.slice(skipRows);
  if (!hasHeader) {
    const width = Math.max(0, ...sliced.map((cells) => cells.length));
    sliced.unshift(Array.from({ length: width }, (_, index) => `Column ${index + 1}`));
  }
  const parsed = matrixToRows(sliced);
  return { ...parsed, delimiter, rawRowCount: sliced.length };
}

function normalizeValue(value, trim, nullValues) {
  const normalized = trim ? value.trim() : value;
  return nullValues.has(normalized) ? null : normalized;
}

export function serializeDelimited(rows, columns = null, options = {}) {
  const delimiter = options.delimiter ?? ',';
  const safeMode = options.safeMode !== false;
  const matrix = rowsToMatrix(rows, columns ?? undefined);
  return matrix
    .map((row, rowIndex) => row.map((value) => encodeCell(value, delimiter, safeMode && rowIndex > 0)).join(delimiter))
    .join('\r\n');
}

function encodeCell(value, delimiter, safeMode) {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date ? value.toISOString() : String(value);
  if (safeMode && /^[=+\-@]/.test(text)) text = `'${text}`;
  if (text.includes('"')) text = text.replaceAll('"', '""');
  if (text.includes(delimiter) || /[\r\n"]/.test(text) || /^\s|\s$/.test(text)) return `"${text}"`;
  return text;
}

export function parseJsonTable(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { columns: [], rows: [] };
  let value;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    const rows = raw.split(/\r?\n/).filter(Boolean).map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`Invalid JSON on line ${index + 1}`);
      }
    });
    value = rows;
  }
  if (value && !Array.isArray(value) && Array.isArray(value.data)) value = value.data;
  if (!Array.isArray(value)) throw new Error('JSON input must be an array of records or an object with a data array.');
  const rows = value.map((entry) => (entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : { value: entry }));
  const columns = [];
  const seen = new Set();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }
  return { columns, rows };
}
