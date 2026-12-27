import {
  deleteDamagedProject,
  listDamagedProjects,
  loadDamagedProject,
} from './core/storage.js';
import { downloadBlob, escapeHtml, safeFilename } from './core/utils.js';

let renderScheduled = false;

installStyles();
new MutationObserver(scheduleRender).observe(document.documentElement, { childList: true, subtree: true });
document.addEventListener('click', handleClick);
scheduleRender();

function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  queueMicrotask(async () => {
    renderScheduled = false;
    await renderPanel();
  });
}

async function renderPanel() {
  const heading = [...document.querySelectorAll('.page-title h2')]
    .find((element) => element.textContent.trim() === 'Settings');
  if (!heading) return;
  const settingsGrid = document.querySelector('.settings-grid');
  if (!settingsGrid || settingsGrid.querySelector('#damaged-project-records-panel')) return;

  const records = await listDamagedProjects();
  if (!records.length || !settingsGrid.isConnected) return;

  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.id = 'damaged-project-records-panel';
  panel.innerHTML = `
    <div class="panel-header">
      <div><h3>Preserved damaged data</h3><span>${records.length} raw project cop${records.length === 1 ? 'y' : 'ies'} across local projects</span></div>
    </div>
    <div class="panel-body damaged-records-list">
      ${records.map(renderRecord).join('')}
    </div>`;
  settingsGrid.append(panel);
}

function renderRecord(record) {
  return `
    <div class="damaged-record-row">
      <div>
        <strong>${escapeHtml(shortId(record.projectId))}</strong>
        <span>${escapeHtml(formatDateTime(record.createdAt))}</span>
        <span>${escapeHtml(record.error)}</span>
      </div>
      <div class="button-group">
        <button class="button small" data-damaged-record-action="export" data-record-id="${escapeHtml(record.id)}" type="button">Export raw</button>
        <button class="button small danger" data-damaged-record-action="delete" data-record-id="${escapeHtml(record.id)}" type="button">Delete</button>
      </div>
    </div>`;
}

async function handleClick(event) {
  const button = event.target.closest('[data-damaged-record-action]');
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  const recordId = button.dataset.recordId;
  try {
    if (button.dataset.damagedRecordAction === 'export') {
      await exportRecord(recordId);
    } else if (button.dataset.damagedRecordAction === 'delete') {
      if (!window.confirm('Delete this preserved damaged-project copy? This cannot be undone.')) return;
      await deleteDamagedProject(recordId);
      document.querySelector('#damaged-project-records-panel')?.remove();
      await renderPanel();
      showToast('Damaged copy deleted', 'The selected raw project record was removed.', 'success');
    }
  } catch (error) {
    console.error(error);
    showToast('Damaged-data action failed', error instanceof Error ? error.message : String(error), 'error');
  }
}

async function exportRecord(recordId) {
  const record = await loadDamagedProject(recordId);
  if (!record) throw new Error('Damaged-project record not found.');
  const content = JSON.stringify({
    recordId: record.id,
    projectId: record.projectId,
    createdAt: record.createdAt,
    error: record.error,
    project: record.project,
  }, null, 2);
  downloadBlob(
    new Blob([content], { type: 'application/json' }),
    `${safeFilename(`damaged-${record.projectId}`, 'damaged-flowbook')}.json`,
  );
  showToast('Damaged copy exported', 'The preserved raw project data was downloaded for diagnosis.', 'success');
}

function showToast(title, message, severity) {
  const root = document.querySelector('#toast-root') ?? document.body;
  const toast = document.createElement('div');
  toast.className = `reliability-toast ${severity}`;
  toast.innerHTML = `<strong>${escapeHtml(title)}</strong><span>${escapeHtml(message)}</span>`;
  root.append(toast);
  setTimeout(() => toast.remove(), 6500);
}

function formatDateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? String(value ?? '') : date.toLocaleString();
}

function shortId(value) {
  const text = String(value ?? 'unknown project');
  return text.length <= 22 ? text : `${text.slice(0, 10)}…${text.slice(-8)}`;
}

function installStyles() {
  if (document.querySelector('#damaged-records-ui-styles')) return;
  const style = document.createElement('style');
  style.id = 'damaged-records-ui-styles';
  style.textContent = `
    .damaged-records-list { display:grid; gap:8px; }
    .damaged-record-row { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:14px; border:1px solid #e3b7b7; border-radius:8px; padding:12px; }
    .damaged-record-row>div:first-child { display:grid; gap:3px; min-width:0; }
    .damaged-record-row span { color:var(--muted); font-size:10px; overflow-wrap:anywhere; }
    @media (max-width:760px) { .damaged-record-row { grid-template-columns:1fr; } }
  `;
  document.head.append(style);
}
