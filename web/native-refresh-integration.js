import { createNativeDurableCatalogAdapter } from './core/native-durable-catalog.js';
import {
  createNativeSourceLinkStore,
  reconcileNativeSourceLink,
} from './core/native-source-links.js';
import {
  MAX_NATIVE_REFRESH_PUBLICATION_ROWS,
  createCoalescedAsyncScheduler,
  evaluateNativeRefreshEligibility,
  formatNativeRefreshError,
  persistPublishedNativeRefresh,
  runTransactionalNativeRefresh,
} from './core/native-refresh-bridge.js';
import { loadProjectLocal, loadRecentProject, saveProjectLocal } from './core/storage.js';
import { parseProject, replaceSourceVersion } from './core/workbook.js';
import { escapeHtml, formatNumber } from './core/utils.js';

const ACTIONS = new Set([
  'native-refresh-bind',
  'native-refresh-rebind',
  'native-refresh-run',
  'native-refresh-forget',
]);

const moduleState = {
  busySourceId: null,
  statusPromise: null,
};

const adapter = createNativeDurableCatalogAdapter();
const links = createNativeSourceLinkStore();
const scheduleEnhance = createCoalescedAsyncScheduler(enhanceSourcesView, {
  onError(error) {
    console.error(error);
    renderIntegrationFailure(formatNativeRefreshError(error));
  },
});

installStyles();
document.addEventListener('click', handleClick, true);
new MutationObserver(scheduleEnhance).observe(document.documentElement, { childList: true, subtree: true });
scheduleEnhance();

async function enhanceSourcesView() {
  const heading = findPageHeading('Get Data');
  if (!heading) return;
  const project = await currentProject();
  if (!project) return;
  links.pruneProject(project.id, project.sources.map((source) => source.id));

  const sourceId = activeSourceId(project);
  const source = project.sources.find((item) => item.id === sourceId) ?? null;
  const container = document.querySelector('.source-detail .panel .panel-body');
  if (!source || !container) return;

  const existing = container.querySelector('#native-refresh-source-panel');
  const busy = String(moduleState.busySourceId === source.id);
  if (existing?.dataset.sourceId === source.id && existing.dataset.busy === busy) return;
  existing?.remove();

  const eligibility = evaluateNativeRefreshEligibility(source);
  const status = await catalogStatus();
  const link = links.get(project.id, source.id);
  const reconciliation = reconcileNativeSourceLink(link, status);
  const panel = document.createElement('section');
  panel.id = 'native-refresh-source-panel';
  panel.className = 'native-refresh-panel';
  panel.dataset.sourceId = source.id;
  panel.dataset.busy = busy;
  panel.innerHTML = renderPanel({ project, source, eligibility, status, reconciliation });
  container.querySelector('.source-summary')?.insertAdjacentElement('afterend', panel);
  if (!panel.isConnected) container.prepend(panel);
}

async function handleClick(event) {
  const target = event.target instanceof Element
    ? event.target.closest('[data-native-refresh-action]')
    : null;
  const action = target?.dataset.nativeRefreshAction;
  if (!action || !ACTIONS.has(action)) return;
  event.preventDefault();
  event.stopPropagation();

  const sourceId = target.dataset.sourceId;
  if (!sourceId || moduleState.busySourceId) return;
  try {
    moduleState.busySourceId = sourceId;
    scheduleEnhance();
    if (action === 'native-refresh-bind' || action === 'native-refresh-rebind') {
      await bindSource(sourceId);
    } else if (action === 'native-refresh-run') {
      await refreshSource(sourceId);
    } else if (action === 'native-refresh-forget') {
      await forgetSource(sourceId);
    }
  } catch (error) {
    console.error(error);
    showToast('Native refresh action failed', formatNativeRefreshError(error), 'error');
  } finally {
    moduleState.busySourceId = null;
    moduleState.statusPromise = null;
    document.querySelector('#native-refresh-source-panel')?.remove();
    scheduleEnhance();
  }
}

async function bindSource(sourceId) {
  const project = await currentProject();
  const source = project?.sources.find((item) => item.id === sourceId);
  if (!project || !source) throw new Error('The selected project source is unavailable.');
  const eligibility = evaluateNativeRefreshEligibility(source);
  if (!eligibility.eligible) throw new Error(eligibility.reason);
  const binding = await adapter.bind();
  if (!binding) {
    showToast('Native binding canceled', 'No machine-local source link was changed.', 'info');
    return;
  }
  const prior = links.get(project.id, source.id);
  links.set({
    projectId: project.id,
    sourceId: source.id,
    bindingId: binding.bindingId,
    fileName: binding.fileName,
    linkedAt: new Date().toISOString(),
    lastRefresh: prior?.bindingId === binding.bindingId ? prior.lastRefresh : null,
  });
  showToast(
    prior ? 'Native source rebound' : 'Native source linked',
    `${binding.fileName} is linked only on this machine. Portable project content was not changed.`,
    'success',
  );
}

async function refreshSource(sourceId) {
  const project = await currentProject();
  const source = project?.sources.find((item) => item.id === sourceId);
  if (!project || !source) throw new Error('The selected project source is unavailable.');
  const link = links.get(project.id, source.id);
  if (!link) throw new Error('Bind this source to a local CSV file before native refresh.');

  const result = await runTransactionalNativeRefresh({
    project,
    sourceId,
    bindingId: link.bindingId,
    adapter,
    publishCandidate: (inputProject, inputSourceId, sourceInput) => replaceSourceVersion(
      inputProject,
      inputSourceId,
      sourceInput,
      { allowUnsafeKey: false },
    ),
  });
  if (!result.ok) {
    const diagnostic = result.diagnostics?.find((item) => item.severity === 'error')?.message;
    throw new Error(diagnostic || result.error || 'The native refresh candidate failed publication.');
  }

  const persistence = await persistPublishedNativeRefresh({
    originalProject: project,
    project: result.project,
    loadProject: loadProjectLocal,
    saveProject: (publishedProject) => saveProjectLocal(publishedProject, {
      reason: 'native-bound-source-refresh',
    }),
    updateLink: () => links.set({
      ...link,
      fileName: result.snapshot.fileName,
      linkedAt: link.linkedAt,
      lastRefresh: result.linkRefresh,
    }),
  });
  const rows = formatNumber(result.rowsRead, 0);
  if (persistence.linkSummarySaved) {
    showToast(
      'Native refresh published',
      `${rows} rows were validated through the existing transactional refresh path.`,
      'success',
    );
  } else {
    showToast(
      'Native refresh published with a local-link warning',
      `${rows} rows were published, but the machine-local link summary could not be updated: ${persistence.warning}`,
      'warning',
    );
  }
  refreshApplication();
}

async function forgetSource(sourceId) {
  const project = await currentProject();
  const source = project?.sources.find((item) => item.id === sourceId);
  if (!project || !source) return;
  const link = links.get(project.id, source.id);
  if (!link) return;
  if (!window.confirm(`Forget the machine-local link to ${link.fileName}? The Flowbook project and native catalog artifacts will not be deleted.`)) return;
  links.remove(project.id, source.id);
  showToast('Native source link forgotten', 'Only the machine-local project-to-binding association was removed.', 'success');
}

function renderPanel({ source, eligibility, status, reconciliation }) {
  const busy = moduleState.busySourceId === source.id;
  const unavailable = status.unavailable === true;
  const state = unavailable ? 'unavailable' : eligibility.eligible ? reconciliation.state : 'ineligible';
  const labels = {
    ready: ['Bound', 'success'],
    offline: ['Source offline', 'warning'],
    'missing-binding': ['Binding missing', 'warning'],
    unbound: ['Unbound', 'muted'],
    unavailable: ['Desktop only', 'muted'],
    ineligible: ['Browser only', 'muted'],
  };
  const [label, tone] = labels[state] ?? labels.unbound;
  const binding = reconciliation.binding;
  const link = reconciliation.link;
  const last = link?.lastRefresh;
  const explanation = explanationForState(state, eligibility, link, binding);
  return `
    <div class="native-refresh-heading">
      <div><h3>Machine-local native refresh</h3><p>Link this logical source to a CSV file without placing a path or binding ID in the portable project.</p></div>
      <span class="native-refresh-badge ${tone}">${escapeHtml(label)}</span>
    </div>
    <div class="native-refresh-grid">
      <div><span>Logical source</span><strong>${escapeHtml(source.name)}</strong></div>
      <div><span>Local file</span><strong>${escapeHtml(binding?.fileName ?? link?.fileName ?? 'Not linked')}</strong></div>
      <div><span>Native snapshots</span><strong>${formatNumber(binding?.snapshotCount ?? 0, 0)}</strong></div>
      <div><span>Last published</span><strong>${last ? `${formatNumber(last.rowCount, 0)} rows · generation ${last.generation}` : 'Never'}</strong></div>
    </div>
    <div class="native-refresh-message ${state === 'ready' ? 'success' : state === 'offline' || state === 'missing-binding' ? 'warning' : ''}">${escapeHtml(explanation)}</div>
    <div class="button-group native-refresh-actions">
      ${state === 'unbound' ? `<button class="button" data-native-refresh-action="native-refresh-bind" data-source-id="${escapeHtml(source.id)}" type="button" ${busy ? 'disabled' : ''}>Bind native CSV</button>` : ''}
      ${state === 'ready' ? `<button class="button primary" data-native-refresh-action="native-refresh-run" data-source-id="${escapeHtml(source.id)}" type="button" ${busy ? 'disabled' : ''}>${busy ? 'Refreshing…' : 'Refresh from bound CSV'}</button>` : ''}
      ${link ? `<button class="button" data-native-refresh-action="native-refresh-rebind" data-source-id="${escapeHtml(source.id)}" type="button" ${busy ? 'disabled' : ''}>Rebind</button><button class="button ghost" data-native-refresh-action="native-refresh-forget" data-source-id="${escapeHtml(source.id)}" type="button" ${busy ? 'disabled' : ''}>Forget link</button>` : ''}
    </div>
    <p class="native-refresh-footnote">Publication remains browser-authoritative and transactional. Current bridge limit: ${formatNumber(MAX_NATIVE_REFRESH_PUBLICATION_ROWS, 0)} rows.</p>`;
}

function explanationForState(state, eligibility, link, binding) {
  if (state === 'unavailable') return 'Native binding and refresh are available only in the Tauri desktop application.';
  if (state === 'ineligible') return eligibility.reason;
  if (state === 'unbound') return 'This portable source has no machine-local file association.';
  if (state === 'missing-binding') return 'The saved machine-local association points to a catalog binding that is no longer available. Rebind to continue.';
  if (state === 'offline') return `${binding?.fileName ?? link?.fileName ?? 'The bound file'} is currently unavailable. Existing published Flowbook snapshots remain unchanged.`;
  return 'A native refresh creates a durable candidate, reads it through bounded pages, and publishes only after every existing query, key, overlay, and calculation gate succeeds.';
}

async function catalogStatus() {
  if (!moduleState.statusPromise) {
    moduleState.statusPromise = adapter.status().catch((error) => ({
      protocolVersion: 1,
      bindingCount: 0,
      snapshotCount: 0,
      bindings: [],
      snapshots: [],
      unavailable: true,
      error: formatNativeRefreshError(error),
    }));
  }
  return moduleState.statusPromise;
}

async function currentProject() {
  const project = await loadRecentProject();
  return project ? parseProject(JSON.stringify(project)) : null;
}

function activeSourceId(project) {
  return document.querySelector('.source-detail [data-action="replace-source"][data-source-id]')?.dataset.sourceId
    ?? project.active?.sourceId
    ?? null;
}

function renderIntegrationFailure(message) {
  const container = document.querySelector('.source-detail .panel .panel-body');
  if (!container || container.querySelector('#native-refresh-source-panel')) return;
  const panel = document.createElement('section');
  panel.id = 'native-refresh-source-panel';
  panel.className = 'native-refresh-panel';
  panel.innerHTML = `<div class="native-refresh-message warning">${escapeHtml(message)}</div>`;
  container.prepend(panel);
}

function findPageHeading(text) {
  return [...document.querySelectorAll('.page-title h2')].find((element) => element.textContent.trim() === text) ?? null;
}

function refreshApplication() {
  setTimeout(() => location.reload(), 180);
}

function showToast(title, message, severity = 'info') {
  const root = document.querySelector('#toast-root') ?? document.body;
  const toast = document.createElement('div');
  toast.className = `native-refresh-toast ${severity}`;
  toast.innerHTML = `<strong>${escapeHtml(title)}</strong><span>${escapeHtml(message)}</span>`;
  root.append(toast);
  setTimeout(() => toast.remove(), 6500);
}

function installStyles() {
  if (document.querySelector('#native-refresh-integration-styles')) return;
  const style = document.createElement('style');
  style.id = 'native-refresh-integration-styles';
  style.textContent = `
    .native-refresh-panel { margin:14px 0 18px; padding:14px; border:1px solid var(--border); border-radius:9px; background:var(--surface-subtle,#f7faf9); display:grid; gap:12px; }
    .native-refresh-heading { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; }
    .native-refresh-heading h3 { margin:0 0 3px; font-size:14px; }
    .native-refresh-heading p,.native-refresh-footnote { margin:0; color:var(--muted); font-size:10px; line-height:1.45; }
    .native-refresh-badge { border-radius:999px; padding:4px 8px; font-size:9px; font-weight:700; text-transform:uppercase; letter-spacing:.04em; background:#e7eceb; color:#53615f; white-space:nowrap; }
    .native-refresh-badge.success { background:#dff3e9; color:#1e674c; }
    .native-refresh-badge.warning { background:#fff1cf; color:#72520f; }
    .native-refresh-grid { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:8px; }
    .native-refresh-grid>div { display:grid; gap:3px; padding:9px; border:1px solid var(--border); border-radius:7px; background:var(--surface,#fff); min-width:0; }
    .native-refresh-grid span { color:var(--muted); font-size:9px; text-transform:uppercase; letter-spacing:.04em; }
    .native-refresh-grid strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; }
    .native-refresh-message { padding:9px 10px; border-radius:7px; background:#eef3f2; color:#415250; font-size:10px; line-height:1.45; }
    .native-refresh-message.success { background:#e9f7f0; color:#235f49; }
    .native-refresh-message.warning { background:#fff6df; color:#6b5015; }
    .native-refresh-actions { align-items:center; }
    .native-refresh-toast { display:grid; gap:3px; min-width:280px; max-width:430px; padding:12px 14px; border-radius:8px; background:#12333b; color:#fff; box-shadow:0 10px 30px rgba(0,0,0,.18); margin-top:8px; }
    .native-refresh-toast span { font-size:11px; opacity:.86; }
    .native-refresh-toast.error { background:#7d2929; }
    .native-refresh-toast.success { background:#1d614b; }
    .native-refresh-toast.warning { background:#6b4b12; }
    @media (max-width:800px) { .native-refresh-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } }
  `;
  document.head.append(style);
}
