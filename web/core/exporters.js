import { serializeDelimited } from './csv.js';
import { createXlsxBlob } from './xlsx.js';
import { downloadBlob, safeFilename } from './utils.js';
import { serializeProject } from './workbook.js';

export function exportCsv(rows, columns, filename, options = {}) {
  const content = serializeDelimited(rows, columns, { delimiter: ',', safeMode: options.safeMode !== false });
  downloadBlob(new Blob([content], { type: 'text/csv;charset=utf-8' }), ensureExtension(filename, '.csv'));
}

export function exportTsv(rows, columns, filename, options = {}) {
  const content = serializeDelimited(rows, columns, { delimiter: '\t', safeMode: options.safeMode !== false });
  downloadBlob(new Blob([content], { type: 'text/tab-separated-values;charset=utf-8' }), ensureExtension(filename, '.tsv'));
}

export function exportJson(rows, filename) {
  downloadBlob(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }), ensureExtension(filename, '.json'));
}

export function exportXlsx(rows, columns, filename, options = {}) {
  const blob = createXlsxBlob(rows, columns, options);
  downloadBlob(blob, ensureExtension(filename, '.xlsx'));
}

export function exportProject(project, filename = null) {
  const safe = safeFilename(filename ?? project.name, 'flowbook');
  downloadBlob(new Blob([serializeProject(project)], { type: 'application/json' }), ensureExtension(safe, '.flowbook.json'));
}

export function exportRefreshLog(project, filename = null) {
  const safe = safeFilename(filename ?? `${project.name}-refresh-log`, 'refresh-log');
  downloadBlob(new Blob([JSON.stringify(project.refreshRuns, null, 2)], { type: 'application/json' }), ensureExtension(safe, '.json'));
}

function ensureExtension(filename, extension) {
  const safe = safeFilename(filename, 'export');
  return safe.toLowerCase().endsWith(extension) ? safe : `${safe}${extension}`;
}
