import { createTableExecutionAdapter } from './core/execution-adapter.js';
import {
  EXECUTION_PREFERENCES,
  MAX_EXECUTION_SEARCH_LENGTH,
  discoverExecutionCapabilities,
  selectExecutionMode,
} from './core/execution-engine.js';
import { getRecentProjectId, loadProjectLocal } from './core/storage.js';
import {
  attachNativeTablePanel,
  ensureNativeTableStyles,
  injectNativeSettingsPanel,
  renderNativeSettingsStatus,
  renderNativeTablePanel,
  resolveNativeTableWorkspace,
  restoreLegacyTable,
  setTableModeIndicator,
  showNativeLegacyNotice,
} from './core/native-table-dom.js';
import {
  NATIVE_TABLE_PREFERENCES,
  buildNativeTableContext,
  clampNativePageSize,
  nativeTableCapabilityReason,
  normalizeNativeOverlayInputValue,
  reattachNativePageRowKeys,
  readNativeTablePreference,
  writeNativeTablePreference,
} from './core/native-table-view.js';

const SEARCH_DEBOUNCE_MS = 180;
const runtime = {
  started: false,
  observer: null,
  scheduled: false,
  generation: 0,
  requestGeneration: 0,
  adapter: null,
  context: null,
  contextKey: null,
  panel: null,
  workspace: null,
  legacyPanel: null,
  legacySearch: null,
  capabilitiesPromise: null,
  page: { offset: 0, limit: 50, search: '', sort: null },
  result: null,
  error: null,
  busy: false,
  searchTimer: null,
};

export function startNativeTableIntegration() {
  if (runtime.started || typeof document === 'undefined') return;
  runtime.started = true;
  ensureNativeTableStyles();
  document.addEventListener('change', handleDocumentChange);
  document.addEventListener('input', handleDocumentInput);
  document.addEventListener('click', handleDocumentClick);
  globalThis.addEventListener?.('pagehide', () => { void deactivateTableIntegration(); });
  const app = document.querySelector('#app');
  if (app) {
    runtime.observer = new MutationObserver(scheduleEnhancement);
    runtime.observer.observe(app, { childList: true, subtree: true });
  }
  scheduleEnhancement();
}

function scheduleEnhancement() {
  if (runtime.scheduled) return;
  runtime.scheduled = true;
  queueMicrotask(async () => {
    runtime.scheduled = false;
    try {
      await enhanceCurrentView();
    } catch (error) {
      console.error('Native table integration failed', error);
      const workspace = document.querySelector('.table-workspace');
      await deactivateTableIntegration(workspace);
      if (workspace?.isConnected) showNativeLegacyNotice(workspace, errorMessage(error));
    }
  });
}

async function enhanceCurrentView() {
  const settingsGrid = document.querySelector('.settings-grid');
  if (settingsGrid) {
    injectNativeSettingsPanel(
      settingsGrid,
      readNativeTablePreference(),
      updateSettingsCapabilityStatus,
    );
  }

  const workspace = document.querySelector('.table-workspace');
  if (!workspace) {
    await deactivateTableIntegration();
    return;
  }

  if (readNativeTablePreference() !== NATIVE_TABLE_PREFERENCES.NATIVE) {
    await deactivateTableIntegration(workspace);
    setTableModeIndicator(workspace, 'Browser authoritative', 'blue');
    return;
  }

  if (workspace.querySelector('[data-native-table-panel], [data-native-table-notice]')) return;
  if (workspace.dataset.nativeTableActivating === 'true') return;
  setTableModeIndicator(workspace, 'Native DuckDB · starting', 'success');
  workspace.dataset.nativeTableActivating = 'true';
  try {
    await activateNativeTable(workspace);
  } finally {
    delete workspace.dataset.nativeTableActivating;
  }
}

async function updateSettingsCapabilityStatus() {
  try {
    renderNativeSettingsStatus(await nativeCapabilities());
  } catch (error) {
    renderNativeSettingsStatus(null, errorMessage(error));
  }
}

async function activateNativeTable(workspace) {
  const generation = ++runtime.generation;
  await deactivateTableIntegration(workspace, { preserveGeneration: true });
  if (generation !== runtime.generation) return;

  const projectId = getRecentProjectId();
  const project = projectId ? await loadProjectLocal(projectId) : null;
  if (generation !== runtime.generation || !workspace.isConnected) return;
  if (!project) {
    showNativeLegacyNotice(workspace, 'The current project could not be loaded for experimental native execution.');
    return;
  }

  const context = await buildNativeTableContext(project);
  if (generation !== runtime.generation || !workspace.isConnected) return;
  if (!context) return;
  if (context.ineligibilityReason) {
    showNativeLegacyNotice(workspace, context.ineligibilityReason);
    return;
  }

  let capabilities;
  try {
    capabilities = await nativeCapabilities();
    const capabilityReason = nativeTableCapabilityReason(capabilities);
    if (capabilityReason) {
      showNativeLegacyNotice(workspace, capabilityReason);
      return;
    }
    selectExecutionMode(capabilities, EXECUTION_PREFERENCES.NATIVE);
  } catch (error) {
    showNativeLegacyNotice(workspace, errorMessage(error));
    return;
  }
  if (generation !== runtime.generation || !workspace.isConnected) return;

  const workspaceParts = resolveNativeTableWorkspace(workspace);
  if (!workspaceParts) {
    showNativeLegacyNotice(workspace, 'The established Table workspace could not be identified safely.');
    return;
  }

  let adapter;
  try {
    adapter = createTableExecutionAdapter({
      preference: EXECUTION_PREFERENCES.NATIVE,
      capabilities,
      tableId: context.tableId,
      fingerprint: context.fingerprint,
      rows: context.rows,
      columns: context.columns,
      snapshotColumns: context.snapshotColumns,
      overlayColumns: context.overlayColumns,
      columnTypes: context.columnTypes,
    });
  } catch (error) {
    showNativeLegacyNotice(workspace, errorMessage(error));
    return;
  }

  runtime.adapter = adapter;
  runtime.context = context;
  runtime.contextKey = `${context.projectId}:${context.queryId}:${context.fingerprint}`;
  runtime.workspace = workspace;
  runtime.page = {
    offset: 0,
    limit: clampNativePageSize(project.settings?.pageSize),
    search: '',
    sort: null,
  };
  runtime.result = null;
  runtime.error = null;
  runtime.legacyPanel = workspaceParts.legacyPanel;
  runtime.legacySearch = workspaceParts.legacySearch;
  runtime.panel = attachNativeTablePanel(workspaceParts, runtime.contextKey);
  renderPanel();
  await requestNativePage();
}

async function deactivateTableIntegration(workspace = runtime.workspace, options = {}) {
  if (!options.preserveGeneration) runtime.generation += 1;
  runtime.requestGeneration += 1;
  clearTimeout(runtime.searchTimer);
  runtime.searchTimer = null;
  const adapter = runtime.adapter;
  runtime.adapter = null;
  if (adapter) {
    try { await adapter.dispose(); } catch (error) { console.warn('Unable to release native table cache', error); }
  }
  restoreLegacyTable(workspace, runtime.panel, runtime.legacyPanel, runtime.legacySearch);
  runtime.context = null;
  runtime.contextKey = null;
  runtime.panel = null;
  runtime.workspace = null;
  runtime.legacyPanel = null;
  runtime.legacySearch = null;
  runtime.result = null;
  runtime.error = null;
  runtime.busy = false;
}

async function requestNativePage() {
  if (!runtime.adapter || !runtime.context || !runtime.panel) return;
  const requestGeneration = ++runtime.requestGeneration;
  runtime.busy = true;
  runtime.error = null;
  renderPanel();
  try {
    let result = withAuthoritativeRowKeys(await runtime.adapter.page(runtime.page));
    if (requestGeneration !== runtime.requestGeneration) return;
    if (result.totalRows > 0 && result.offset >= result.totalRows) {
      runtime.page.offset = Math.floor((result.totalRows - 1) / result.limit) * result.limit;
      result = withAuthoritativeRowKeys(await runtime.adapter.page(runtime.page));
      if (requestGeneration !== runtime.requestGeneration) return;
    }
    runtime.result = result;
  } catch (error) {
    if (requestGeneration !== runtime.requestGeneration) return;
    const workspace = runtime.workspace;
    const message = errorMessage(error);
    await deactivateTableIntegration(workspace);
    if (workspace?.isConnected) showNativeLegacyNotice(workspace, message);
    return;
  } finally {
    if (requestGeneration === runtime.requestGeneration) {
      runtime.busy = false;
      renderPanel();
    }
  }
}

function withAuthoritativeRowKeys(result) {
  if (!runtime.context?.overlayColumns?.length) return result;
  return {
    ...result,
    rows: reattachNativePageRowKeys(
      result.rows,
      runtime.context.rows,
      runtime.context.query?.table?.keyColumns,
    ),
  };
}

function renderPanel() {
  renderNativeTablePanel(runtime.panel, {
    workspace: runtime.workspace,
    context: runtime.context,
    page: runtime.page,
    result: runtime.result,
    error: runtime.error,
    busy: runtime.busy,
  });
}

async function handleDocumentChange(event) {
  const target = event.target;
  if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;
  if (target.id === 'native-execution-preference') {
    writeNativeTablePreference(target.value);
    await deactivateTableIntegration();
    runtime.capabilitiesPromise = null;
    scheduleEnhancement();
    updateSettingsCapabilityStatus();
    return;
  }
  if (!runtime.adapter || !runtime.panel?.isConnected) return;
  if (target.id === 'native-table-sort-column') {
    runtime.page.sort = target.value
      ? { column: target.value, direction: runtime.page.sort?.direction ?? 'asc' }
      : null;
    runtime.page.offset = 0;
    await requestNativePage();
  } else if (target.id === 'native-table-sort-direction') {
    if (runtime.page.sort) {
      runtime.page.sort = {
        ...runtime.page.sort,
        direction: target.value === 'desc' ? 'desc' : 'asc',
      };
    }
    runtime.page.offset = 0;
    await requestNativePage();
  } else if (target.id === 'native-table-page-size') {
    runtime.page.limit = clampNativePageSize(target.value);
    runtime.page.offset = 0;
    await requestNativePage();
  } else if (target.matches('[data-overlay-change]')) {
    await updateCurrentOverlay(target);
  }
}

function handleDocumentInput(event) {
  const target = event.target;
  if (!(target instanceof HTMLInputElement) || target.id !== 'native-table-search') return;
  const boundedSearch = target.value.slice(0, MAX_EXECUTION_SEARCH_LENGTH);
  if (target.value !== boundedSearch) target.value = boundedSearch;
  runtime.page.search = boundedSearch;
  runtime.page.offset = 0;
  clearTimeout(runtime.searchTimer);
  runtime.searchTimer = setTimeout(requestNativePage, SEARCH_DEBOUNCE_MS);
}

async function handleDocumentClick(event) {
  const button = event.target instanceof Element
    ? event.target.closest('[data-native-action]')
    : null;
  if (!button || !runtime.adapter) return;
  const action = button.dataset.nativeAction;
  if (action === 'previous-page') {
    runtime.page.offset = Math.max(0, runtime.page.offset - runtime.page.limit);
    await requestNativePage();
  } else if (action === 'next-page') {
    runtime.page.offset += runtime.page.limit;
    await requestNativePage();
  } else if (action === 'retry') {
    await requestNativePage();
  }
}

async function updateCurrentOverlay(target) {
  const context = runtime.context;
  if (!context || !runtime.adapter) return;
  const definition = context.overlayColumns.find((column) => column.id === target.dataset.columnId);
  const rowKey = target.dataset.rowKey;
  if (!definition || !rowKey) return;
  const value = normalizeNativeOverlayInputValue(
    definition,
    target.value,
    target instanceof HTMLInputElement && target.type === 'checkbox' ? target.checked : false,
  );
  context.rows = context.rows.map((row) => (
    row.__row_key === rowKey ? { ...row, [definition.name]: value } : row
  ));
  await runtime.adapter.replaceTable({ rows: context.rows });
  if (runtime.page.search || runtime.page.sort?.column === definition.name) {
    await requestNativePage();
  }
}

async function nativeCapabilities() {
  if (!runtime.capabilitiesPromise) {
    runtime.capabilitiesPromise = discoverExecutionCapabilities();
  }
  return runtime.capabilitiesPromise;
}

function structuredError(error) {
  return {
    code: String(error?.code ?? 'native_table_integration_failed'),
    message: errorMessage(error),
  };
}

function errorMessage(error) {
  if (typeof error?.message === 'string') return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}

if (typeof document !== 'undefined') startNativeTableIntegration();
