import { MAX_EXECUTION_SEARCH_LENGTH } from './execution-engine.js';
import { escapeHtml, formatNumber } from './utils.js';
import {
  NATIVE_TABLE_PREFERENCES,
  nativeTableCapabilityReason,
  pageSummary,
  renderNativeTableGrid,
} from './native-table-view.js';

export const NATIVE_TABLE_INTEGRATION_VERSION = 'native-table-b2-v1';

export function injectNativeSettingsPanel(settingsGrid, preference, onStatusRequested) {
  if (settingsGrid.querySelector('#native-execution-settings-panel')) return null;
  const aside = settingsGrid.querySelector('aside');
  if (!aside) return null;
  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.id = 'native-execution-settings-panel';
  panel.innerHTML = `
    <div class="panel-header"><div><h3>Table execution</h3><span>Machine-local experimental runtime</span></div></div>
    <div class="panel-body form-stack">
      <div class="form-group">
        <label for="native-execution-preference">Execution mode</label>
        <select class="select" id="native-execution-preference" data-native-setting="execution-preference">
          <option value="browser" ${preference === NATIVE_TABLE_PREFERENCES.BROWSER ? 'selected' : ''}>Browser — authoritative</option>
          <option value="native" ${preference === NATIVE_TABLE_PREFERENCES.NATIVE ? 'selected' : ''}>Native DuckDB — experimental</option>
        </select>
        <span class="field-help">This preference stays on this machine and is excluded from portable Flowbook projects. Browser execution remains authoritative.</span>
      </div>
      <div id="native-execution-settings-status" class="inline-message info"><span>Checking native capabilities…</span></div>
    </div>`;
  aside.prepend(panel);
  onStatusRequested?.();
  return panel;
}

export function renderNativeSettingsStatus(capabilities, error = null) {
  const status = document.querySelector('#native-execution-settings-status');
  if (!status) return;
  if (error) {
    status.className = 'inline-message warning';
    status.innerHTML = `<span>${escapeHtml(error)}</span>`;
    return;
  }
  const reason = nativeTableCapabilityReason(capabilities);
  const ready = !reason;
  const native = capabilities?.native;
  status.className = `inline-message ${ready ? 'success' : 'info'}`;
  status.innerHTML = `<span>${ready
    ? `Native DuckDB registry available. Automatic promotion remains disabled because authoritative=${native.authoritative}.`
    : `Native Table execution is unavailable: ${escapeHtml(reason)} Browser execution remains active.`}</span>`;
}

export function setTableModeIndicator(workspace, label, tone = 'blue') {
  const host = workspace?.querySelector?.('.table-command-left');
  if (!host) return;
  let indicator = host.querySelector('[data-native-table-mode-indicator]');
  if (!indicator) {
    indicator = document.createElement('span');
    indicator.dataset.nativeTableModeIndicator = NATIVE_TABLE_INTEGRATION_VERSION;
    host.append(indicator);
  }
  const className = `badge ${tone}`;
  if (indicator.className !== className) indicator.className = className;
  if (indicator.textContent !== label) indicator.textContent = label;
}

export function showNativeLegacyNotice(workspace, message) {
  setTableModeIndicator(workspace, 'Browser authoritative · native unavailable', 'warning');
  workspace.querySelector('[data-native-table-notice]')?.remove();
  const notice = document.createElement('div');
  notice.className = 'inline-message warning native-table-notice';
  notice.dataset.nativeTableNotice = NATIVE_TABLE_INTEGRATION_VERSION;
  notice.innerHTML = `<span>Native DuckDB remains unavailable for this table. The authoritative browser table is unchanged. ${escapeHtml(message)}</span>`;
  workspace.querySelector('.table-commandbar')?.after(notice);
}

export function resolveNativeTableWorkspace(workspace) {
  const commandbar = workspace?.querySelector?.('.table-commandbar') ?? null;
  const legacyPanel = workspace
    ? [...workspace.children].find((element) => (
        element.classList?.contains('panel') && element.classList.contains('flush')
      )) ?? null
    : null;
  if (!commandbar || !legacyPanel) return null;
  return {
    commandbar,
    legacyPanel,
    legacySearch: commandbar.querySelector('.search-box'),
  };
}

export function attachNativeTablePanel(workspaceParts, contextKey) {
  const panel = document.createElement('section');
  panel.className = 'panel flush native-table-panel';
  panel.dataset.nativeTablePanel = NATIVE_TABLE_INTEGRATION_VERSION;
  panel.dataset.contextKey = contextKey;
  workspaceParts.commandbar.after(panel);
  workspaceParts.legacyPanel.hidden = true;
  if (workspaceParts.legacySearch) workspaceParts.legacySearch.hidden = true;
  return panel;
}

export function restoreLegacyTable(workspace, panel, legacyPanel, legacySearch) {
  if (panel?.isConnected) panel.remove();
  if (legacyPanel?.isConnected) legacyPanel.hidden = false;
  if (legacySearch?.isConnected) legacySearch.hidden = false;
  workspace?.querySelector?.('[data-native-table-notice]')?.remove();
}

export function renderNativeTablePanel(panel, model) {
  if (!panel?.isConnected || !model?.context) return;
  const activeSearch = document.activeElement?.id === 'native-table-search';
  const searchSelection = activeSearch
    ? [document.activeElement.selectionStart, document.activeElement.selectionEnd]
    : null;
  const { context, page, result, error, busy } = model;
  const summary = pageSummary({
    offset: result?.offset ?? page.offset,
    limit: result?.limit ?? page.limit,
    totalRows: result?.totalRows ?? context.rows.length,
    rowCount: result?.rows?.length ?? 0,
  });
  const mode = result?.mode ?? 'native';
  const modeLabel = result
    ? mode === 'native' ? 'Native DuckDB · experimental' : 'Browser fallback'
    : 'Native DuckDB · preparing';
  const modeClass = result?.mode === 'browser' ? 'warning' : 'success';
  const fallback = result?.fallbackReason ?? error?.message ?? null;
  const cleanup = result?.cleanupError?.message ?? null;
  const sortColumn = page.sort?.column ?? '';
  const direction = page.sort?.direction ?? 'asc';
  const rows = result?.rows ?? [];

  setTableModeIndicator(model.workspace, modeLabel, modeClass);
  panel.innerHTML = `
    <div class="native-table-toolbar">
      <div class="native-table-controls">
        <div class="search-box native-table-search-box"><span aria-hidden="true">⌕</span><input id="native-table-search" maxlength="${MAX_EXECUTION_SEARCH_LENGTH}" value="${escapeHtml(page.search)}" placeholder="Search ${formatNumber(context.rows.length, 0)} rows" aria-label="Experimental native table search" /></div>
        <label class="native-table-control"><span>Sort</span><select class="select" id="native-table-sort-column" aria-label="Native table sort column"><option value="">Published order</option>${context.columns.map((column) => `<option value="${escapeHtml(column)}" ${column === sortColumn ? 'selected' : ''}>${escapeHtml(column)}</option>`).join('')}</select></label>
        <label class="native-table-control"><span>Direction</span><select class="select" id="native-table-sort-direction" aria-label="Native table sort direction" ${sortColumn ? '' : 'disabled'}><option value="asc" ${direction === 'asc' ? 'selected' : ''}>Ascending</option><option value="desc" ${direction === 'desc' ? 'selected' : ''}>Descending</option></select></label>
        <label class="native-table-control"><span>Rows</span><select class="select" id="native-table-page-size" aria-label="Native table page size">${[25, 50, 100, 250, 500, 1000].map((size) => `<option value="${size}" ${page.limit === size ? 'selected' : ''}>${size}</option>`).join('')}</select></label>
      </div>
      <div class="native-table-status"><span class="badge ${modeClass}">${escapeHtml(modeLabel)}</span><span class="badge blue">Snapshot ${escapeHtml(context.fingerprint.slice(0, 10))}</span>${result ? `<span class="native-table-duration">${formatNumber(result.durationMs ?? 0, 1)} ms</span>` : ''}</div>
    </div>
    ${fallback ? `<div class="inline-message ${error ? 'error' : 'warning'} native-table-fallback"><span>${escapeHtml(fallback)}</span></div>` : ''}
    ${cleanup ? `<div class="inline-message warning native-table-fallback"><span>Derived-cache cleanup also failed: ${escapeHtml(cleanup)}</span></div>` : ''}
    <div class="data-grid-wrap ${busy ? 'native-table-loading' : ''}">${error
      ? `<div class="empty-state" style="min-height:220px"><div><h3>Experimental execution failed</h3><p>${escapeHtml(error.message)}</p><button class="button" data-native-action="retry">Retry</button></div></div>`
      : renderNativeTableGrid(rows, context.columns, context.query, {
          startIndex: result?.offset ?? page.offset,
          editableOverlays: context.keyValid,
        })}</div>
    <div class="grid-footer"><span>Showing ${summary.first}–${summary.last} of ${formatNumber(result?.totalRows ?? context.rows.length, 0)} rows · ${context.columns.length} columns</span><div class="pagination"><button class="button small icon-only" data-native-action="previous-page" aria-label="Previous native page" ${busy || summary.pageNumber <= 1 ? 'disabled' : ''}>←</button><span class="page-number">${summary.pageNumber} / ${summary.pageCount}</span><button class="button small icon-only" data-native-action="next-page" aria-label="Next native page" ${busy || summary.pageNumber >= summary.pageCount ? 'disabled' : ''}>→</button></div></div>`;

  if (activeSearch) {
    const input = panel.querySelector('#native-table-search');
    input?.focus();
    if (input && searchSelection) input.setSelectionRange(searchSelection[0], searchSelection[1]);
  }
}

export function ensureNativeTableStyles() {
  if (document.querySelector('#native-table-integration-styles')) return;
  const style = document.createElement('style');
  style.id = 'native-table-integration-styles';
  style.textContent = `
    .native-table-panel{margin-top:0}.native-table-toolbar{display:flex;justify-content:space-between;gap:12px;align-items:flex-end;padding:12px 14px;border-bottom:1px solid var(--border);background:var(--panel-soft,#f7faf9)}
    .native-table-controls{display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap}.native-table-control{display:grid;gap:4px;font-size:10px;color:var(--muted)}.native-table-control .select{min-width:120px;height:32px}
    .native-table-search-box{min-width:220px}.native-table-status{display:flex;gap:7px;align-items:center;flex-wrap:wrap;justify-content:flex-end}.native-table-duration{font-size:10px;color:var(--muted)}
    .native-table-fallback{margin:10px 12px 0}.native-table-notice{margin:10px 0}.native-table-loading{opacity:.62;pointer-events:none}.native-execution-grid{min-width:100%}
    @media (max-width:900px){.native-table-toolbar{align-items:stretch;flex-direction:column}.native-table-status{justify-content:flex-start}.native-table-search-box{min-width:100%}}
  `;
  document.head.append(style);
}
