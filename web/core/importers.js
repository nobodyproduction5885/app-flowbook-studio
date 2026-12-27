import { parseDelimited, parseJsonTable } from './csv.js';
import { parseXlsx } from './xlsx.js';
import { collectColumns, sha256, stableStringify } from './utils.js';

export const MAX_BATCH_FILES = 500;
export const MAX_BATCH_BYTES = 512 * 1024 * 1024;
const SUPPORTED_FORMATS = new Set(['csv', 'tsv', 'text', 'json', 'jsonl', 'xlsx']);
const SUPPORTED_EXTENSIONS = new Set(['csv', 'tsv', 'txt', 'dat', 'json', 'jsonl', 'ndjson', 'xlsx']);

export class BatchSourceError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'BatchSourceError';
    this.details = details;
  }
}

export async function parseSourceFile(file, profile = {}) {
  const name = file.name ?? 'source';
  const extension = name.split('.').pop()?.toLowerCase() ?? '';
  const format = detectSourceFormat(extension, file.type);
  if (format === 'xlsx') {
    const result = await parseXlsx(await file.arrayBuffer(), profile);
    return { ...result, format, fileName: name, profile: { ...profile, sheet: result.selectedSheet } };
  }
  const text = await file.text();
  if (format === 'json' || format === 'jsonl') {
    const result = parseJsonTable(text);
    return { ...result, format, fileName: name, profile };
  }
  if (format === 'csv' || format === 'tsv' || format === 'text') {
    const delimiter = profile.delimiter ?? (format === 'tsv' ? '\t' : undefined);
    const result = parseDelimited(text, { ...profile, delimiter });
    return { ...result, format, fileName: name, profile: { ...profile, delimiter: result.delimiter } };
  }
  throw new Error(`Unsupported source file: ${name}. Supported: CSV, TSV, TXT, JSON, JSONL, XLSX.`);
}

export async function parseSourceFiles(files, profile = {}) {
  const selected = [...(files ?? [])];
  if (!selected.length) throw new BatchSourceError('Select at least one source file.');
  if (selected.length > MAX_BATCH_FILES) throw new BatchSourceError(`A batch may contain at most ${MAX_BATCH_FILES} files.`);
  const totalBytes = selected.reduce((sum, file) => sum + Number(file.size ?? 0), 0);
  if (totalBytes > MAX_BATCH_BYTES) throw new BatchSourceError('The selected batch exceeds the 512 MB browser ingestion limit.');

  const supported = selected.filter(isSupportedSourceFile);
  const unsupportedFiles = selected
    .filter((file) => !isSupportedSourceFile(file))
    .map((file) => fileDiagnostic(file, 'unsupported', 'Unsupported file type.'));
  if (!supported.length) {
    throw new BatchSourceError('The selected batch contains no supported tabular source files.', {
      selectedFileCount: selected.length,
      unsupportedFiles,
      failedFiles: [],
      schemaRejectedFiles: [],
    });
  }

  const schemaPolicy = ['strict', 'intersection', 'union'].includes(profile.schemaPolicy) ? profile.schemaPolicy : 'union';
  const includeSourceColumns = profile.includeSourceColumns !== false;
  const parsedParts = [];
  const failedFiles = [];
  for (const file of supported) {
    const relativePath = file.webkitRelativePath || file.name || 'unknown';
    try {
      const parsed = await parseSourceFile(file, profile);
      parsedParts.push({ file, parsed, relativePath });
    } catch (error) {
      failedFiles.push(fileDiagnostic(file, 'parse_failed', error instanceof Error ? error.message : String(error)));
    }
  }

  if (!parsedParts.length) {
    throw new BatchSourceError('No supported source files could be parsed.', {
      selectedFileCount: selected.length,
      supportedFileCount: supported.length,
      unsupportedFiles,
      failedFiles,
      schemaRejectedFiles: [],
    });
  }

  const firstColumns = [...parsedParts[0].parsed.columns];
  const schemaComparisons = parsedParts.map(({ parsed, relativePath }) => compareSchema(firstColumns, parsed.columns, relativePath));
  const schemaRejectedFiles = [];
  if (schemaPolicy === 'strict') {
    for (const comparison of schemaComparisons.slice(1)) {
      if (!comparison.exact) {
        schemaRejectedFiles.push({
          fileName: comparison.fileName.split(/[\\/]/).pop() || comparison.fileName,
          relativePath: comparison.fileName,
          status: 'schema_rejected',
          error: describeSchemaMismatch(comparison),
          missingColumns: comparison.missing,
          extraColumns: comparison.extra,
          reordered: comparison.reordered,
        });
      }
    }
    if (schemaRejectedFiles.length) {
      throw new BatchSourceError(
        `Strict batch schema validation rejected ${schemaRejectedFiles.length} file${schemaRejectedFiles.length === 1 ? '' : 's'}.`,
        {
          selectedFileCount: selected.length,
          supportedFileCount: supported.length,
          parsedFileCount: parsedParts.length,
          unsupportedFiles,
          failedFiles,
          schemaRejectedFiles,
          canonicalColumns: firstColumns,
        },
      );
    }
  }

  const dataColumns = schemaPolicy === 'intersection'
    ? firstColumns.filter((column) => parsedParts.every(({ parsed }) => parsed.columns.includes(column)))
    : schemaPolicy === 'strict'
      ? firstColumns
      : unionColumns(parsedParts.map(({ parsed }) => parsed.columns));
  if (!dataColumns.length) {
    throw new BatchSourceError('The batch contains no columns shared by the selected schema policy.', {
      selectedFileCount: selected.length,
      supportedFileCount: supported.length,
      parsedFileCount: parsedParts.length,
      unsupportedFiles,
      failedFiles,
      schemaRejectedFiles,
    });
  }

  const provenance = includeSourceColumns ? allocateProvenanceColumns(dataColumns) : null;
  const columns = provenance ? [...dataColumns, provenance.file, provenance.path, provenance.row] : [...dataColumns];
  const rows = [];
  const parts = [];
  for (const [{ file, parsed, relativePath }, comparison] of parsedParts.map((part, index) => [part, schemaComparisons[index]])) {
    const rowOffset = Math.max(0, Number(parsed.profile?.skipRows ?? profile.skipRows ?? 0)) + (parsed.profile?.hasHeader === false ? 1 : 2);
    for (let index = 0; index < parsed.rows.length; index += 1) {
      const sourceRow = parsed.rows[index];
      const row = Object.fromEntries(dataColumns.map((column) => [column, Object.prototype.hasOwnProperty.call(sourceRow, column) ? sourceRow[column] : null]));
      if (provenance) {
        row[provenance.file] = file.name ?? parsed.fileName;
        row[provenance.path] = relativePath;
        row[provenance.row] = index + rowOffset;
      }
      rows.push(row);
    }
    parts.push({
      fileName: file.name ?? parsed.fileName,
      relativePath,
      format: parsed.format,
      rowCount: parsed.rows.length,
      columns: [...parsed.columns],
      selectedSheet: parsed.selectedSheet ?? null,
      fingerprint: await sha256(stableStringify({ columns: parsed.columns, rows: parsed.rows })),
      missingColumns: comparison.missing,
      extraColumns: comparison.extra,
      reordered: comparison.reordered,
    });
  }

  return {
    format: 'batch',
    fileName: commonBatchLabel(parsedParts.map(({ relativePath }) => relativePath), parsedParts.length),
    rows,
    columns,
    profile: {
      ...profile,
      schemaPolicy,
      includeSourceColumns,
      delimiter: parsedParts.length === 1 ? parsedParts[0].parsed.profile?.delimiter ?? profile.delimiter ?? null : profile.delimiter ?? null,
      sheet: parsedParts.length === 1 ? parsedParts[0].parsed.selectedSheet ?? profile.sheet ?? null : profile.sheet ?? null,
    },
    parts,
    batch: {
      selectedFileCount: selected.length,
      supportedFileCount: supported.length,
      parsedFileCount: parsedParts.length,
      fileCount: parsedParts.length,
      skippedFiles: unsupportedFiles.map((item) => item.relativePath),
      unsupportedFiles,
      failedFiles,
      schemaRejectedFiles,
      totalBytes,
      schemaPolicy,
      hasSchemaDrift: schemaComparisons.some((comparison) => !comparison.exact),
      canonicalColumns: [...dataColumns],
      provenanceColumns: provenance,
      comparisons: schemaComparisons,
    },
  };
}

export function parsePastedTable(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return { columns: [], rows: [], format: 'clipboard', fileName: 'Pasted table' };
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const result = parseJsonTable(trimmed);
      return { ...result, format: 'json', fileName: 'Pasted JSON' };
    } catch {
      // Fall through to delimited parsing.
    }
  }
  const result = parseDelimited(trimmed, {});
  return { ...result, format: result.delimiter === '\t' ? 'tsv' : 'csv', fileName: 'Pasted table' };
}

export function sourceFromRows(rows, name = 'Manual source') {
  return { rows, columns: collectColumns(rows), format: 'manual', fileName: name };
}

export function isSupportedSourceFile(file) {
  const name = file?.name ?? '';
  if (!name || /^\./.test(name) || /(?:^|[\\/])(?:\.DS_Store|Thumbs\.db)$/i.test(file.webkitRelativePath || name)) return false;
  const extension = name.split('.').pop()?.toLowerCase() ?? '';
  return SUPPORTED_EXTENSIONS.has(extension) && SUPPORTED_FORMATS.has(detectSourceFormat(extension, file.type));
}

export function detectSourceFormat(extension, mime) {
  if (extension === 'xlsx') return 'xlsx';
  if (extension === 'jsonl' || extension === 'ndjson') return 'jsonl';
  if (extension === 'json' || mime?.includes('json')) return 'json';
  if (extension === 'tsv') return 'tsv';
  if (extension === 'csv' || mime?.includes('csv')) return 'csv';
  if (['txt', 'dat'].includes(extension) || mime?.startsWith('text/')) return 'text';
  return extension || 'unknown';
}

function compareSchema(canonical, candidate, fileName) {
  const canonicalSet = new Set(canonical);
  const candidateSet = new Set(candidate);
  const missing = canonical.filter((column) => !candidateSet.has(column));
  const extra = candidate.filter((column) => !canonicalSet.has(column));
  const reordered = missing.length === 0 && extra.length === 0 && canonical.some((column, index) => candidate[index] !== column);
  return { fileName, missing, extra, reordered, exact: missing.length === 0 && extra.length === 0 && !reordered };
}

function describeSchemaMismatch(comparison) {
  return [
    comparison.missing.length ? `missing ${comparison.missing.join(', ')}` : null,
    comparison.extra.length ? `extra ${comparison.extra.join(', ')}` : null,
    comparison.reordered ? 'column order differs' : null,
  ].filter(Boolean).join('; ') || 'columns differ';
}

function fileDiagnostic(file, status, error) {
  const relativePath = file?.webkitRelativePath || file?.name || 'unknown';
  return {
    fileName: file?.name || relativePath.split(/[\\/]/).pop() || 'unknown',
    relativePath,
    status,
    size: Number(file?.size ?? 0),
    error,
  };
}

function unionColumns(columnSets) {
  const columns = [];
  const seen = new Set();
  for (const names of columnSets) {
    for (const name of names) {
      if (!seen.has(name)) {
        seen.add(name);
        columns.push(name);
      }
    }
  }
  return columns;
}

function allocateProvenanceColumns(columns) {
  const seen = new Set(columns);
  return {
    file: allocateColumn('__flowbook_source_file', seen),
    path: allocateColumn('__flowbook_source_path', seen),
    row: allocateColumn('__flowbook_source_row', seen),
  };
}

function allocateColumn(base, seen) {
  let candidate = base;
  let index = 2;
  while (seen.has(candidate)) candidate = `${base}_${index++}`;
  seen.add(candidate);
  return candidate;
}

function commonBatchLabel(paths, count) {
  const roots = paths.map((path) => String(path).split(/[\\/]/)[0]).filter(Boolean);
  const root = roots.length && roots.every((value) => value === roots[0]) ? roots[0] : null;
  return root ? `${root} (${count} files)` : `${count} source files`;
}
