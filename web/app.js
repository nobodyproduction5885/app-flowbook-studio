import { icon } from './ui/icons.js';
import {
  addSourceToProject,
  createEmptyProject,
  createSampleProject,
  createQuery,
  getCurrentSnapshot,
  getMaterializedTable,
  parseProject,
  recalculateQuery,
  refreshQuery,
  replaceSourceVersion,
  serializeProject,
  summarizeProject,
} from './core/workbook.js';
import { loadRecentProject, saveProjectLocal } from './core/storage.js';
import { parseSourceFile, parsePastedTable } from './core/importers.js';
import { parseFlow, formatFlow, describeStep, operationCatalog, operationTemplate } from './core/flow.js';
import { applyPipeline } from './core/transforms.js';
import { setOverlayValue, overlayAudit } from './core/reconcile.js';
import { exportCsv, exportJson, exportProject, exportRefreshLog, exportTsv, exportXlsx } from './core/exporters.js';
import {
  clone,
  collectColumns,
  escapeHtml,
  formatCurrency,
  formatNumber,
  inferSchema,
  parseJsonValue,
  safeFilename,
} from './core/utils.js';

const app = document.querySelector('#app');
const modalRoot = document.querySelector('#modal-root');
const toastRoot = document.querySelector('#toast-root');
const sourceFileInput = document.querySelector('#source-file-input');
const projectFileInput = document.querySelector('#project-file-input');

const state = {
  project: null,
  busy: false,
  sidebarOpen: false,
  modal: null,
  modalPayload: null,
  draftFlow: null,
  draftFlowQueryId: null,
  pendingImport: null,
  selectedRefreshRunId: null,
  sourceFileMode: 'add',
  sourceFileTargetId: null,
};

const navigation = [
  { id: 'home', label: 'Overview', icon: 'home' },
  { id: 'sources', label: 'Get Data', icon: 'database', count: () => state.project.sources.length },
  { id: 'query', label: 'Query', icon: 'query', count: () => state.project.queries.length },
  { id: 'table', label: 'Table', icon: 'table' },
  { id: 'report', label: 'Report', icon: 'chart' },
  { id: 'refresh', label: 'Refresh Center', icon: 'refresh' },
  { id: 'exports', label: 'Exports', icon: 'export' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

init();

async function init() {
  bindGlobalEvents();
  try {
    const recent = await loadRecentProject();
    state.project = recent ? parseProject(JSON.stringify(recent)) : await createSampleProject();
  } catch (error) {
    console.error(error);
    state.project = await createSampleProject();
    toast('Local project recovery failed', errorMessage(error), 'warning');
  }
  const requestedView = new URLSearchParams(window.location.search).get('view');
  if (requestedView && navigation.some((item) => item.id === requestedView)) {
    state.project.active.view = requestedView;
  }
  await persist(false);
  render();
}

function bindGlobalEvents() {
  app.addEventListener('click', handleClick);
  app.addEventListener('change', handleChange);
  app.addEventListener('input', handleInput);
  app.addEventListener('dragover', (event) => {
    const zone = event.target.closest('[data-drop-zone]');
    if (!zone) return;
    event.preventDefault();
    zone.classList.add('dragover');
  });
  app.addEventListener('dragleave', (event) => event.target.closest('[data-drop-zone]')?.classList.remove('dragover'));
  app.addEventListener('drop', async (event) => {
    const zone = event.target.closest('[data-drop-zone]');
    if (!zone) return;
    event.preventDefault();
    zone.classList.remove('dragover');
    const file = event.dataTransfer?.files?.[0];
    if (file) await beginSourceImport(file, 'add', null);
  });
  modalRoot.addEventListener('click', handleModalClick);
  modalRoot.addEventListener('change', handleModalChange);
  sourceFileInput.addEventListener('change', async () => {
    const file = sourceFileInput.files?.[0];
    sourceFileInput.value = '';
    if (file) await beginSourceImport(file, state.sourceFileMode, state.sourceFileTargetId);
  });
  projectFileInput.addEventListener('change', async () => {
    const file = projectFileInput.files?.[0];
    projectFileInput.value = '';
    if (file) await openProjectFile(file);
  });
  document.addEventListener('keydown', handleKeyboard);
}

function render() {
  if (!state.project) return;
  const summary = summarizeProject(state.project);
  const activeView = state.project.active.view ?? 'home';
  const activeQuery = getActiveQuery();
  const activeSource = getActiveSource();
  const lastRun = state.project.refreshRuns[0];
  app.innerHTML = `
    <div class="app-shell ${state.sidebarOpen ? 'sidebar-open' : ''}">
      <aside class="sidebar" aria-label="Primary navigation">
        <div class="brand">
          <div class="brand-mark">F</div>
          <div class="brand-copy"><strong>Flowbook Studio</strong><span>Refreshable analytics</span></div>
        </div>
        <div class="sidebar-section">
          <div class="sidebar-label">Workspace</div>
          <nav class="nav-list">
            ${navigation.map((item) => `
              <button class="nav-button ${activeView === item.id ? 'active' : ''}" data-action="navigate" data-view="${item.id}">
                ${icon(item.icon, 17)}<span>${item.label}</span>${item.count ? `<span class="nav-count">${item.count()}</span>` : ''}
              </button>`).join('')}
          </nav>
        </div>
        <div class="sidebar-spacer"></div>
        <div class="sidebar-status">
          <div class="sidebar-status-row">
            <span class="status-dot ${lastRun?.status === 'failed' ? 'failed' : ''}"></span>
            <div><strong>${lastRun ? (lastRun.status === 'success' ? 'Last refresh succeeded' : 'Last refresh failed') : 'Ready to refresh'}</strong><span>${lastRun ? relativeTime(lastRun.completedAt) : 'No refresh history'}</span></div>
          </div>
        </div>
        <div class="sidebar-footer">Project format v${state.project.formatVersion} · Local-first</div>
      </aside>
      <section class="main-shell">
        <header class="topbar">
          <button class="button ghost icon-only mobile-menu" data-action="toggle-sidebar" aria-label="Open navigation">${icon('menu')}</button>
          <div class="project-heading">
            <h1>${escapeHtml(state.project.name)}</h1>
            <p>${escapeHtml(activeQuery?.name ?? activeSource?.name ?? 'Analytical workbook')} · ${formatNumber(summary.rows, 0)} current rows</p>
          </div>
          <div class="topbar-actions">
            <button class="button ghost" data-action="open-project">${icon('folder', 16)}<span class="button-label">Open</span></button>
            <button class="button ghost" data-action="save-local">${icon('save', 16)}<span class="button-label">Save</span></button>
            <button class="button primary" data-action="refresh-active" ${!activeQuery || state.busy ? 'disabled' : ''}>${icon('refresh', 16)}<span class="button-label">Refresh</span></button>
          </div>
        </header>
        <main class="content" id="main-content">
          <div class="content-inner">${renderView(activeView)}</div>
        </main>
      </section>
    </div>`;
}

function renderView(view) {
  switch (view) {
    case 'sources': return renderSources();
    case 'query': return renderQuery();
    case 'table': return renderTable();
    case 'report': return renderReport();
    case 'refresh': return renderRefreshCenter();
    case 'exports': return renderExports();
    case 'settings': return renderSettings();
    default: return renderHome();
  }
}

function renderHome() {
  const summary = summarizeProject(state.project);
  const table = getMaterializedTable(state.project);
  const numericColumns = findNumericColumns(table.rows, table.columns);
  const principalColumn = numericColumns.find((name) => /open|amount|total/i.test(name)) ?? numericColumns[0];
  const total = principalColumn ? sumColumn(table.rows, principalColumn) : 0;
  const lastRun = state.project.refreshRuns[0];
  const activeQuery = getActiveQuery();
  const currentSnapshot = getCurrentSnapshot(state.project);
  const recentRuns = state.project.refreshRuns.slice(0, 6);
  return `
    <section class="home-intro">
      <div class="panel workflow-panel">
        <h2>Turn recurring static reports into reliable, refreshable workbooks.</h2>
        <p>Import source files, preserve every transformation as readable Flow text, attach calculations and review fields by stable row key, then publish clean exports.</p>
        <button class="button" data-action="add-source">${icon('upload', 16)} Get data</button>
        <div class="workflow-steps" aria-label="Core workflow">
          ${['Import', 'Transform', 'Calculate', 'Review', 'Export'].map((label, index) => `${index ? '<span class="workflow-line"></span>' : ''}<div class="workflow-step"><span class="workflow-step-number">${index + 1}</span>${label}</div>`).join('')}
        </div>
      </div>
      <div class="panel status-panel">
        <h3>Workbook health</h3>
        <div class="status-hero">
          <div class="status-ring ${lastRun?.status === 'failed' ? 'failed' : ''}">${icon(lastRun?.status === 'failed' ? 'error' : 'check', 25)}</div>
          <div><strong>${lastRun?.status === 'failed' ? 'Attention required' : 'Ready'}</strong><span>${lastRun ? `Refresh ${relativeTime(lastRun.completedAt)}` : 'Sample project initialized'}</span></div>
        </div>
        <div class="status-list">
          <div class="status-list-row"><span>Active query</span><strong>${escapeHtml(activeQuery?.name ?? 'None')}</strong></div>
          <div class="status-list-row"><span>Stable key</span><strong>${activeQuery?.table.keyColumns?.length ? escapeHtml(activeQuery.table.keyColumns.join(' + ')) : 'Not configured'}</strong></div>
          <div class="status-list-row"><span>Snapshot fingerprint</span><strong class="mono">${currentSnapshot?.fingerprint?.slice(0, 10) ?? '—'}</strong></div>
        </div>
      </div>
    </section>
    <section class="metric-grid">
      ${metricCard('database', 'Sources', summary.sources, 'Files and pasted tables')}
      ${metricCard('query', 'Queries', summary.queries, 'Text-defined pipelines')}
      ${metricCard('table', 'Current rows', formatNumber(summary.rows, 0), `${table.columns.length} materialized columns`)}
      ${metricCard('formula', principalColumn ? titleCase(principalColumn) : 'Numeric total', principalColumn ? formatCurrency(total) : '—', principalColumn ? `Sum of ${principalColumn}` : 'No numeric column')}
    </section>
    <section class="home-grid">
      <div class="panel flush">
        <div class="panel-header"><div><h3>Recent refresh activity</h3><span>Immutable snapshot history</span></div><button class="button ghost small" data-action="navigate" data-view="refresh">View all ${icon('chevron', 13)}</button></div>
        <div class="activity-list">
          ${recentRuns.length ? recentRuns.map(renderActivityItem).join('') : renderEmptyMini('No refresh runs yet.')}
        </div>
      </div>
      <div class="panel">
        <div class="panel-header"><div><h3>Continue working</h3><span>Common next actions</span></div></div>
        <div class="panel-body button-group">
          <button class="button" data-action="navigate" data-view="query">${icon('code', 16)} Edit Flow query</button>
          <button class="button" data-action="navigate" data-view="table">${icon('table', 16)} Review table</button>
          <button class="button" data-action="add-calculated">${icon('formula', 16)} Add calculation</button>
          <button class="button" data-action="add-overlay">${icon('note', 16)} Add review field</button>
          <button class="button" data-action="navigate" data-view="report">${icon('chart', 16)} Open report</button>
          <button class="button" data-action="navigate" data-view="exports">${icon('export', 16)} Export output</button>
        </div>
      </div>
    </section>`;
}

function metricCard(iconName, label, value, sub) {
  return `<div class="panel metric-card"><div class="metric-label">${icon(iconName, 15)} ${escapeHtml(label)}</div><div class="metric-value">${escapeHtml(value)}</div><div class="metric-sub">${escapeHtml(sub)}</div></div>`;
}

function renderActivityItem(run) {
  const success = run.status === 'success';
  return `<div class="activity-item"><div class="activity-icon">${icon(success ? 'check' : 'error', 16)}</div><div class="activity-copy"><strong>${escapeHtml(run.queryName ?? 'Query refresh')} ${success ? 'completed' : 'failed'}</strong><span>${success ? `${formatNumber(run.rowsWritten ?? 0, 0)} rows · ${shortHash(run.snapshotFingerprint)}` : escapeHtml(run.error ?? 'Unknown refresh error')}</span></div><div class="activity-time">${relativeTime(run.completedAt)}</div></div>`;
}

function renderSources() {
  const source = getActiveSource();
  return `
    ${pageHeader('Get Data', 'Import recurring files or paste tabular data. Each source retains its schema, parsing profile, fingerprint, and refresh lineage.', `
      <button class="button" data-action="paste-source">${icon('clipboard', 16)} Paste data</button>
      <button class="button primary" data-action="add-source">${icon('plus', 16)} Add source</button>`)}
    <section class="source-layout">
      <div class="panel flush">
        <div class="panel-header"><div><h3>Sources</h3><span>${state.project.sources.length} configured</span></div></div>
        <div class="source-list">
          ${state.project.sources.length ? state.project.sources.map((item) => sourceListCard(item, source?.id === item.id)).join('') : renderEmptyMini('No sources have been imported.')}
        </div>
      </div>
      <div class="source-detail">
        ${source ? renderSourceDetail(source) : renderSourceEmpty()}
      </div>
    </section>`;
}

function sourceListCard(source, active) {
  return `<button class="source-card ${active ? 'active' : ''}" data-action="select-source" data-source-id="${source.id}"><span class="source-icon">${icon(source.format === 'xlsx' ? 'table' : 'database', 17)}</span><span><strong>${escapeHtml(source.name)}</strong><span>${escapeHtml(source.format.toUpperCase())} · ${formatNumber(source.rowCount, 0)} rows</span></span>${icon('chevron', 14)}</button>`;
}

function renderSourceDetail(source) {
  const previewRows = source.rows.slice(0, 30);
  return `
    <div class="panel">
      <div class="panel-header"><div><h3>${escapeHtml(source.name)}</h3><span>${escapeHtml(source.fileName ?? 'In-memory source')}</span></div><div class="button-group"><button class="button small" data-action="new-query-for-source" data-source-id="${source.id}">${icon('query', 14)} New query</button><button class="button small" data-action="replace-source" data-source-id="${source.id}">${icon('refresh', 14)} New version</button></div></div>
      <div class="panel-body">
        <div class="source-summary">
          <div class="summary-tile"><span>Rows</span><strong>${formatNumber(source.rowCount, 0)}</strong></div>
          <div class="summary-tile"><span>Columns</span><strong>${source.columns.length}</strong></div>
          <div class="summary-tile"><span>Imported</span><strong>${formatDate(source.importedAt)}</strong></div>
          <div class="summary-tile"><span>Fingerprint</span><strong class="mono">${shortHash(source.fingerprint)}</strong></div>
        </div>
        <div class="section-heading"><div><h3>Raw source preview</h3><p>First ${previewRows.length} rows before query transformations</p></div><span class="badge blue">${escapeHtml(source.format.toUpperCase())}</span></div>
        ${renderDataGrid(previewRows, source.columns, { preview: true, maxHeight: 380 })}
        <div class="spacer-16"></div>
        <div class="section-heading"><div><h3>Detected schema</h3><p>Types are inferred from the first 1,000 values</p></div></div>
        <div class="schema-list">${(source.schema ?? inferSchema(source.rows, source.columns)).map((column) => `<div class="schema-row"><strong>${escapeHtml(column.name)}</strong><span class="type-badge">${escapeHtml(column.type)}${column.nullable ? '?' : ''}</span></div>`).join('')}</div>
      </div>
    </div>`;
}

function renderSourceEmpty() {
  return `<div class="panel empty-state" data-drop-zone><div><div class="empty-state-icon">${icon('upload', 24)}</div><h3>Bring in a recurring report</h3><p>Drop a CSV, TSV, TXT, JSON, JSONL, or XLSX file here. Flowbook keeps the source separate from every transformation and calculated field.</p><button class="button primary" data-action="add-source">${icon('upload', 16)} Choose a file</button></div></div>`;
}

function renderQuery() {
  const query = getActiveQuery();
  const queries = state.project.queries;
  if (!query) return `${pageHeader('Query', 'Build repeatable, text-defined transformations that can be refreshed against a new source version.', `<button class="button primary" data-action="add-source">${icon('plus', 16)} Add source</button>`)}${emptyPanel('query', 'No query selected', 'Import a source and create a query to begin transforming data.')}`;
  const draft = state.draftFlowQueryId === query.id && state.draftFlow !== null ? state.draftFlow : query.flowText;
  const parsed = parseFlow(draft);
  const snapshot = getCurrentSnapshot(state.project, query.id);
  const source = state.project.sources.find((item) => item.id === query.sourceId);
  const preview = parsed.valid && source ? applyPipeline({ rows: source.rows.slice(0, 2000), columns: source.columns }, parsed.steps, { refreshDate: snapshot?.refreshDate ?? new Date().toISOString() }) : { rows: [], columns: [], diagnostics: parsed.diagnostics, metrics: [] };
  const diagnostics = [...parsed.diagnostics, ...(preview.diagnostics ?? [])];
  return `
    ${pageHeader('Query Workbench', 'Every applied step is stored as readable Flow text. Apply changes to execute a new immutable snapshot.', `
      <select class="select" style="width:220px" data-action-change="select-query">${queries.map((item) => `<option value="${item.id}" ${item.id === query.id ? 'selected' : ''}>${escapeHtml(item.name)}</option>`).join('')}</select>
      <button class="button" data-action="add-step">${icon('plus', 15)} Add step</button>
      <button class="button primary" data-action="apply-query" ${state.busy ? 'disabled' : ''}>${icon('play', 15)} Apply & refresh</button>`)}
    <section class="panel query-shell">
      <div class="query-steps">
        <div class="subpanel-title"><strong>Applied steps</strong><span>${parsed.steps.length}</span></div>
        <div class="step-list">
          ${parsed.steps.map((step, index) => `<div class="step-row ${index === parsed.steps.length - 1 ? 'active' : ''}"><span class="step-number">${index + 1}</span><span class="step-copy"><strong>${escapeHtml(step.op)}</strong><span>${escapeHtml(describeStep(step))}</span></span><button class="step-remove" data-action="remove-step" data-step-index="${index}" aria-label="Remove ${escapeHtml(step.op)}">${icon('close', 13)}</button></div>`).join('') || renderEmptyMini('No transformations yet.')}
        </div>
      </div>
      <div class="query-editor">
        <div class="code-toolbar"><strong>Flow query</strong><div class="code-toolbar-actions"><span class="badge ${parsed.valid ? 'success' : 'danger'}">${parsed.valid ? 'Valid syntax' : `${parsed.diagnostics.length} issue${parsed.diagnostics.length === 1 ? '' : 's'}`}</span><button class="button ghost small" data-action="format-flow">${icon('code', 13)} Format</button></div></div>
        <textarea class="flow-editor" id="flow-editor" spellcheck="false" aria-label="Flow query editor">${escapeHtml(draft)}</textarea>
        <div class="preview-area">
          <div class="preview-toolbar"><div><strong>Preview</strong> <span>First ${Math.min(preview.rows.length, 100)} of ${formatNumber(preview.rows.length, 0)} evaluated rows</span></div><span>${preview.columns.length} columns · local execution</span></div>
          <div class="data-grid-wrap">${renderDataGrid(preview.rows.slice(0, 100), preview.columns, { embedded: true })}</div>
        </div>
      </div>
      <aside class="query-inspector">
        <div class="subpanel-title"><strong>Inspector</strong><span>${source ? escapeHtml(source.format.toUpperCase()) : ''}</span></div>
        <div class="inspector-section"><h4>Execution</h4><div class="refresh-detail-grid"><div class="refresh-detail-row"><span>Source</span><strong>${escapeHtml(source?.name ?? 'Missing')}</strong></div><div class="refresh-detail-row"><span>Rows read</span><strong>${formatNumber(source?.rowCount ?? 0, 0)}</strong></div><div class="refresh-detail-row"><span>Rows output</span><strong>${formatNumber(preview.rows.length, 0)}</strong></div><div class="refresh-detail-row"><span>Stable key</span><strong>${escapeHtml(preview.keyColumns?.join(' + ') || 'None')}</strong></div></div></div>
        <div class="inspector-section"><h4>Output schema</h4><div class="schema-list">${inferSchema(preview.rows, preview.columns).slice(0, 24).map((column) => `<div class="schema-row"><strong>${escapeHtml(column.name)}</strong><span class="type-badge">${column.type}</span></div>`).join('')}</div></div>
        <div class="inspector-section"><h4>Diagnostics</h4>${diagnostics.length ? diagnostics.slice(0, 12).map((item) => `<div class="diagnostic ${item.severity}">${icon(item.severity === 'error' ? 'error' : 'warning', 14)}<span>${escapeHtml(item.message)}</span></div>`).join('') : `<div class="inline-message success">${icon('check', 15)}<span>No query diagnostics.</span></div>`}</div>
      </aside>
    </section>`;
}

function renderTable() {
  const query = getActiveQuery();
  const table = getMaterializedTable(state.project);
  if (!query || !table.snapshot) return `${pageHeader('Table', 'Review calculated results and add refresh-safe manual fields.', `<button class="button primary" data-action="refresh-active">${icon('refresh', 16)} Refresh query</button>`)}${emptyPanel('table', 'No materialized table', 'Apply a query to create the first immutable snapshot.')}`;
  const search = state.project.ui.tableSearch ?? '';
  const filteredRows = filterRows(table.rows, table.columns, search);
  const pageSize = Number(state.project.settings.pageSize ?? 50);
  const pageCount = Math.max(1, Math.ceil(filteredRows.length / pageSize));
  const page = Math.min(Number(state.project.ui.tablePage ?? 0), pageCount - 1);
  const rows = filteredRows.slice(page * pageSize, (page + 1) * pageSize);
  const keyValid = table.snapshot.keyValidation?.valid;
  return `
    ${pageHeader(query.name, 'Source columns are read-only. Calculated columns recalculate on refresh; review fields are stored as sparse overlays attached to stable row keys.', `
      <button class="button" data-action="add-calculated">${icon('formula', 16)} Calculated column</button>
      <button class="button" data-action="add-overlay">${icon('note', 16)} Review field</button>
      <button class="button primary" data-action="refresh-active">${icon('refresh', 16)} Refresh</button>`)}
    ${!keyValid && query.table.overlayColumns.length ? `<div class="inline-message warning" style="margin-bottom:12px">${icon('warning', 16)}<span>Overlay editing is disabled because the current table does not have a valid unique, non-null stable key. Add a <span class="mono">key(["column"])</span> step and refresh.</span></div>` : ''}
    <section class="table-workspace">
      <div class="table-commandbar">
        <div class="table-command-left"><div class="search-box">${icon('search', 15)}<input id="table-search" value="${escapeHtml(search)}" placeholder="Search ${formatNumber(table.rows.length, 0)} rows" /></div><span class="badge success">Snapshot ${shortHash(table.snapshot.fingerprint)}</span><span class="badge blue">${escapeHtml(query.table.keyColumns.join(' + ') || 'No stable key')}</span></div>
        <div class="table-command-right"><button class="button small" data-action="export-current-csv">${icon('export', 14)} CSV</button><button class="button small" data-action="export-current-xlsx">${icon('export', 14)} XLSX</button></div>
      </div>
      <div class="panel flush">
        <div class="data-grid-wrap">${renderDataGrid(rows, table.columns, { query, startIndex: page * pageSize, editableOverlays: keyValid })}</div>
        <div class="grid-footer"><span>Showing ${filteredRows.length ? page * pageSize + 1 : 0}–${Math.min((page + 1) * pageSize, filteredRows.length)} of ${formatNumber(filteredRows.length, 0)} rows · ${table.columns.length} columns</span><div class="pagination"><button class="button small icon-only" data-action="table-prev-page" ${page <= 0 ? 'disabled' : ''}>${icon('arrowLeft', 14)}</button><span class="page-number">${page + 1} / ${pageCount}</span><button class="button small icon-only" data-action="table-next-page" ${page >= pageCount - 1 ? 'disabled' : ''}>${icon('arrowRight', 14)}</button></div></div>
      </div>
    </section>`;
}

function renderReport() {
  const table = getMaterializedTable(state.project);
  if (!table.snapshot) return `${pageHeader('Report', 'Build quick summaries directly from the current materialized table.', '')}${emptyPanel('chart', 'No data to report', 'Refresh a query before creating a report.')}`;
  const textColumns = findTextColumns(table.rows, table.columns);
  const numericColumns = findNumericColumns(table.rows, table.columns);
  const dimension = state.project.ui.selectedReportDimension && table.columns.includes(state.project.ui.selectedReportDimension)
    ? state.project.ui.selectedReportDimension
    : textColumns.find((column) => /vendor|department|status|owner/i.test(column)) ?? textColumns[0] ?? table.columns[0];
  const measure = state.project.ui.selectedReportMeasure && numericColumns.includes(state.project.ui.selectedReportMeasure)
    ? state.project.ui.selectedReportMeasure
    : numericColumns.find((column) => /open|amount|total/i.test(column)) ?? numericColumns[0];
  const grouped = aggregate(table.rows, dimension, measure).slice(0, 12);
  const values = measure ? table.rows.map((row) => Number(row[measure])).filter(Number.isFinite) : [];
  const total = values.reduce((sum, value) => sum + value, 0);
  const average = values.length ? total / values.length : 0;
  const maximum = values.length ? Math.max(...values) : 0;
  return `
    ${pageHeader('Report', 'Explore the current table with a lightweight semantic view. Choose a dimension and numeric measure; the report recalculates instantly.', `<button class="button" data-action="export-current-xlsx">${icon('export', 15)} Export data</button>`)}
    <section class="report-layout">
      <aside class="panel report-controls">
        <div class="panel-header"><div><h3>Report fields</h3><span>${formatNumber(table.rows.length, 0)} rows</span></div></div>
        <div class="panel-body form-stack">
          <div class="form-group"><label for="report-dimension">Group by</label><select class="select" id="report-dimension" data-action-change="report-dimension">${textColumns.map((column) => `<option value="${escapeHtml(column)}" ${column === dimension ? 'selected' : ''}>${escapeHtml(column)}</option>`).join('')}</select></div>
          <div class="form-group"><label for="report-measure">Measure</label><select class="select" id="report-measure" data-action-change="report-measure">${numericColumns.map((column) => `<option value="${escapeHtml(column)}" ${column === measure ? 'selected' : ''}>${escapeHtml(column)}</option>`).join('')}</select></div>
          <div class="inline-message info">${icon('info', 15)}<span>This report is calculated from the current snapshot and manual overlays. It does not mutate the query or source.</span></div>
        </div>
      </aside>
      <div class="report-canvas">
        <div class="report-kpis">
          <div class="panel report-kpi"><span>Total ${escapeHtml(measure ?? 'value')}</span><strong>${measure ? formatCurrency(total) : '—'}</strong></div>
          <div class="panel report-kpi"><span>Average</span><strong>${measure ? formatCurrency(average) : '—'}</strong></div>
          <div class="panel report-kpi"><span>Maximum</span><strong>${measure ? formatCurrency(maximum) : '—'}</strong></div>
          <div class="panel report-kpi"><span>Records</span><strong>${formatNumber(table.rows.length, 0)}</strong></div>
        </div>
        <div class="panel chart-panel">
          <div class="chart-header"><div><h3>${escapeHtml(titleCase(measure ?? 'Records'))} by ${escapeHtml(titleCase(dimension ?? 'Group'))}</h3><p>Top ${grouped.length} groups, descending</p></div><span class="badge blue">Current snapshot</span></div>
          ${grouped.length ? renderBarChart(grouped, measure) : `<div class="empty-state"><div><div class="empty-state-icon">${icon('chart', 24)}</div><h3>No chartable values</h3><p>Select a text dimension and numeric measure.</p></div></div>`}
        </div>
      </div>
    </section>`;
}

function renderBarChart(grouped, measure) {
  const max = Math.max(...grouped.map((item) => item.value), 1);
  return `<div class="bar-chart">${grouped.map((item) => `<div class="bar-row"><div class="bar-label" title="${escapeHtml(item.label)}">${escapeHtml(item.label || '(blank)')}</div><div class="bar-track"><div class="bar-fill" style="width:${Math.max(1, item.value / max * 100)}%"></div></div><div class="bar-value">${measure ? formatCurrency(item.value) : formatNumber(item.value, 0)}</div></div>`).join('')}</div>`;
}

function renderRefreshCenter() {
  const runs = state.project.refreshRuns;
  const selected = runs.find((run) => run.id === state.selectedRefreshRunId) ?? runs[0] ?? null;
  const activeQuery = getActiveQuery();
  const orphans = activeQuery?.table.orphans ?? {};
  return `
    ${pageHeader('Refresh Center', 'Run atomic refreshes, inspect lineage and diagnostics, compare snapshots, and recover manual work that no longer matches a source row.', `
      <button class="button" data-action="refresh-all">${icon('refresh', 16)} Refresh all</button>
      <button class="button primary" data-action="refresh-active">${icon('play', 16)} Refresh selected</button>`)}
    <section class="refresh-layout">
      <div class="panel flush">
        <div class="panel-header"><div><h3>Refresh history</h3><span>${runs.length} recorded runs</span></div></div>
        <div class="refresh-list">${runs.length ? runs.map((run) => `<button class="refresh-run" data-action="select-refresh-run" data-run-id="${run.id}" style="width:100%;border-left:0;border-right:0;border-top:0;text-align:left;background:${selected?.id === run.id ? '#f1f8f6' : '#fff'}"><span class="refresh-run-icon ${run.status === 'failed' ? 'failed' : ''}">${icon(run.status === 'success' ? 'check' : 'error', 16)}</span><span><strong>${escapeHtml(run.queryName ?? 'Query')} · ${run.status}</strong><p>${run.status === 'success' ? `${formatNumber(run.rowsRead ?? 0, 0)} read → ${formatNumber(run.rowsWritten ?? 0, 0)} published · ${shortHash(run.snapshotFingerprint)}` : escapeHtml(run.error ?? 'Refresh failed')}</p></span><span class="refresh-run-meta">${formatDateTime(run.completedAt)}<br>${relativeTime(run.completedAt)}</span></button>`).join('') : renderEmptyMini('No refresh history.')}</div>
      </div>
      <aside style="display:grid;gap:16px;align-content:start">
        <div class="panel"><div class="panel-header"><div><h3>Run details</h3><span>${selected ? shortHash(selected.id) : 'None selected'}</span></div></div><div class="panel-body">${selected ? renderRunDetails(selected) : `<div class="muted" style="font-size:10px">Select a refresh run.</div>`}</div></div>
        <div class="panel"><div class="panel-header"><div><h3>Orphaned overlays</h3><span>${Object.keys(orphans).length} records</span></div>${Object.keys(orphans).length ? `<button class="button ghost small" data-action="export-orphans">Export</button>` : ''}</div><div class="panel-body">${Object.keys(orphans).length ? `<div class="orphan-list">${Object.entries(orphans).slice(0, 50).map(([key, values]) => `<div class="orphan-item"><code>${escapeHtml(key)}</code><span>${Object.keys(values ?? {}).length} retained value${Object.keys(values ?? {}).length === 1 ? '' : 's'}</span></div>`).join('')}</div>` : `<div class="inline-message success">${icon('check', 15)}<span>No manual values are orphaned from the current source.</span></div>`}</div></div>
      </aside>
    </section>`;
}

function renderRunDetails(run) {
  return `<div class="refresh-detail-grid"><div class="refresh-detail-row"><span>Status</span><strong><span class="badge ${run.status === 'success' ? 'success' : 'danger'}">${run.status}</span></strong></div><div class="refresh-detail-row"><span>Started</span><strong>${formatDateTime(run.startedAt)}</strong></div><div class="refresh-detail-row"><span>Completed</span><strong>${formatDateTime(run.completedAt)}</strong></div><div class="refresh-detail-row"><span>Rows read</span><strong>${formatNumber(run.rowsRead ?? 0, 0)}</strong></div><div class="refresh-detail-row"><span>Rows published</span><strong>${formatNumber(run.rowsWritten ?? 0, 0)}</strong></div><div class="refresh-detail-row"><span>Source hash</span><strong class="mono">${shortHash(run.sourceFingerprint)}</strong></div><div class="refresh-detail-row"><span>Snapshot hash</span><strong class="mono">${shortHash(run.snapshotFingerprint)}</strong></div>${run.reconciliation ? `<div class="refresh-detail-row"><span>Overlays matched</span><strong>${run.reconciliation.matched}</strong></div><div class="refresh-detail-row"><span>Orphaned</span><strong>${run.reconciliation.orphaned}</strong></div>` : ''}</div>${run.error ? `<div class="spacer-12"></div><div class="inline-message error">${icon('error', 15)}<span>${escapeHtml(run.error)}</span></div>` : ''}`;
}

function renderExports() {
  const table = getMaterializedTable(state.project);
  const disabled = !table.snapshot;
  return `
    ${pageHeader('Exports', 'Publish the current materialized table or preserve the complete project definition and refresh audit trail.', `<button class="button" data-action="export-project">${icon('save', 15)} Project file</button>`)}
    <section class="export-grid">
      ${exportCard('table', 'Excel workbook', 'Create an XLSX workbook with a frozen header and filterable table. Values include current calculations and overlays.', 'export-current-xlsx', 'Export XLSX', disabled)}
      ${exportCard('columns', 'CSV data', 'Export a safe CSV. Potential spreadsheet-formula prefixes are neutralized when safe mode is enabled.', 'export-current-csv', 'Export CSV', disabled)}
      ${exportCard('code', 'JSON records', 'Export the current table as an array of JSON objects for APIs, scripts, and downstream systems.', 'export-current-json', 'Export JSON', disabled)}
      ${exportCard('table', 'TSV data', 'Export tab-separated values for reliable copy/paste and systems that use commas inside values.', 'export-current-tsv', 'Export TSV', disabled)}
      ${exportCard('save', 'Flowbook project', 'Download sources, Flow queries, calculated columns, overlays, snapshots, and settings in one portable project file.', 'export-project', 'Export project', false)}
      ${exportCard('history', 'Refresh audit log', 'Download deterministic refresh history, source and snapshot fingerprints, diagnostics, and reconciliation counts.', 'export-refresh-log', 'Export audit log', false)}
    </section>`;
}

function exportCard(iconName, title, description, action, label, disabled) {
  return `<div class="panel export-card"><div class="export-card-icon">${icon(iconName, 20)}</div><h3>${escapeHtml(title)}</h3><p>${escapeHtml(description)}</p><button class="button ${action === 'export-current-xlsx' ? 'primary' : ''}" data-action="${action}" ${disabled ? 'disabled' : ''}>${icon('export', 14)} ${escapeHtml(label)}</button></div>`;
}

function renderSettings() {
  const settings = state.project.settings;
  const activeQuery = getActiveQuery();
  const audit = activeQuery ? overlayAudit(activeQuery.table.overlays, activeQuery.table.overlayColumns) : { populatedRows: 0, byColumn: {} };
  return `
    ${pageHeader('Settings', 'Control deterministic refresh behavior, project retention, export safety, and local persistence.', `<button class="button" data-action="save-local">${icon('save', 15)} Save settings</button>`)}
    <section class="settings-grid">
      <div class="panel"><div class="panel-header"><div><h3>Project</h3><span>Authoritative workbook settings</span></div></div><div class="panel-body form-stack">
        <div class="form-group"><label for="project-name">Project name</label><input class="field" id="project-name" data-setting="project-name" value="${escapeHtml(state.project.name)}" /></div>
        <div class="form-group"><label for="refresh-date">Deterministic refresh date</label><input class="field" id="refresh-date" type="datetime-local" data-setting="refresh-date" value="${settings.deterministicRefreshDate ? toLocalInputDate(settings.deterministicRefreshDate) : ''}" /><span class="field-help">Leave blank to use the actual refresh time. Set a date to make TODAY() and REFRESH_DATE() reproducible.</span></div>
        <div class="form-grid"><div class="form-group"><label for="page-size">Rows per table page</label><select class="select" id="page-size" data-setting="page-size">${[25,50,100,250].map((size) => `<option value="${size}" ${Number(settings.pageSize) === size ? 'selected' : ''}>${size}</option>`).join('')}</select></div><div class="form-group"><label for="snapshot-limit">Snapshots retained per query</label><select class="select" id="snapshot-limit" data-setting="snapshot-limit">${[5,10,20,50].map((size) => `<option value="${size}" ${Number(settings.snapshotLimit) === size ? 'selected' : ''}>${size}</option>`).join('')}</select></div></div>
        <div class="toggle-row"><div><strong>Safe CSV export</strong><span>Neutralize values beginning with =, +, -, or @.</span></div><button class="toggle ${settings.safeCsvExport ? 'on' : ''}" data-action="toggle-safe-csv" role="switch" aria-checked="${settings.safeCsvExport}"></button></div>
      </div></div>
      <aside style="display:grid;gap:16px;align-content:start">
        <div class="panel"><div class="panel-header"><div><h3>Local storage</h3><span>Browser or Tauri webview</span></div></div><div class="panel-body refresh-detail-grid"><div class="refresh-detail-row"><span>Project ID</span><strong class="mono">${shortHash(state.project.id)}</strong></div><div class="refresh-detail-row"><span>Created</span><strong>${formatDate(state.project.createdAt)}</strong></div><div class="refresh-detail-row"><span>Updated</span><strong>${formatDateTime(state.project.updatedAt)}</strong></div><div class="refresh-detail-row"><span>Overlay rows</span><strong>${audit.populatedRows}</strong></div><div class="refresh-detail-row"><span>Refresh runs</span><strong>${state.project.refreshRuns.length}</strong></div></div></div>
        <div class="panel"><div class="panel-header"><div><h3>Project actions</h3><span>Portable and recoverable</span></div></div><div class="panel-body button-group"><button class="button" data-action="export-project">${icon('export', 15)} Download project</button><button class="button" data-action="new-project">${icon('plus', 15)} New blank project</button><button class="button danger" data-action="reset-sample">${icon('refresh', 15)} Reset sample</button></div></div>
      </aside>
    </section>`;
}

function renderDataGrid(rows, columns, options = {}) {
  if (!columns?.length) return `<div class="empty-state" style="min-height:180px"><div><div class="empty-state-icon">${icon('table', 22)}</div><h3>No preview rows</h3><p>The current query produced no columns or rows.</p></div></div>`;
  const query = options.query;
  const calculatedNames = new Set(query?.table.calculatedColumns.map((column) => column.name) ?? []);
  const overlaysByName = new Map(query?.table.overlayColumns.map((column) => [column.name, column]) ?? []);
  const startIndex = options.startIndex ?? 0;
  return `<table class="data-grid"><thead><tr><th>#</th>${columns.map((column) => {
    const kind = overlaysByName.has(column) ? 'review' : calculatedNames.has(column) ? 'calc' : 'source';
    return `<th title="${escapeHtml(column)}">${escapeHtml(column)}${query ? `<span class="column-kind">${kind}</span>` : ''}</th>`;
  }).join('')}</tr></thead><tbody>${rows.map((row, index) => `<tr><td>${startIndex + index + 1}</td>${columns.map((column) => renderCell(row, column, overlaysByName.get(column), options)).join('')}</tr>`).join('')}</tbody></table>`;
}

function renderCell(row, column, overlayDefinition, options) {
  const value = row?.[column];
  const error = row?.[`__error_${column}`];
  if (overlayDefinition) {
    const disabled = !options.editableOverlays || !row.__row_key;
    if (overlayDefinition.type === 'boolean') {
      return `<td class="overlay-cell boolean" title="Manual overlay"><input class="grid-checkbox" type="checkbox" data-overlay-change data-row-key="${escapeHtml(row.__row_key ?? '')}" data-column-id="${overlayDefinition.id}" ${value ? 'checked' : ''} ${disabled ? 'disabled' : ''} aria-label="${escapeHtml(column)}" /></td>`;
    }
    return `<td class="overlay-cell" title="Manual overlay"><input class="grid-input" type="${overlayDefinition.type === 'number' ? 'number' : 'text'}" data-overlay-change data-row-key="${escapeHtml(row.__row_key ?? '')}" data-column-id="${overlayDefinition.id}" value="${escapeHtml(value ?? '')}" ${disabled ? 'disabled' : ''} aria-label="${escapeHtml(column)}" /></td>`;
  }
  const type = typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : '';
  const display = typeof value === 'number' ? formatNumber(value, 2) : typeof value === 'boolean' ? (value ? 'Yes' : 'No') : value === null || value === undefined ? '' : String(value);
  return `<td class="${type} ${error ? 'error-cell' : ''}" title="${escapeHtml(error ?? display)}">${escapeHtml(display)}</td>`;
}

function pageHeader(title, description, actions = '') {
  return `<header class="page-header"><div class="page-title"><h2>${escapeHtml(title)}</h2><p>${description}</p></div><div class="page-actions">${actions}</div></header>`;
}

function emptyPanel(iconName, title, description) {
  return `<div class="panel empty-state"><div><div class="empty-state-icon">${icon(iconName, 24)}</div><h3>${escapeHtml(title)}</h3><p>${escapeHtml(description)}</p></div></div>`;
}

function renderEmptyMini(message) {
  return `<div style="padding:18px;color:var(--muted);font-size:10px;text-align:center">${escapeHtml(message)}</div>`;
}

async function handleClick(event) {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  try {
    switch (action) {
      case 'navigate':
        state.project.active.view = button.dataset.view;
        state.sidebarOpen = false;
        await persist(false);
        render();
        break;
      case 'toggle-sidebar':
        state.sidebarOpen = !state.sidebarOpen;
        render();
        break;
      case 'add-source':
        state.sourceFileMode = 'add'; state.sourceFileTargetId = null; sourceFileInput.click();
        break;
      case 'replace-source':
        state.sourceFileMode = 'replace'; state.sourceFileTargetId = button.dataset.sourceId; sourceFileInput.click();
        break;
      case 'paste-source': openModal('paste-source'); break;
      case 'select-source':
        state.project.active.sourceId = button.dataset.sourceId;
        await persist(false); render();
        break;
      case 'new-query-for-source': await addQueryForSource(button.dataset.sourceId); break;
      case 'refresh-active': await runRefresh(state.project.active.queryId); break;
      case 'refresh-all': await runRefreshAll(); break;
      case 'save-local': await persist(true); break;
      case 'open-project': projectFileInput.click(); break;
      case 'new-project': openModal('new-project'); break;
      case 'reset-sample': openModal('confirm', { title: 'Reset sample project?', message: 'This replaces the current in-memory project with a fresh sample. Download the project first if you need a backup.', confirmAction: 'confirm-reset-sample', danger: true }); break;
      case 'add-step': openModal('add-step'); break;
      case 'remove-step': removeFlowStep(Number(button.dataset.stepIndex)); break;
      case 'format-flow': formatCurrentFlow(); break;
      case 'apply-query': await applyCurrentQuery(); break;
      case 'add-calculated': openModal('add-calculated'); break;
      case 'add-overlay': openModal('add-overlay'); break;
      case 'table-prev-page': changeTablePage(-1); break;
      case 'table-next-page': changeTablePage(1); break;
      case 'select-refresh-run': state.selectedRefreshRunId = button.dataset.runId; render(); break;
      case 'export-current-csv': exportCurrent('csv'); break;
      case 'export-current-tsv': exportCurrent('tsv'); break;
      case 'export-current-json': exportCurrent('json'); break;
      case 'export-current-xlsx': exportCurrent('xlsx'); break;
      case 'export-project': exportProject(state.project); toast('Project exported', 'A portable Flowbook project file was created.', 'success'); break;
      case 'export-refresh-log': exportRefreshLog(state.project); toast('Audit log exported', 'Refresh lineage and diagnostics were downloaded.', 'success'); break;
      case 'export-orphans': exportOrphans(); break;
      case 'toggle-safe-csv': state.project.settings.safeCsvExport = !state.project.settings.safeCsvExport; await persist(false); render(); break;
      default: break;
    }
  } catch (error) {
    console.error(error);
    toast('Action failed', errorMessage(error), 'error');
  }
}

function handleInput(event) {
  if (event.target.id === 'flow-editor') {
    state.draftFlow = event.target.value;
    state.draftFlowQueryId = state.project.active.queryId;
    return;
  }
  if (event.target.id === 'table-search') {
    state.project.ui.tableSearch = event.target.value;
    state.project.ui.tablePage = 0;
    clearTimeout(handleInput.tableTimer);
    handleInput.tableTimer = setTimeout(() => { persist(false); render(); requestAnimationFrame(() => document.querySelector('#table-search')?.focus()); }, 180);
  }
}

async function handleChange(event) {
  const target = event.target;
  if (target.matches('[data-overlay-change]')) {
    await updateOverlay(target);
    return;
  }
  const action = target.dataset.actionChange;
  if (action === 'select-query') {
    state.project.active.queryId = target.value;
    const query = getActiveQuery();
    state.project.active.sourceId = query?.sourceId ?? state.project.active.sourceId;
    state.draftFlow = null; state.draftFlowQueryId = null;
    await persist(false); render();
  } else if (action === 'report-dimension') {
    state.project.ui.selectedReportDimension = target.value; await persist(false); render();
  } else if (action === 'report-measure') {
    state.project.ui.selectedReportMeasure = target.value; await persist(false); render();
  } else if (target.dataset.setting) {
    await updateSetting(target);
  }
}

async function handleModalClick(event) {
  if (event.target.classList.contains('modal-backdrop') || event.target.closest('[data-modal-close]')) {
    closeModal(); return;
  }
  const button = event.target.closest('[data-modal-action]');
  if (!button) return;
  const action = button.dataset.modalAction;
  try {
    if (action === 'confirm-new-project') await confirmNewProject();
    else if (action === 'confirm-paste-source') await confirmPasteSource();
    else if (action === 'confirm-add-step') confirmAddStep();
    else if (action === 'confirm-add-calculated') await confirmAddCalculated();
    else if (action === 'confirm-add-overlay') await confirmAddOverlay();
    else if (action === 'confirm-import') await confirmSourceImport();
    else if (action === 'confirm-reset-sample') await resetSample();
    else if (action === 'cancel') closeModal();
  } catch (error) {
    console.error(error);
    toast('Unable to complete action', errorMessage(error), 'error');
  }
}

async function handleModalChange(event) {
  if (event.target.id === 'step-operation') {
    const table = getMaterializedTable(state.project);
    const template = operationTemplate(event.target.value, table.columns);
    const argumentsField = modalRoot.querySelector('#step-arguments');
    if (argumentsField) argumentsField.value = JSON.stringify(template.args, null, 2);
    return;
  }
  if (event.target.matches('[data-import-profile]')) {
    const field = event.target.dataset.importProfile;
    state.pendingImport.profile[field] = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    await parsePendingImport();
    renderModal();
  }
}

function handleKeyboard(event) {
  if (event.key === 'Escape' && state.modal) { closeModal(); return; }
  if (!(event.ctrlKey || event.metaKey)) return;
  const key = event.key.toLowerCase();
  if (key === 's') { event.preventDefault(); persist(true); }
  if (key === 'o') { event.preventDefault(); projectFileInput.click(); }
  if (key === 'r') { event.preventDefault(); if (state.project?.active.queryId) runRefresh(state.project.active.queryId); }
  if (/^[1-8]$/.test(key)) {
    event.preventDefault();
    state.project.active.view = navigation[Number(key) - 1].id;
    render();
  }
}

async function persist(showToast = false) {
  if (!state.project) return;
  state.project.updatedAt = new Date().toISOString();
  const result = await saveProjectLocal(state.project);
  if (showToast) {
    if (result.pendingRecovery) {
      toast('Recovery awaiting acceptance', 'Accept or discard the staged startup recovery before saving it as the current project.', 'warning');
    } else if (!result.persisted) {
      toast('Project kept for this session', 'Persistent local storage is unavailable. Export a portable project before closing to keep your work.', 'warning');
    } else {
      toast('Project saved', 'The current Flowbook was saved to local application storage.', 'success');
    }
  }
  return result;
}

async function runRefresh(queryId) {
  if (!queryId || state.busy) return;
  state.busy = true; render();
  const result = await refreshQuery(state.project, queryId, null, {});
  state.project = result.project;
  state.busy = false;
  state.draftFlow = null; state.draftFlowQueryId = null;
  await persist(false);
  render();
  if (result.ok) toast('Refresh complete', `${formatNumber(result.snapshot.rowCount, 0)} rows published as snapshot ${shortHash(result.snapshot.fingerprint)}.`, 'success');
  else toast('Refresh blocked', result.error, 'error');
}

async function runRefreshAll() {
  if (state.busy) return;
  state.busy = true; render();
  let project = state.project;
  let failures = 0;
  for (const query of project.queries) {
    const result = await refreshQuery(project, query.id, null, {});
    project = result.project;
    if (!result.ok) failures += 1;
  }
  state.project = project;
  state.busy = false;
  await persist(false); render();
  toast(failures ? 'Refresh all completed with issues' : 'All queries refreshed', failures ? `${failures} quer${failures === 1 ? 'y' : 'ies'} failed; last-good snapshots were preserved.` : `${project.queries.length} queries refreshed successfully.`, failures ? 'warning' : 'success');
}

async function beginSourceImport(file, mode, targetSourceId) {
  state.pendingImport = { file, mode, targetSourceId, profile: { skipRows: 0, hasHeader: true, delimiter: '', sheet: '' }, parsed: null, error: null, loading: true };
  openModal('import-source');
  await parsePendingImport();
  renderModal();
}

async function parsePendingImport() {
  const pending = state.pendingImport;
  if (!pending) return;
  pending.loading = true; pending.error = null;
  try {
    const profile = {
      skipRows: Number(pending.profile.skipRows ?? 0),
      hasHeader: pending.profile.hasHeader !== false && pending.profile.hasHeader !== 'false',
      delimiter: pending.profile.delimiter || undefined,
      sheet: pending.profile.sheet || undefined,
    };
    pending.parsed = await parseSourceFile(pending.file, profile);
    if (!pending.profile.sheet && pending.parsed.selectedSheet) pending.profile.sheet = pending.parsed.selectedSheet;
  } catch (error) {
    pending.error = errorMessage(error);
  } finally {
    pending.loading = false;
  }
}

async function confirmSourceImport() {
  const pending = state.pendingImport;
  if (!pending?.parsed || pending.error) return;
  const input = {
    name: modalValue('import-name') || pending.file.name.replace(/\.[^.]+$/, ''),
    fileName: pending.file.name,
    format: pending.parsed.format,
    rows: pending.parsed.rows,
    columns: pending.parsed.columns,
    profile: pending.parsed.profile,
  };
  state.busy = true;
  closeModal(false);
  render();
  if (pending.mode === 'replace') {
    const result = await replaceSourceVersion(state.project, pending.targetSourceId, input, {});
    state.project = result.project;
    if (!result.ok) {
      state.busy = false; await persist(false); render();
      toast('Source version rejected', result.error, 'error');
      return;
    }
    toast('Source refreshed', `${formatNumber(pending.parsed.rows.length, 0)} source rows were validated and published.`, 'success');
  } else {
    state.project = await addSourceToProject(state.project, input);
    const queryId = state.project.active.queryId;
    const result = await refreshQuery(state.project, queryId, null, { allowUnsafeKey: true });
    state.project = result.project;
    state.project.active.view = 'query';
    toast('Source imported', `${escapeForToast(input.name)} is ready for transformation.`, 'success');
  }
  state.pendingImport = null;
  state.busy = false;
  await persist(false); render();
}

async function addQueryForSource(sourceId) {
  const source = state.project.sources.find((item) => item.id === sourceId);
  if (!source) throw new Error('Source not found.');
  const query = createQuery(source);
  state.project.queries.push(query);
  state.project.active.queryId = query.id;
  state.project.active.sourceId = source.id;
  state.project.active.view = 'query';
  const result = await refreshQuery(state.project, query.id, null, { allowUnsafeKey: true });
  state.project = result.project;
  await persist(false); render();
  toast('Query created', `${query.name} was created from ${source.name}.`, 'success');
}

function removeFlowStep(index) {
  const query = getActiveQuery();
  if (!query) return;
  const draft = state.draftFlowQueryId === query.id && state.draftFlow !== null ? state.draftFlow : query.flowText;
  const parsed = parseFlow(draft);
  parsed.steps.splice(index, 1);
  state.draftFlow = formatFlow(parsed.sourceRef ?? query.sourceId, parsed.steps);
  state.draftFlowQueryId = query.id;
  render();
}

function formatCurrentFlow() {
  const query = getActiveQuery();
  if (!query) return;
  const draft = state.draftFlowQueryId === query.id && state.draftFlow !== null ? state.draftFlow : query.flowText;
  const parsed = parseFlow(draft);
  if (!parsed.valid) { toast('Cannot format Flow', 'Resolve syntax errors before formatting.', 'warning'); return; }
  state.draftFlow = formatFlow(parsed.sourceRef, parsed.steps);
  state.draftFlowQueryId = query.id;
  render();
}

async function applyCurrentQuery() {
  const query = getActiveQuery();
  if (!query) return;
  const editor = document.querySelector('#flow-editor');
  const draft = editor?.value ?? state.draftFlow ?? query.flowText;
  const parsed = parseFlow(draft);
  if (!parsed.valid) { toast('Flow query contains errors', parsed.diagnostics[0]?.message ?? 'Fix the syntax before applying.', 'error'); return; }
  query.flowText = formatFlow(parsed.sourceRef, parsed.steps);
  state.draftFlow = null; state.draftFlowQueryId = null;
  await runRefresh(query.id);
}

async function updateOverlay(target) {
  const query = getActiveQuery();
  if (!query) return;
  const rowKey = target.dataset.rowKey;
  const columnId = target.dataset.columnId;
  const definition = query.table.overlayColumns.find((column) => column.id === columnId);
  let value = target.type === 'checkbox' ? target.checked : target.value;
  if (definition?.type === 'number' && value !== '') value = Number(value);
  query.table.overlays = setOverlayValue(query.table.overlays, rowKey, columnId, value);
  await persist(false);
}

function changeTablePage(delta) {
  state.project.ui.tablePage = Math.max(0, Number(state.project.ui.tablePage ?? 0) + delta);
  persist(false); render();
}

function exportCurrent(format) {
  const table = getMaterializedTable(state.project);
  if (!table.snapshot) throw new Error('No materialized table is available.');
  const base = safeFilename(`${state.project.name}-${table.query.name}`, 'flowbook-export');
  if (format === 'csv') exportCsv(table.rows, table.columns, base, { safeMode: state.project.settings.safeCsvExport });
  else if (format === 'tsv') exportTsv(table.rows, table.columns, base, { safeMode: state.project.settings.safeCsvExport });
  else if (format === 'json') exportJson(table.rows.map(stripSystemColumns), base);
  else if (format === 'xlsx') exportXlsx(table.rows.map(stripSystemColumns), table.columns, base, { sheetName: table.query.name, title: state.project.name });
  toast(`${format.toUpperCase()} exported`, `${formatNumber(table.rows.length, 0)} rows were written from the current snapshot.`, 'success');
}

function exportOrphans() {
  const query = getActiveQuery();
  if (!query) return;
  exportJson(Object.entries(query.table.orphans ?? {}).map(([rowKey, values]) => ({ rowKey, values })), `${state.project.name}-${query.name}-orphans`);
  toast('Orphans exported', 'Retained manual values were downloaded for review.', 'success');
}

async function updateSetting(target) {
  const setting = target.dataset.setting;
  if (setting === 'project-name') state.project.name = target.value.trim() || 'Untitled Flowbook';
  else if (setting === 'refresh-date') state.project.settings.deterministicRefreshDate = target.value ? new Date(target.value).toISOString() : null;
  else if (setting === 'page-size') state.project.settings.pageSize = Number(target.value);
  else if (setting === 'snapshot-limit') state.project.settings.snapshotLimit = Number(target.value);
  await persist(false);
  render();
}

async function openProjectFile(file) {
  const text = await file.text();
  const project = parseProject(text);
  state.project = project;
  state.draftFlow = null; state.draftFlowQueryId = null;
  await persist(false); render();
  toast('Project opened', `${project.name} was loaded from ${file.name}.`, 'success');
}

function openModal(type, payload = null) {
  state.modal = type;
  state.modalPayload = payload;
  renderModal();
}

function closeModal(clearPending = true) {
  state.modal = null;
  state.modalPayload = null;
  modalRoot.innerHTML = '';
  if (clearPending && state.pendingImport) state.pendingImport = null;
}

function renderModal() {
  if (!state.modal) { modalRoot.innerHTML = ''; return; }
  let content;
  if (state.modal === 'new-project') content = modalNewProject();
  else if (state.modal === 'paste-source') content = modalPasteSource();
  else if (state.modal === 'add-step') content = modalAddStep();
  else if (state.modal === 'add-calculated') content = modalAddCalculated();
  else if (state.modal === 'add-overlay') content = modalAddOverlay();
  else if (state.modal === 'import-source') content = modalImportSource();
  else if (state.modal === 'confirm') content = modalConfirm(state.modalPayload);
  modalRoot.innerHTML = content ?? '';
  requestAnimationFrame(() => modalRoot.querySelector('input, textarea, select, button')?.focus());
}

function modalShell(title, body, footer, wide = false) {
  return `<div class="modal-backdrop"><section class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}"><header class="modal-header"><h2>${escapeHtml(title)}</h2><button class="modal-close" data-modal-close aria-label="Close">${icon('close', 17)}</button></header><div class="modal-body">${body}</div><footer class="modal-footer">${footer}</footer></section></div>`;
}

function modalNewProject() {
  return modalShell('Create a new Flowbook', `<div class="form-stack"><div class="form-group"><label for="new-project-name">Project name</label><input class="field" id="new-project-name" value="Untitled Flowbook" /></div><div class="inline-message info">${icon('info', 15)}<span>The current project remains in local storage. A new blank project receives a new stable project ID.</span></div></div>`, `<button class="button" data-modal-action="cancel">Cancel</button><button class="button primary" data-modal-action="confirm-new-project">Create project</button>`);
}

function modalPasteSource() {
  return modalShell('Paste tabular data', `<div class="form-stack"><div class="form-group"><label for="paste-source-name">Source name</label><input class="field" id="paste-source-name" value="Pasted source" /></div><div class="form-group"><label for="paste-source-data">CSV, TSV, or JSON</label><textarea class="textarea paste-box" id="paste-source-data" placeholder="invoice_id,vendor,amount\nINV-1,Example Co,1250.00"></textarea></div></div>`, `<button class="button" data-modal-action="cancel">Cancel</button><button class="button primary" data-modal-action="confirm-paste-source">Import data</button>`, true);
}

function modalAddStep() {
  const table = getMaterializedTable(state.project);
  const defaultOp = 'filter';
  const template = operationTemplate(defaultOp, table.columns);
  return modalShell('Add a query step', `<div class="form-stack"><div class="form-group"><label for="step-operation">Operation</label><select class="select" id="step-operation">${operationCatalog.map((item) => `<option value="${item.op}" ${item.op === defaultOp ? 'selected' : ''}>${escapeHtml(item.label)} — ${item.op}</option>`).join('')}</select></div><div class="form-group"><label for="step-arguments">Arguments as JSON array</label><textarea class="textarea mono" id="step-arguments">${escapeHtml(JSON.stringify(template.args, null, 2))}</textarea><span class="field-help">Examples: <span class="mono">["amount", "number"]</span> or <span class="mono">["open_amount", "[amount] - [paid]"]</span>.</span></div></div>`, `<button class="button" data-modal-action="cancel">Cancel</button><button class="button primary" data-modal-action="confirm-add-step">Add step</button>`);
}

function modalAddCalculated() {
  const table = getMaterializedTable(state.project);
  const suggestion = table.columns.find((column) => /amount/i.test(column)) ?? table.columns[0] ?? 'column';
  return modalShell('Add a calculated column', `<div class="form-stack"><div class="form-group"><label for="calculated-name">Column name</label><input class="field" id="calculated-name" value="calculated_value" /></div><div class="form-group"><label for="calculated-formula">Formula</label><textarea class="textarea mono" id="calculated-formula">[${escapeHtml(suggestion)}]</textarea><span class="field-help">Use structured references such as <span class="mono">[invoice_amount] - [amount_paid]</span>. Supported functions include IF, ROUND, DAYS, UPPER, COALESCE, and REFRESH_DATE.</span></div><div class="form-group"><label for="calculated-type">Display type</label><select class="select" id="calculated-type"><option value="number">Number</option><option value="text">Text</option><option value="date">Date</option><option value="boolean">Boolean</option></select></div></div>`, `<button class="button" data-modal-action="cancel">Cancel</button><button class="button primary" data-modal-action="confirm-add-calculated">Add and recalculate</button>`);
}

function modalAddOverlay() {
  const query = getActiveQuery();
  const key = query?.table.keyColumns?.join(' + ') || 'No stable key configured';
  return modalShell('Add a refresh-safe review field', `<div class="form-stack"><div class="form-group"><label for="overlay-name">Column name</label><input class="field" id="overlay-name" value="review_note" /></div><div class="form-group"><label for="overlay-type">Field type</label><select class="select" id="overlay-type"><option value="text">Text</option><option value="boolean">Checkbox</option><option value="number">Number</option></select></div><div class="inline-message ${query?.table.keyColumns?.length ? 'success' : 'warning'}">${icon(query?.table.keyColumns?.length ? 'check' : 'warning', 15)}<span>Current row identity: <strong>${escapeHtml(key)}</strong>. Overlay values are stored by key, never by visible row position.</span></div></div>`, `<button class="button" data-modal-action="cancel">Cancel</button><button class="button primary" data-modal-action="confirm-add-overlay" ${query?.table.keyColumns?.length ? '' : 'disabled'}>Add review field</button>`);
}

function modalImportSource() {
  const pending = state.pendingImport;
  if (!pending) return '';
  const parsed = pending.parsed;
  const preview = parsed ? renderDataGrid(parsed.rows.slice(0, 12), parsed.columns, { preview: true }) : '';
  return modalShell(pending.mode === 'replace' ? 'Refresh source from a new file' : 'Import source', `<div class="form-stack"><div class="form-grid"><div class="form-group"><label for="import-name">Source name</label><input class="field" id="import-name" value="${escapeHtml((pending.mode === 'replace' ? state.project.sources.find((source) => source.id === pending.targetSourceId)?.name : pending.file.name.replace(/\.[^.]+$/, '')) ?? 'Imported source')}" /></div><div class="form-group"><label>File</label><input class="field" value="${escapeHtml(pending.file.name)}" disabled /></div><div class="form-group"><label for="import-skip-rows">Skip rows before header</label><input class="field" id="import-skip-rows" type="number" min="0" value="${pending.profile.skipRows ?? 0}" data-import-profile="skipRows" /></div>${parsed?.sheets?.length ? `<div class="form-group"><label for="import-sheet">Worksheet</label><select class="select" id="import-sheet" data-import-profile="sheet">${parsed.sheets.map((sheet) => `<option value="${escapeHtml(sheet)}" ${sheet === pending.profile.sheet ? 'selected' : ''}>${escapeHtml(sheet)}</option>`).join('')}</select></div>` : `<div class="form-group"><label for="import-delimiter">Delimiter override</label><select class="select" id="import-delimiter" data-import-profile="delimiter"><option value="">Auto detect</option><option value="," ${pending.profile.delimiter === ',' ? 'selected' : ''}>Comma</option><option value="\t" ${pending.profile.delimiter === '\t' ? 'selected' : ''}>Tab</option><option value=";" ${pending.profile.delimiter === ';' ? 'selected' : ''}>Semicolon</option><option value="|" ${pending.profile.delimiter === '|' ? 'selected' : ''}>Pipe</option></select></div>`}</div>${pending.loading ? `<div class="skeleton" style="height:220px"></div>` : pending.error ? `<div class="inline-message error">${icon('error', 15)}<span>${escapeHtml(pending.error)}</span></div>` : `<div class="inline-message success">${icon('check', 15)}<span>${formatNumber(parsed.rows.length, 0)} rows and ${parsed.columns.length} columns parsed successfully.</span></div><div class="data-grid-wrap" style="max-height:310px">${preview}</div>`}</div>`, `<button class="button" data-modal-action="cancel">Cancel</button><button class="button primary" data-modal-action="confirm-import" ${pending.loading || pending.error || !parsed ? 'disabled' : ''}>${pending.mode === 'replace' ? 'Validate and refresh' : 'Import source'}</button>`, true);
}

function modalConfirm(payload = {}) {
  return modalShell(payload.title ?? 'Confirm action', `<div class="inline-message ${payload.danger ? 'error' : 'warning'}">${icon(payload.danger ? 'warning' : 'info', 16)}<span>${escapeHtml(payload.message ?? 'Continue?')}</span></div>`, `<button class="button" data-modal-action="cancel">Cancel</button><button class="button ${payload.danger ? 'danger' : 'primary'}" data-modal-action="${payload.confirmAction ?? 'cancel'}">Confirm</button>`);
}

async function confirmNewProject() {
  const name = modalValue('new-project-name').trim() || 'Untitled Flowbook';
  state.project = createEmptyProject(name);
  state.draftFlow = null; state.draftFlowQueryId = null;
  closeModal(); await persist(false); render();
  toast('Project created', `${name} is ready for a data source.`, 'success');
}

async function confirmPasteSource() {
  const name = modalValue('paste-source-name').trim() || 'Pasted source';
  const parsed = parsePastedTable(modalValue('paste-source-data'));
  if (!parsed.rows.length) throw new Error('No rows were found in the pasted data.');
  state.project = await addSourceToProject(state.project, { ...parsed, name });
  const result = await refreshQuery(state.project, state.project.active.queryId, null, { allowUnsafeKey: true });
  state.project = result.project;
  state.project.active.view = 'query';
  closeModal(); await persist(false); render();
  toast('Pasted data imported', `${formatNumber(parsed.rows.length, 0)} rows are ready for transformation.`, 'success');
}

function confirmAddStep() {
  const query = getActiveQuery();
  if (!query) return;
  const op = modalValue('step-operation');
  let args;
  try { args = JSON.parse(modalValue('step-arguments')); } catch { throw new Error('Step arguments must be a valid JSON array.'); }
  if (!Array.isArray(args)) throw new Error('Step arguments must be a JSON array.');
  const draft = state.draftFlowQueryId === query.id && state.draftFlow !== null ? state.draftFlow : query.flowText;
  const parsed = parseFlow(draft);
  parsed.steps.push({ id: `${op}_${Date.now()}`, op, args });
  state.draftFlow = formatFlow(parsed.sourceRef ?? query.sourceId, parsed.steps);
  state.draftFlowQueryId = query.id;
  closeModal(); render();
}

async function confirmAddCalculated() {
  const query = getActiveQuery();
  if (!query) throw new Error('No active query.');
  const name = modalValue('calculated-name').trim();
  const formula = modalValue('calculated-formula').trim();
  const type = modalValue('calculated-type');
  if (!name || !formula) throw new Error('Column name and formula are required.');
  if (getMaterializedTable(state.project).columns.includes(name)) throw new Error(`A column named ${name} already exists.`);
  query.table.calculatedColumns.push({ id: `calc_${crypto.randomUUID?.() ?? Date.now()}`, name, formula, type });
  closeModal();
  const result = await recalculateQuery(state.project, query.id, { allowUnsafeKey: true });
  state.project = result.project;
  state.project.active.view = 'table';
  await persist(false); render();
  toast(result.ok ? 'Calculated column added' : 'Calculation could not be published', result.ok ? `${name} was evaluated for ${formatNumber(result.snapshot.rowCount, 0)} rows.` : result.error, result.ok ? 'success' : 'error');
}

async function confirmAddOverlay() {
  const query = getActiveQuery();
  if (!query) throw new Error('No active query.');
  const name = modalValue('overlay-name').trim();
  const type = modalValue('overlay-type');
  if (!name) throw new Error('Review field name is required.');
  if (getMaterializedTable(state.project).columns.includes(name)) throw new Error(`A column named ${name} already exists.`);
  query.table.overlayColumns.push({ id: `overlay_${crypto.randomUUID?.() ?? Date.now()}`, name, type, defaultValue: type === 'boolean' ? false : null });
  closeModal(); state.project.active.view = 'table';
  await persist(false); render();
  toast('Review field added', `${name} will remain attached to stable row keys across refreshes.`, 'success');
}

async function resetSample() {
  state.project = await createSampleProject();
  state.draftFlow = null; state.draftFlowQueryId = null;
  closeModal(); await persist(false); render();
  toast('Sample restored', 'A fresh accounts payable review project was loaded.', 'success');
}

function getActiveSource() {
  return state.project.sources.find((source) => source.id === state.project.active.sourceId) ?? state.project.sources[0] ?? null;
}

function getActiveQuery() {
  return state.project.queries.find((query) => query.id === state.project.active.queryId) ?? state.project.queries[0] ?? null;
}

function findNumericColumns(rows, columns) {
  return columns.filter((column) => {
    const values = rows.slice(0, 500).map((row) => row[column]).filter((value) => value !== null && value !== undefined && value !== '');
    return values.length > 0 && values.filter((value) => Number.isFinite(Number(value))).length / values.length >= .8;
  });
}

function findTextColumns(rows, columns) {
  const numeric = new Set(findNumericColumns(rows, columns));
  return columns.filter((column) => !numeric.has(column) && !column.startsWith('__'));
}

function sumColumn(rows, column) {
  return rows.reduce((sum, row) => {
    const value = Number(row[column]);
    return sum + (Number.isFinite(value) ? value : 0);
  }, 0);
}

function aggregate(rows, dimension, measure) {
  if (!dimension) return [];
  const groups = new Map();
  for (const row of rows) {
    const label = String(row[dimension] ?? '(blank)');
    const value = measure ? Number(row[measure]) : 1;
    groups.set(label, (groups.get(label) ?? 0) + (Number.isFinite(value) ? value : 0));
  }
  return [...groups.entries()].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value);
}

function filterRows(rows, columns, search) {
  const needle = String(search ?? '').trim().toLowerCase();
  if (!needle) return rows;
  return rows.filter((row) => columns.some((column) => String(row[column] ?? '').toLowerCase().includes(needle)));
}

function stripSystemColumns(row) {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith('__')));
}

function shortHash(value) { return value ? String(value).replace(/^[^_]+_/, '').slice(0, 10) : '—'; }
function titleCase(value) { return String(value ?? '').replaceAll('_', ' ').replace(/\b\w/g, (char) => char.toUpperCase()); }
function formatDate(value) { if (!value) return '—'; const date = new Date(value); return Number.isNaN(date.valueOf()) ? String(value) : new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' }).format(date); }
function formatDateTime(value) { if (!value) return '—'; const date = new Date(value); return Number.isNaN(date.valueOf()) ? String(value) : new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date); }
function relativeTime(value) { if (!value) return 'never'; const delta = Date.now() - new Date(value).valueOf(); const abs = Math.abs(delta); if (abs < 60_000) return 'just now'; if (abs < 3_600_000) return `${Math.round(abs / 60_000)}m ago`; if (abs < 86_400_000) return `${Math.round(abs / 3_600_000)}h ago`; return `${Math.round(abs / 86_400_000)}d ago`; }
function toLocalInputDate(value) { const date = new Date(value); const offset = date.getTimezoneOffset() * 60_000; return new Date(date.valueOf() - offset).toISOString().slice(0, 16); }
function errorMessage(error) { return error instanceof Error ? error.message : String(error); }
function modalValue(id) { return modalRoot.querySelector(`#${id}`)?.value ?? ''; }
function escapeForToast(value) { return String(value).replace(/[<>]/g, ''); }

function toast(title, message, kind = 'info') {
  const item = document.createElement('div');
  item.className = `toast ${kind}`;
  const iconName = kind === 'success' ? 'check' : kind === 'error' ? 'error' : kind === 'warning' ? 'warning' : 'info';
  item.innerHTML = `${icon(iconName, 18)}<div><strong>${escapeHtml(title)}</strong><span>${escapeHtml(message)}</span></div><button aria-label="Dismiss">${icon('close', 13)}</button>`;
  item.querySelector('button').addEventListener('click', () => item.remove());
  toastRoot.append(item);
  setTimeout(() => item.remove(), kind === 'error' ? 8000 : 4800);
}
