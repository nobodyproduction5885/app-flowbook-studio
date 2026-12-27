import { createNativeDurableCatalogAdapter } from './core/native-durable-catalog.js';
import { createNativeAutoRefreshController } from './core/native-auto-refresh.js';
import { createNativeSourceLinkStore } from './core/native-source-links.js';
import { loadProjectLocal, loadRecentProject, saveProjectLocal } from './core/storage.js';
import { parseProject, replaceSourceVersion } from './core/workbook.js';
import { escapeHtml, formatNumber } from './core/utils.js';

const moduleState = {
  routing: false,
  browserFallbackDispatching: false,
};

const adapter = createNativeDurableCatalogAdapter();
const links = createNativeSourceLinkStore();
const controller = createNativeAutoRefreshController({
  adapter,
  links,
  publishCandidate: (project, sourceId, sourceInput) => replaceSourceVersion(
    project,
    sourceId,
    sourceInput,
    { allowUnsafeKey: false },
  ),
  loadProject: loadProjectLocal,
  saveProject: (project) => saveProjectLocal(project, {
    reason: 'native-auto-refresh',
  }),
});

document.addEventListener('click', handleRefreshClick, true);
document.addEventListener('keydown', handleRefreshKeydown, true);

function handleRefreshClick(event) {
  if (moduleState.browserFallbackDispatching) return;
  const target = event.target instanceof Element
    ? event.target.closest('[data-action="refresh-active"]')
    : null;
  if (!target || target.disabled || !shouldAttemptNativeRouting()) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (moduleState.routing) return;
  void routeOrdinaryRefresh(target);
}

function handleRefreshKeydown(event) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'r') return;
  if (!shouldAttemptNativeRouting()) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (moduleState.routing) return;
  void routeOrdinaryRefresh(null);
}

function shouldAttemptNativeRouting() {
  try {
    return links.list().length > 0;
  } catch {
    // Let the controller convert corrupt machine-local link state into an
    // explicit browser-authoritative fallback instead of blocking refresh.
    return true;
  }
}

async function routeOrdinaryRefresh(originalTarget) {
  moduleState.routing = true;
  setRefreshButtonsBusy(true);
  let restoreBusyState = true;
  try {
    const project = await currentProject();
    const outcome = await controller.route({
      project,
      queryId: project?.active?.queryId,
    });

    if (outcome.route === 'browser') {
      if (outcome.fallbackReason) {
        showToast('Browser refresh fallback', outcome.fallbackReason, 'info');
      }
      moduleState.routing = false;
      setRefreshButtonsBusy(false);
      restoreBusyState = false;
      dispatchBrowserRefresh(originalTarget);
      return;
    }

    if (!outcome.ok) {
      showToast('Native refresh blocked', outcome.error, 'error');
      return;
    }

    const rows = formatNumber(outcome.rowsRead, 0);
    const queries = formatNumber(outcome.dependentQueryCount, 0);
    if (outcome.linkSummarySaved) {
      showToast(
        'Native refresh published',
        `${rows} rows refreshed ${queries} dependent quer${outcome.dependentQueryCount === 1 ? 'y' : 'ies'} transactionally.`,
        'success',
      );
    } else {
      showToast(
        'Native refresh published with a local-link warning',
        `${rows} rows were published, but the machine-local link summary could not be updated: ${outcome.warning}`,
        'warning',
      );
    }
    restoreBusyState = false;
    setTimeout(() => location.reload(), 180);
  } catch (error) {
    console.error(error);
    showToast(
      'Browser refresh fallback',
      'Automatic native routing was unavailable; the established browser refresh will be used.',
      'warning',
    );
    moduleState.routing = false;
    setRefreshButtonsBusy(false);
    restoreBusyState = false;
    dispatchBrowserRefresh(originalTarget);
  } finally {
    if (restoreBusyState) {
      moduleState.routing = false;
      setRefreshButtonsBusy(false);
    }
  }
}

function dispatchBrowserRefresh(originalTarget) {
  const target = originalTarget?.isConnected
    ? originalTarget
    : document.querySelector('.topbar [data-action="refresh-active"]');
  if (!target) {
    showToast('Refresh unavailable', 'The browser refresh control is not available in the current view.', 'error');
    return;
  }
  moduleState.browserFallbackDispatching = true;
  try {
    target.click();
  } finally {
    moduleState.browserFallbackDispatching = false;
  }
}

function setRefreshButtonsBusy(busy) {
  for (const button of document.querySelectorAll('[data-action="refresh-active"]')) {
    if (busy) {
      button.dataset.nativeAutoRefreshWasDisabled = button.disabled ? 'true' : 'false';
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
    } else {
      button.disabled = button.dataset.nativeAutoRefreshWasDisabled === 'true';
      delete button.dataset.nativeAutoRefreshWasDisabled;
      button.removeAttribute('aria-busy');
    }
  }
}

async function currentProject() {
  const project = await loadRecentProject();
  return project ? parseProject(JSON.stringify(project)) : null;
}

function showToast(title, message, severity = 'info') {
  const root = document.querySelector('#toast-root') ?? document.body;
  const toast = document.createElement('div');
  toast.className = `native-auto-refresh-toast ${severity}`;
  toast.innerHTML = `<strong>${escapeHtml(title)}</strong><span>${escapeHtml(message)}</span>`;
  root.append(toast);
  setTimeout(() => toast.remove(), 6500);
}

if (!document.querySelector('#native-auto-refresh-styles')) {
  const style = document.createElement('style');
  style.id = 'native-auto-refresh-styles';
  style.textContent = `
    .native-auto-refresh-toast { display:grid; gap:3px; min-width:280px; max-width:440px; padding:12px 14px; border-radius:8px; background:#12333b; color:#fff; box-shadow:0 10px 30px rgba(0,0,0,.18); margin-top:8px; }
    .native-auto-refresh-toast span { font-size:11px; opacity:.86; }
    .native-auto-refresh-toast.error { background:#7d2929; }
    .native-auto-refresh-toast.success { background:#1d614b; }
    .native-auto-refresh-toast.warning { background:#6b4b12; }
  `;
  document.head.append(style);
}
