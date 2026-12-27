import { BatchSourceError, parseSourceFiles } from './core/importers.js';
import {
  addSourceToProject,
  parseProject,
  refreshQuery,
  replaceSourceVersion,
  serializeProject,
} from './core/workbook.js';
import {
  clearProjectBackups,
  consumeStorageNotice,
  createProjectBackup,
  deleteDamagedProject,
  deleteProjectBackup,
  listDamagedProjects,
  listProjectBackups,
  loadDamagedProject,
  loadProjectBackup,
  loadRecentProject,
  restoreProjectBackup,
  saveProjectLocal,
} from './core/storage.js';
import { downloadBlob, escapeHtml, formatNumber, safeFilename } from './core/utils.js';

const FILE_ACCEPT = '.csv,.tsv,.txt,.dat,.json,.jsonl,.ndjson,.xlsx';
const moduleState = {
  batch: null,
  noticeHandled: false,
  renderScheduled: false,
};

const modalRoot = document.createElement('div');
modalRoot.id = 'reliability-modal-root';
document.body.append(modalRoot);

const multiFileInput = document.createElement('input');
multiFileInput.type = 'file';
multiFileInput.accept = FILE_ACCEPT;
multiFileInput.multiple = true;
multiFileInput.hidden = true;
multiFileInput.id = 'source-batch-input';
document.body.append(multiFileInput);

installStyles();
bindEvents();
new MutationObserver(scheduleEnhance).observe(document.documentElement, { childList: true, subtree: true });
scheduleEnhance();

function bindEvents() {
  document.addEventListener('click', handleClick, true);
  document.addEventListener('change', handleChange, true);
  multiFileInput.addEventListener('change', () => {
    const files = [...(multiFileInput.files ?? [])];
    multiFileInput.value = '';
    if (files.length) openBatchImport(files, 'add', null);
  });

  const folderInput = document.querySelector('#source-folder-input');
  folderInput?.addEventListener('change', () => {
    const files = [...(folderInput.files ?? [])];
    const mode = folderInput.dataset.reliabilityMode || 'add';
    const sourceId = folderInput.dataset.reliabilitySourceId || null;
    folderInput.value = '';
    delete folderInput.dataset.reliabilityMode;
    delete folderInput.dataset.reliabilitySourceId;
    if (files.length) openBatchImport(files, mode, sourceId);
  });

  const projectInput = document.querySelector('#project-file-input');
  projectInput?.addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const raw = JSON.parse(await file.text());
      const version = Number(raw.formatVersion ?? (Array.isArray(raw.sources) && Array.isArray(raw.queries) ? 1 : NaN));
      if (Number.isInteger(version) && version < 2) {
        setTimeout(() => showToast('Project migrated', `Opened project format ${version} and migrated it to format 2.`, 'success'), 400);
      }
    } catch {
      // The primary project importer owns invalid-file diagnostics.
    }
  }, true);
}

function scheduleEnhance() {
  if (moduleState.renderScheduled) return;
  moduleState.renderScheduled = true;
  queueMicrotask(async () => {
    moduleState.renderScheduled = false;
    enhanceSourcesView();
    await enhanceSettingsView();
    showStorageNoticeWhenReady();
  });
}

function enhanceSourcesView() {
  const heading = findPageHeading('Get Data');
  if (!heading) return;
  const actions = heading.closest('.page-header')?.querySelector('.page-actions');
  if (actions && !actions.querySelector('[data-action="add-source-batch"]')) {
    actions.insertAdjacentHTML('afterbegin', `
      <button class="button" data-action="add-source-batch" type="button">Add files</button>
      <button class="button" data-action="add-source-folder" type="button">Add folder</button>`);
  }

  for (const replaceButton of document.querySelectorAll('[data-action="replace-source"]')) {
    const sourceId = replaceButton.dataset.sourceId;
    if (!sourceId || replaceButton.parentElement?.querySelector(`[data-action="replace-source-folder"][data-source-id="${cssEscape(sourceId)}"]`)) continue;
    replaceButton.insertAdjacentHTML('afterend', `
      <button class="button ghost small" data-action="replace-source-folder" data-source-id="${escapeHtml(sourceId)}" type="button">Replace folder</button>`);
  }
}

async function enhanceSettingsView() {
  const heading = findPageHeading('Settings');
  if (!heading) return;
  const grid = heading.parentElement?.parentElement?.nextElementSibling;
  const settingsGrid = grid?.classList?.contains('settings-grid') ? grid : document.querySelector('.settings-grid');
  if (!settingsGrid || settingsGrid.querySelector('#reliability-recovery-panel')) return;

  const project = await currentProject();
  if (!project || !settingsGrid.isConnected) return;
  const backups = await listProjectBackups(project.id);
  const damaged = await listDamagedProjects(project.id);
  if (!settingsGrid.isConnected || settingsGrid.querySelector('#reliability-recovery-panel')) return;
  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.id = 'reliability-recovery-panel';
  panel.innerHTML = `
    <div class="panel-header"><div><h3>Recovery points</h3><span>${backups.length} saved · ${damaged.length} damaged copies preserved</span></div></div>
    <div class="panel-body form-stack">
      <div class="toggle-row">
        <div><strong>Automatic recovery points</strong><span>Preserve the prior authoritative revision before content changes.</span></div>
        <button class="toggle ${project.settings.autoBackup !== false ? 'on' : ''}" data-action="toggle-auto-backup" role="switch" aria-checked="${project.settings.autoBackup !== false}" type="button"></button>
      </div>
      <div class="form-group">
        <label for="recovery-limit">Recovery points retained</label>
        <select class="select" id="recovery-limit" data-reliability-setting="backup-limit">
          ${[5, 10, 20, 50, 100].map((limit) => `<option value="${limit}" ${Number(project.settings.backupLimit) === limit ? 'selected' : ''}>${limit}</option>`).join('')}
        </select>
      </div>
      <div class="button-group">
        <button class="button" data-action="create-backup" type="button">Create recovery point</button>
        <button class="button" data-action="manage-backups" type="button">Manage recovery</button>
      </div>
    </div>`;
  settingsGrid.append(panel);
}

async function handleClick(event) {
  const target = event.target.closest('[data-action], [data-modal-action], [data-reliability-action]');
  if (!target) return;
  const action = target.dataset.action || target.dataset.modalAction || target.dataset.reliabilityAction;
  if (!isReliabilityAction(action)) return;
  event.preventDefault();
  event.stopPropagation();

  try {
    switch (action) {
      case 'add-source-batch':
        multiFileInput.click();
        break;
      case 'add-source-folder':
        openFolderChooser('add', null);
        break;
      case 'replace-source-folder':
        openFolderChooser('replace', target.dataset.sourceId);
        break;
      case 'cancel':
        closeModal();
        break;
      case 'confirm-import':
        await commitBatchImport();
        break;
      case 'create-backup':
        await createManualBackup();
        break;
      case 'manage-backups':
        await openRecoveryManager();
        break;
      case 'toggle-auto-backup':
        await toggleAutoBackup();
        break;
      case 'restore-backup':
        await restoreBackup(target.dataset.backupId);
        break;
      case 'export-backup':
        await exportBackup(target.dataset.backupId);
        break;
      case 'delete-backup':
        await deleteBackup(target.dataset.backupId);
        break;
      case 'clear-backups':
        await clearBackups();
        break;
      case 'export-damaged':
        await exportDamaged(target.dataset.damagedId);
        break;
      case 'delete-damaged':
        await removeDamaged(target.dataset.damagedId);
        break;
      case 'open-recovery-settings':
        document.querySelector('[data-action="navigate"][data-view="settings"]')?.click();
        break;
      default:
        break;
    }
  } catch (error) {
    console.error(error);
    showToast('Recovery action failed', errorMessage(error), 'error');
  }
}

async function handleChange(event) {
  const target = event.target;
  if (target.matches('[data-reliability-field]')) {
    if (!moduleState.batch) return;
    const field = target.dataset.reliabilityField;
    moduleState.batch.profile[field] = target.type === 'checkbox' ? target.checked : target.value;
    await parseBatch();
    return;
  }
  if (target.matches('[data-reliability-setting="backup-limit"]')) {
    const project = await currentProject();
    if (!project) return;
    project.settings.backupLimit = Number(target.value);
    await saveProjectLocal(project, { reason: 'change-backup-limit' });
    showToast('Recovery retention updated', `Up to ${target.value} recovery points will be retained.`, 'success');
    refreshApplication();
  }
}

function isReliabilityAction(action) {
  return new Set([
    'add-source-batch',
    'add-source-folder',
    'replace-source-folder',
    'cancel',
    'confirm-import',
    'create-backup',
    'manage-backups',
    'toggle-auto-backup',
    'restore-backup',
    'export-backup',
    'delete-backup',
    'clear-backups',
    'export-damaged',
    'delete-damaged',
    'open-recovery-settings',
  ]).has(action);
}

function openFolderChooser(mode, sourceId) {
  const input = document.querySelector('#source-folder-input');
  if (!input) throw new Error('Folder input is unavailable.');
  input.dataset.reliabilityMode = mode;
  if (sourceId) input.dataset.reliabilitySourceId = sourceId;
  input.click();
}

async function openBatchImport(files, mode, sourceId) {
  moduleState.batch = {
    files: [...files],
    mode,
    sourceId,
    profile: {
      skipRows: 0,
      hasHeader: true,
      delimiter: '',
      sheet: '',
      schemaPolicy: 'union',
      includeSourceColumns: true,
    },
    parsed: null,
    error: null,
    details: null,
    loading: true,
    name: defaultBatchName(files),
  };
  renderBatchModal();
  await parseBatch();
}

async function parseBatch() {
  const batch = moduleState.batch;
  if (!batch) return;
  const nameField = modalRoot.querySelector('#batch-source-name');
  if (nameField) batch.name = nameField.value;
  batch.loading = true;
  batch.error = null;
  batch.details = null;
  renderBatchModal();
  try {
    batch.parsed = await parseSourceFiles(batch.files, {
      skipRows: Number(batch.profile.skipRows ?? 0),
      hasHeader: batch.profile.hasHeader !== false,
      delimiter: batch.profile.delimiter || undefined,
      sheet: batch.profile.sheet || undefined,
      schemaPolicy: batch.profile.schemaPolicy,
      includeSourceColumns: batch.profile.includeSourceColumns !== false,
    });
  } catch (error) {
    batch.parsed = null;
    batch.error = errorMessage(error);
    batch.details = error instanceof BatchSourceError ? error.details : null;
  } finally {
    batch.loading = false;
    renderBatchModal();
  }
}

function renderBatchModal() {
  const batch = moduleState.batch;
  if (!batch) return;
  const parsed = batch.parsed;
  const diagnostics = parsed?.batch ?? batch.details ?? {};
  const unsupported = diagnostics.unsupportedFiles?.length ?? diagnostics.skippedFiles?.length ?? 0;
  const failed = diagnostics.failedFiles?.length ?? 0;
  const rejected = diagnostics.schemaRejectedFiles?.length ?? 0;
  const previewRows = parsed?.rows?.slice(0, 6) ?? [];
  const previewColumns = parsed?.columns?.slice(0, 8) ?? [];

  modalRoot.innerHTML = `
    <div class="modal-backdrop reliability-modal-backdrop">
      <section class="modal reliability-modal" role="dialog" aria-modal="true" aria-labelledby="batch-modal-title">
        <div class="modal-header">
          <div><h2 id="batch-modal-title">${batch.mode === 'replace' ? 'Replace source with file batch' : 'Import file batch'}</h2><p>Combine recurring reports while retaining file and row lineage.</p></div>
          <button class="button ghost icon-only" data-modal-action="cancel" aria-label="Close" type="button">×</button>
        </div>
        <div class="modal-body reliability-modal-body">
          <div class="form-grid">
            <div class="form-group"><label for="batch-source-name">Source name</label><input class="field" id="batch-source-name" value="${escapeHtml(batch.name)}" /></div>
            <div class="form-group"><label for="batch-schema-policy">Schema policy</label><select class="select" id="batch-schema-policy" data-reliability-field="schemaPolicy">
              ${['union', 'strict', 'intersection'].map((policy) => `<option value="${policy}" ${batch.profile.schemaPolicy === policy ? 'selected' : ''}>${titleCase(policy)}</option>`).join('')}
            </select></div>
          </div>
          <label class="check-row"><input type="checkbox" data-reliability-field="includeSourceColumns" ${batch.profile.includeSourceColumns !== false ? 'checked' : ''} /> Include source file, relative path, and source-row columns</label>
          ${batch.loading ? '<div class="inline-message info">Parsing selected files…</div>' : ''}
          ${batch.error ? `<div class="inline-message error"><strong>Batch not ready.</strong><span>${escapeHtml(batch.error)}</span></div>` : ''}
          ${parsed ? `
            <div class="reliability-summary-grid">
              <div><strong>${formatNumber(parsed.batch.parsedFileCount, 0)}</strong><span>parsed files</span></div>
              <div><strong>${formatNumber(parsed.rows.length, 0)}</strong><span>rows</span></div>
              <div><strong>${formatNumber(parsed.columns.length, 0)}</strong><span>columns</span></div>
              <div><strong>${unsupported + failed + rejected}</strong><span>excluded files</span></div>
            </div>
            <div class="inline-message success"><span>${formatNumber(parsed.rows.length, 0)} rows and ${formatNumber(parsed.columns.length, 0)} columns parsed successfully.</span></div>
            ${parsed.batch.hasSchemaDrift ? '<div class="inline-message info"><span>Schema drift detected and handled.</span></div>' : ''}
            ${unsupported ? `<div class="inline-message warning"><span>${unsupported} unsupported files skipped.</span></div>` : ''}
            ${failed ? `<div class="inline-message warning"><span>${failed} supported files quarantined after parse failure.</span></div>` : ''}
            ${renderFileDiagnostics(parsed.batch)}
            ${renderPreview(previewRows, previewColumns)}
          ` : renderFailureDiagnostics(diagnostics)}
        </div>
        <div class="modal-footer">
          <button class="button ghost" data-modal-action="cancel" type="button">Cancel</button>
          <button class="button primary" data-modal-action="confirm-import" type="button" ${!parsed || batch.loading ? 'disabled' : ''}>${batch.mode === 'replace' ? 'Validate and replace' : 'Import batch'}</button>
        </div>
      </section>
    </div>`;
}

function renderFileDiagnostics(batch) {
  const items = [
    ...(batch.unsupportedFiles ?? []),
    ...(batch.failedFiles ?? []),
    ...(batch.schemaRejectedFiles ?? []),
  ];
  if (!items.length) return '';
  return `<details class="reliability-details"><summary>Excluded-file diagnostics (${items.length})</summary><div>${items.map((item) => `<div class="reliability-file-row"><code>${escapeHtml(item.relativePath ?? item.fileName)}</code><span>${escapeHtml(item.status ?? 'excluded')}: ${escapeHtml(item.error ?? '')}</span></div>`).join('')}</div></details>`;
}

function renderFailureDiagnostics(details) {
  const items = [
    ...(details.unsupportedFiles ?? []),
    ...(details.failedFiles ?? []),
    ...(details.schemaRejectedFiles ?? []),
  ];
  if (!items.length) return '';
  return `<div class="reliability-file-list">${items.map((item) => `<div class="reliability-file-row"><code>${escapeHtml(item.relativePath ?? item.fileName)}</code><span>${escapeHtml(item.status ?? 'excluded')}: ${escapeHtml(item.error ?? '')}</span></div>`).join('')}</div>`;
}

function renderPreview(rows, columns) {
  if (!rows.length || !columns.length) return '<div class="muted">No preview rows.</div>';
  return `<div class="reliability-preview"><table><thead><tr>${columns.map((column) => `<th>${escapeHtml(column)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${columns.map((column) => `<td>${escapeHtml(row[column] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

async function commitBatchImport() {
  const batch = moduleState.batch;
  if (!batch?.parsed) return;
  const project = await currentProject();
  if (!project) throw new Error('No current project is available.');
  const name = modalRoot.querySelector('#batch-source-name')?.value?.trim() || batch.name;
  const parsed = batch.parsed;
  const input = {
    name,
    fileName: parsed.fileName,
    format: parsed.format,
    rows: parsed.rows,
    columns: parsed.columns,
    profile: parsed.profile,
    parts: parsed.parts,
    batch: parsed.batch,
  };

  let next;
  if (batch.mode === 'replace') {
    const result = await replaceSourceVersion(project, batch.sourceId, input, {});
    if (!result.ok) throw new Error(result.error ?? 'The replacement source was rejected.');
    next = result.project;
  } else {
    next = await addSourceToProject(project, input);
    const result = await refreshQuery(next, next.active.queryId, null, { allowUnsafeKey: true });
    if (!result.ok) throw new Error(result.error ?? 'The imported source query could not be refreshed.');
    next = result.project;
    next.active.view = 'query';
  }

  await saveProjectLocal(next, { reason: batch.mode === 'replace' ? 'replace-source-batch' : 'import-source-batch' });
  closeModal();
  showToast(batch.mode === 'replace' ? 'Source batch replaced' : 'Source batch imported', `${parsed.batch.parsedFileCount} files and ${parsed.rows.length} rows were published.`, 'success');
  refreshApplication();
}

async function createManualBackup() {
  const project = await currentProject();
  if (!project) throw new Error('No current project is available.');
  await createProjectBackup(project, 'manual', { limit: project.settings.backupLimit });
  showToast('Recovery point created', 'The current authoritative project was preserved.', 'success');
  document.querySelector('#reliability-recovery-panel')?.remove();
  scheduleEnhance();
}

async function toggleAutoBackup() {
  const project = await currentProject();
  if (!project) return;
  project.settings.autoBackup = project.settings.autoBackup === false;
  await saveProjectLocal(project, { reason: project.settings.autoBackup ? 'enable-auto-backup' : 'disable-auto-backup' });
  showToast('Automatic recovery updated', project.settings.autoBackup ? 'Automatic recovery points are enabled.' : 'Automatic recovery points are disabled.', 'success');
  refreshApplication();
}

async function openRecoveryManager() {
  const project = await currentProject();
  if (!project) throw new Error('No current project is available.');
  const backups = await listProjectBackups(project.id);
  const damaged = await listDamagedProjects(project.id);
  modalRoot.innerHTML = `
    <div class="modal-backdrop reliability-modal-backdrop">
      <section class="modal reliability-modal" role="dialog" aria-modal="true" aria-labelledby="recovery-modal-title">
        <div class="modal-header"><div><h2 id="recovery-modal-title">Manage recovery</h2><p>Restore or export prior authoritative revisions. Damaged primary copies remain exportable for diagnosis.</p></div><button class="button ghost icon-only" data-modal-action="cancel" type="button">×</button></div>
        <div class="modal-body reliability-modal-body">
          <div class="reliability-section-heading"><h3>Recovery points</h3><span>${backups.length}</span></div>
          <div class="reliability-backup-list">${backups.length ? backups.map(renderBackupRow).join('') : '<div class="muted">No recovery points have been created.</div>'}</div>
          <div class="reliability-section-heading"><h3>Preserved damaged copies</h3><span>${damaged.length}</span></div>
          <div class="reliability-backup-list">${damaged.length ? damaged.map(renderDamagedRow).join('') : '<div class="muted">No damaged primary copies are preserved.</div>'}</div>
        </div>
        <div class="modal-footer"><button class="button danger" data-modal-action="clear-backups" type="button" ${backups.length ? '' : 'disabled'}>Clear recovery points</button><button class="button" data-modal-action="cancel" type="button">Close</button></div>
      </section>
    </div>`;
}

function renderBackupRow(backup) {
  return `<div class="backup-row">
    <div><strong>${escapeHtml(backup.reason)}</strong><span>${formatDateTime(backup.createdAt)} · revision ${backup.revision} · format ${backup.formatVersion}</span><span>${backup.sources} sources · ${backup.queries} queries · ${backup.refreshRuns} refresh runs</span></div>
    <div class="button-group"><button class="button small primary" data-modal-action="restore-backup" data-backup-id="${escapeHtml(backup.id)}" type="button">Restore</button><button class="button small" data-modal-action="export-backup" data-backup-id="${escapeHtml(backup.id)}" type="button">Export</button><button class="button small danger" data-modal-action="delete-backup" data-backup-id="${escapeHtml(backup.id)}" type="button">Delete</button></div>
  </div>`;
}

function renderDamagedRow(record) {
  return `<div class="backup-row damaged-row">
    <div><strong>Damaged primary copy</strong><span>${formatDateTime(record.createdAt)}</span><span>${escapeHtml(record.error)}</span></div>
    <div class="button-group"><button class="button small" data-modal-action="export-damaged" data-damaged-id="${escapeHtml(record.id)}" type="button">Export raw</button><button class="button small danger" data-modal-action="delete-damaged" data-damaged-id="${escapeHtml(record.id)}" type="button">Delete</button></div>
  </div>`;
}

async function restoreBackup(backupId) {
  const project = await currentProject();
  if (!project || !backupId) return;
  await restoreProjectBackup(project.id, backupId);
  closeModal();
  showToast('Recovery point restored', 'The selected authoritative revision is now stored as the current project.', 'success');
  refreshApplication();
}

async function exportBackup(backupId) {
  const project = await currentProject();
  if (!project || !backupId) return;
  const backup = await loadProjectBackup(project.id, backupId);
  if (!backup) throw new Error('Recovery point not found.');
  downloadBlob(new Blob([serializeProject(backup)], { type: 'application/json' }), `${safeFilename(`${backup.name}-recovery`, 'flowbook-recovery')}.flowbook.json`);
  showToast('Recovery point exported', 'A portable Flowbook project was created.', 'success');
}

async function deleteBackup(backupId) {
  const project = await currentProject();
  if (!project || !backupId) return;
  await deleteProjectBackup(project.id, backupId);
  await openRecoveryManager();
  showToast('Recovery point deleted', 'The selected local recovery point was removed.', 'success');
}

async function clearBackups() {
  const project = await currentProject();
  if (!project) return;
  if (!window.confirm('Delete all local recovery points for this project? This cannot be undone.')) return;
  await clearProjectBackups(project.id);
  await openRecoveryManager();
  showToast('Recovery points cleared', 'All local recovery points for this project were removed.', 'success');
}

async function exportDamaged(recordId) {
  const record = await loadDamagedProject(recordId);
  if (!record) throw new Error('Damaged-project record not found.');
  const content = JSON.stringify({
    recordId: record.id,
    projectId: record.projectId,
    createdAt: record.createdAt,
    error: record.error,
    project: record.project,
  }, null, 2);
  downloadBlob(new Blob([content], { type: 'application/json' }), `${safeFilename(`damaged-${record.projectId}`, 'damaged-flowbook')}.json`);
  showToast('Damaged copy exported', 'The preserved raw project data was downloaded for diagnosis.', 'success');
}

async function removeDamaged(recordId) {
  if (!recordId) return;
  await deleteDamagedProject(recordId);
  await openRecoveryManager();
  showToast('Damaged copy deleted', 'The selected preserved raw copy was removed.', 'success');
}

function showStorageNoticeWhenReady() {
  if (moduleState.noticeHandled || !document.querySelector('.app-shell')) return;
  const notice = consumeStorageNotice();
  if (!notice) return;
  moduleState.noticeHandled = true;
  if (notice.type === 'project-migrated') {
    showBanner('Project migrated', `Project format ${notice.fromVersion} was migrated to format ${notice.toVersion}.`, 'success');
  } else if (notice.type === 'startup-recovery' && notice.status === 'recovered') {
    showBanner('Project recovered', 'The primary local project was invalid. A valid recovery point was loaded, and the damaged copy was preserved.', 'warning', notice.damagedRecordId);
  } else if (notice.type === 'startup-recovery') {
    showBanner('Primary project could not be recovered', 'No valid recovery point was available. A damaged raw copy was preserved and the sample project was opened.', 'error', notice.damagedRecordId);
  } else if (notice.type === 'backup-restored') {
    showBanner('Recovery point restored', 'The selected authoritative revision is now current.', 'success');
  }
}

function showBanner(title, message, severity = 'info', damagedRecordId = null) {
  const content = document.querySelector('.content-inner');
  if (!content || content.querySelector('#reliability-storage-notice')) return;
  const banner = document.createElement('div');
  banner.id = 'reliability-storage-notice';
  banner.className = `reliability-banner ${severity}`;
  banner.innerHTML = `<div><strong>${escapeHtml(title)}</strong><span>${escapeHtml(message)}</span></div><div class="button-group">${damagedRecordId ? `<button class="button small" data-action="export-damaged" data-damaged-id="${escapeHtml(damagedRecordId)}" type="button">Export damaged copy</button>` : ''}<button class="button small" data-action="open-recovery-settings" type="button">Recovery settings</button></div>`;
  content.prepend(banner);
}

function showToast(title, message, severity = 'info') {
  const root = document.querySelector('#toast-root') ?? document.body;
  const toast = document.createElement('div');
  toast.className = `reliability-toast ${severity}`;
  toast.innerHTML = `<strong>${escapeHtml(title)}</strong><span>${escapeHtml(message)}</span>`;
  root.append(toast);
  setTimeout(() => toast.remove(), 6500);
}

async function currentProject() {
  const project = await loadRecentProject();
  return project ? parseProject(JSON.stringify(project)) : null;
}

function closeModal() {
  modalRoot.innerHTML = '';
  moduleState.batch = null;
}

function refreshApplication() {
  if (location.protocol === 'http:' || location.protocol === 'https:' || location.protocol === 'tauri:') {
    setTimeout(() => location.reload(), 150);
  } else {
    document.querySelector('#reliability-recovery-panel')?.remove();
    scheduleEnhance();
  }
}

function findPageHeading(text) {
  return [...document.querySelectorAll('.page-title h2')].find((element) => element.textContent.trim() === text) ?? null;
}

function defaultBatchName(files) {
  const paths = files.map((file) => file.webkitRelativePath || file.name).filter(Boolean);
  const roots = paths.map((path) => String(path).split(/[\\/]/)[0]);
  if (roots.length && roots.every((root) => root === roots[0]) && paths.some((path) => /[\\/]/.test(path))) return roots[0];
  return files.length === 1 ? files[0].name.replace(/\.[^.]+$/, '') : `${files.length} source files`;
}

function formatDateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? String(value ?? '') : date.toLocaleString();
}

function titleCase(value) {
  return String(value ?? '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase());
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function cssEscape(value) {
  return globalThis.CSS?.escape ? CSS.escape(value) : String(value).replace(/["\\]/g, '\\$&');
}

function installStyles() {
  if (document.querySelector('#reliability-ui-styles')) return;
  const style = document.createElement('style');
  style.id = 'reliability-ui-styles';
  style.textContent = `
    .reliability-modal { width:min(980px,calc(100vw - 32px)); max-height:calc(100vh - 32px); }
    .reliability-modal-body { overflow:auto; display:grid; gap:14px; }
    .check-row { display:flex; align-items:center; gap:8px; font-size:12px; }
    .reliability-summary-grid { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:10px; }
    .reliability-summary-grid>div { border:1px solid var(--border); border-radius:8px; padding:12px; background:var(--surface-subtle,#f7faf9); display:grid; gap:3px; }
    .reliability-summary-grid strong { font-size:20px; }
    .reliability-summary-grid span { color:var(--muted); font-size:10px; text-transform:uppercase; letter-spacing:.05em; }
    .reliability-preview { overflow:auto; border:1px solid var(--border); border-radius:8px; max-height:260px; }
    .reliability-preview table { border-collapse:collapse; width:100%; font-size:10px; }
    .reliability-preview th,.reliability-preview td { padding:7px 9px; border-bottom:1px solid var(--border); white-space:nowrap; text-align:left; }
    .reliability-preview th { position:sticky; top:0; background:#f4f8f7; }
    .reliability-details { border:1px solid var(--border); border-radius:8px; padding:10px; }
    .reliability-file-list,.reliability-details>div,.reliability-backup-list { display:grid; gap:8px; }
    .reliability-file-row { display:grid; grid-template-columns:minmax(160px,1fr) 2fr; gap:12px; padding:8px; border-bottom:1px solid var(--border); font-size:10px; }
    .reliability-section-heading { display:flex; justify-content:space-between; align-items:center; margin-top:8px; }
    .backup-row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:14px; align-items:center; border:1px solid var(--border); border-radius:8px; padding:12px; }
    .backup-row>div:first-child { display:grid; gap:3px; }
    .backup-row span { color:var(--muted); font-size:10px; }
    .damaged-row { border-color:#e3b7b7; }
    .reliability-banner { display:flex; justify-content:space-between; align-items:center; gap:12px; padding:12px 14px; border:1px solid var(--border); border-radius:8px; margin-bottom:14px; background:#f2f8f6; }
    .reliability-banner>div:first-child { display:grid; gap:3px; }
    .reliability-banner span { font-size:11px; color:var(--muted); }
    .reliability-banner.warning { background:#fff8e8; border-color:#ead199; }
    .reliability-banner.error { background:#fff0f0; border-color:#e3b7b7; }
    .reliability-toast { display:grid; gap:3px; min-width:280px; max-width:420px; padding:12px 14px; border-radius:8px; background:#12333b; color:white; box-shadow:0 10px 30px rgba(0,0,0,.18); margin-top:8px; }
    .reliability-toast span { font-size:11px; opacity:.85; }
    .reliability-toast.error { background:#7d2929; }
    .reliability-toast.warning { background:#6b4b12; }
    @media (max-width:760px) {
      .reliability-summary-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
      .backup-row { grid-template-columns:1fr; }
      .reliability-banner { align-items:flex-start; flex-direction:column; }
    }
  `;
  document.head.append(style);
}
