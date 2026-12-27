import { clone, createId } from './utils.js';
import { PROJECT_FORMAT_VERSION, normalizeProject, projectContentSignature } from './project-format.js';

// Keep this persistence key stable so repository renames do not orphan existing local alpha projects.
const DB_NAME = 'flowbook-studio';
const DB_VERSION = 3;
const PROJECT_STORE = 'projects';
const BACKUP_STORE = 'backups';
const DAMAGED_STORE = 'damaged-projects';
const RECENT_KEY = 'flowbook:recent-project-id';
const STORAGE_NOTICE_KEY = 'flowbook:storage-notice';
const DEFAULT_BACKUP_LIMIT = 20;
const memoryProjects = new Map();
const sessionOnlyProjects = new Set();
const memoryBackups = new Map();
const memoryDamagedProjects = new Map();
const pendingRecoveredProjects = new Map();
let memoryRecentId = null;
let memoryStorageNotice = null;
let backupSequence = 0;

export async function saveProjectLocal(project, options = {}) {
  if (!project?.id) throw new Error('Cannot save a project without a stable project ID.');
  const copy = normalizeProject(clone(project));
  const pendingRecovery = pendingRecoveredProjects.has(copy.id);

  if (pendingRecovery && options.acceptRecovery !== true) {
    pendingRecoveredProjects.set(copy.id, clone(copy));
    memoryRecentId = copy.id;
    safeStorageSet(RECENT_KEY, copy.id);
    const backupCount = (await listProjectBackups(copy.id)).length;
    return { projectId: copy.id, backupCreated: null, backupCount, pendingRecovery: true, persisted: false, storage: 'staged-recovery' };
  }

  const copySignature = projectContentSignature(copy);
  let existing = await loadStoredPrimary(copy.id);
  let backupCreated = null;

  if (existing) {
    try {
      existing = normalizeProject(existing);
    } catch (error) {
      if (!pendingRecovery) await preserveDamagedProject(copy.id, existing, error);
      existing = null;
    }
  }

  const autoBackup = existing ? existing.settings?.autoBackup !== false : copy.settings?.autoBackup !== false;
  if (existing && options.createBackup !== false && autoBackup) {
    const before = projectContentSignature(existing);
    if (before !== copySignature) {
      backupCreated = await createProjectBackup(existing, options.reason ?? 'automatic-before-save', {
        limit: options.backupLimit ?? copy.settings?.backupLimit,
      });
    }
  }

  memoryProjects.set(copy.id, clone(copy));
  pendingRecoveredProjects.delete(copy.id);
  memoryRecentId = copy.id;
  safeStorageSet(RECENT_KEY, copy.id);
  let persisted = false;
  sessionOnlyProjects.add(copy.id);
  try {
    await withDatabase((db) => transactionPromise(db, PROJECT_STORE, 'readwrite', (store) => store.put(copy, copy.id)));
    persisted = true;
    sessionOnlyProjects.delete(copy.id);
  } catch {
    // Restricted browser contexts use the in-memory fallback. Portable project export remains available.
  }
  const backupCount = (await listProjectBackups(copy.id)).length;
  return { projectId: copy.id, backupCreated, backupCount, pendingRecovery: false, persisted, storage: persisted ? 'indexeddb' : 'session-memory' };
}

export async function acceptRecoveredProject(project) {
  if (!project?.id || !pendingRecoveredProjects.has(project.id)) {
    throw new Error('No recovered project is awaiting acceptance.');
  }
  const result = await saveProjectLocal(project, {
    acceptRecovery: true,
    createBackup: false,
    reason: 'accept-startup-recovery',
  });
  setStorageNotice({
    type: 'startup-recovery-accepted',
    status: 'success',
    projectId: project.id,
    createdAt: new Date().toISOString(),
  });
  return result;
}

export function isRecoveredProjectPending(projectId) {
  return Boolean(projectId) && pendingRecoveredProjects.has(projectId);
}

export function stageRecoveredProject(project) {
  const normalized = normalizeProject(project);
  pendingRecoveredProjects.set(normalized.id, clone(normalized));
  memoryRecentId = normalized.id;
  safeStorageSet(RECENT_KEY, normalized.id);
  return clone(normalized);
}

export async function loadProjectLocal(projectId, options = {}) {
  if (!projectId) return null;
  if (pendingRecoveredProjects.has(projectId)) {
    return options.requirePersisted ? null : clone(pendingRecoveredProjects.get(projectId));
  }
  return loadStoredPrimary(projectId, options);
}

async function loadStoredPrimary(projectId, options = {}) {
  if (!projectId) return null;
  if (!options.requirePersisted && sessionOnlyProjects.has(projectId)) {
    return clone(memoryProjects.get(projectId) ?? null);
  }
  try {
    const stored = await withDatabase((db) => transactionPromise(db, PROJECT_STORE, 'readonly', (store) => store.get(projectId)));
    if (stored) {
      if (!sessionOnlyProjects.has(projectId)) memoryProjects.set(projectId, clone(stored));
      return stored;
    }
  } catch {
    // Fall through to the in-memory cache.
  }
  return options.requirePersisted ? null : clone(memoryProjects.get(projectId) ?? null);
}

export async function loadRecentProject() {
  const id = getRecentProjectId();
  if (!id) return null;
  if (pendingRecoveredProjects.has(id)) return clone(pendingRecoveredProjects.get(id));

  const primary = await loadStoredPrimary(id);
  if (!primary) return null;
  const backupRecords = await listProjectBackups(id, { includeProject: true });
  const resolution = resolveProjectRecovery(primary, backupRecords);

  if (resolution.project && !resolution.recovered) {
    if (resolution.migrated) {
      setStorageNotice({
        type: 'project-migrated',
        status: 'success',
        projectId: id,
        fromVersion: resolution.fromVersion,
        toVersion: PROJECT_FORMAT_VERSION,
        createdAt: new Date().toISOString(),
      });
    }
    return resolution.project;
  }

  const damaged = await preserveDamagedProject(id, primary, resolution.primaryError);
  if (resolution.project && resolution.recovered) {
    const staged = stageRecoveredProject(resolution.project);
    setStorageNotice({
      type: 'startup-recovery',
      status: 'recovered',
      projectId: id,
      backupId: resolution.backupId,
      damagedRecordId: damaged.id,
      error: resolution.primaryError,
      requiresAcceptance: true,
      createdAt: new Date().toISOString(),
    });
    return staged;
  }

  setStorageNotice({
    type: 'startup-recovery',
    status: 'unrecoverable',
    projectId: id,
    damagedRecordId: damaged.id,
    error: resolution.primaryError,
    createdAt: new Date().toISOString(),
  });
  return null;
}

export function resolveProjectRecovery(primary, backupRecords = []) {
  const fromVersion = detectedFormatVersion(primary);
  try {
    return {
      project: normalizeProject(primary),
      recovered: false,
      migrated: Number.isInteger(fromVersion) && fromVersion < PROJECT_FORMAT_VERSION,
      fromVersion,
      backupId: null,
      primaryError: null,
    };
  } catch (error) {
    const primaryError = error instanceof Error ? error.message : String(error);
    for (const record of [...backupRecords].sort(compareBackupRecords)) {
      try {
        return {
          project: normalizeProject(record.project),
          recovered: true,
          migrated: false,
          fromVersion: detectedFormatVersion(record.project),
          backupId: record.id,
          primaryError,
        };
      } catch {
        // Continue until a valid recovery point is found.
      }
    }
    return {
      project: null,
      recovered: false,
      migrated: false,
      fromVersion,
      backupId: null,
      primaryError,
    };
  }
}

export function getRecentProjectId() {
  return safeStorageGet(RECENT_KEY) ?? memoryRecentId;
}

export function peekStorageNotice() {
  const raw = safeStorageGet(STORAGE_NOTICE_KEY);
  if (raw) {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return clone(memoryStorageNotice);
}

export function consumeStorageNotice() {
  const notice = peekStorageNotice();
  memoryStorageNotice = null;
  safeStorageRemove(STORAGE_NOTICE_KEY);
  return notice;
}

export async function listLocalProjects() {
  const merged = new Map([...memoryProjects.entries()].map(([id, project]) => [id, clone(project)]));
  try {
    const stored = await withDatabase((db) => transactionPromise(db, PROJECT_STORE, 'readonly', (store) => store.getAll()));
    for (const project of stored ?? []) {
      if (!sessionOnlyProjects.has(project.id)) merged.set(project.id, project);
    }
  } catch {
    // Use the in-memory cache.
  }
  return [...merged.values()]
    .map((project) => ({
      id: project.id,
      name: project.name,
      updatedAt: project.updatedAt,
      revision: project.revision ?? 0,
      formatVersion: project.formatVersion ?? null,
      sources: project.sources?.length ?? 0,
      queries: project.queries?.length ?? 0,
      pendingRecovery: pendingRecoveredProjects.has(project.id),
    }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

export async function createProjectBackup(project, reason = 'manual', options = {}) {
  if (!project?.id) throw new Error('Cannot back up a project without a stable project ID.');
  const normalized = normalizeProject(project);
  const record = {
    id: createId('backup'),
    projectId: normalized.id,
    projectName: normalized.name ?? 'Untitled Flowbook',
    createdAt: new Date().toISOString(),
    ordinal: `${Date.now().toString().padStart(13, '0')}-${(++backupSequence).toString().padStart(6, '0')}`,
    reason: String(reason || 'manual').slice(0, 120),
    revision: Number.isInteger(normalized.revision) ? normalized.revision : 0,
    formatVersion: normalized.formatVersion ?? null,
    updatedAt: normalized.updatedAt ?? null,
    contentSignature: projectContentSignature(normalized),
    project: clone(normalized),
  };
  memoryBackups.set(record.id, clone(record));
  try {
    await withDatabase((db) => transactionPromise(db, BACKUP_STORE, 'readwrite', (store) => store.put(record)));
  } catch {
    // The in-memory recovery point remains available for this session.
  }
  const limit = normalizeBackupLimit(options.limit ?? normalized.settings?.backupLimit);
  await pruneProjectBackups(normalized.id, limit);
  return backupMetadata(record);
}

export async function listProjectBackups(projectId, options = {}) {
  if (!projectId) return [];
  const merged = new Map();
  for (const record of memoryBackups.values()) {
    if (record.projectId === projectId) merged.set(record.id, clone(record));
  }
  try {
    const records = await withDatabase((db) => transactionPromise(db, BACKUP_STORE, 'readonly', (store) => {
      if (store.indexNames.contains('projectId')) return store.index('projectId').getAll(projectId);
      return store.getAll();
    }));
    for (const record of records ?? []) {
      if (record.projectId === projectId) merged.set(record.id, record);
    }
  } catch {
    // Use the in-memory recovery points.
  }
  return [...merged.values()]
    .sort(compareBackupRecords)
    .map((record) => options.includeProject ? clone(record) : backupMetadata(record));
}

export async function loadProjectBackup(projectId, backupId) {
  if (!projectId || !backupId) return null;
  const memory = memoryBackups.get(backupId);
  if (memory?.projectId === projectId) return clone(memory.project);
  try {
    const record = await withDatabase((db) => transactionPromise(db, BACKUP_STORE, 'readonly', (store) => store.get(backupId)));
    if (record?.projectId === projectId) {
      memoryBackups.set(record.id, clone(record));
      return clone(record.project);
    }
  } catch {
    // No persistent backup is available.
  }
  return null;
}

export async function restoreProjectBackup(projectId, backupId) {
  const restoredInput = await loadProjectBackup(projectId, backupId);
  if (!restoredInput) throw new Error('Recovery point not found.');
  const restored = normalizeProject(restoredInput);
  const currentInput = await loadProjectLocal(projectId);
  if (currentInput) {
    try {
      const current = normalizeProject(currentInput);
      await createProjectBackup(current, 'before-restore', { limit: current.settings?.backupLimit });
      restored.revision = Math.max(current.revision ?? 0, restored.revision ?? 0) + 1;
    } catch (error) {
      await preserveDamagedProject(projectId, currentInput, error);
      restored.revision = (restored.revision ?? 0) + 1;
    }
  }
  pendingRecoveredProjects.delete(projectId);
  restored.id = projectId;
  restored.updatedAt = new Date().toISOString();
  await saveProjectLocal(restored, { createBackup: false, acceptRecovery: true });
  setStorageNotice({
    type: 'backup-restored',
    status: 'success',
    projectId,
    backupId,
    createdAt: new Date().toISOString(),
  });
  return restored;
}

export async function deleteProjectBackup(projectId, backupId) {
  const memory = memoryBackups.get(backupId);
  if (memory?.projectId === projectId) memoryBackups.delete(backupId);
  try {
    const record = await withDatabase((db) => transactionPromise(db, BACKUP_STORE, 'readonly', (store) => store.get(backupId)));
    if (record?.projectId === projectId) {
      await withDatabase((db) => transactionPromise(db, BACKUP_STORE, 'readwrite', (store) => store.delete(backupId)));
    }
  } catch {
    // The in-memory copy is already removed.
  }
}

export async function clearProjectBackups(projectId) {
  for (const [id, record] of memoryBackups.entries()) {
    if (record.projectId === projectId) memoryBackups.delete(id);
  }
  try {
    const records = await withDatabase((db) => transactionPromise(db, BACKUP_STORE, 'readonly', (store) => {
      if (store.indexNames.contains('projectId')) return store.index('projectId').getAll(projectId);
      return store.getAll();
    }));
    const matching = (records ?? []).filter((record) => record.projectId === projectId);
    if (matching.length) {
      await withDatabase((db) => transactionPromise(db, BACKUP_STORE, 'readwrite', (store) => {
        for (const record of matching) store.delete(record.id);
      }));
    }
  } catch {
    // The in-memory copies are already removed.
  }
}

export async function listDamagedProjects(projectId = null, options = {}) {
  const merged = new Map();
  for (const record of memoryDamagedProjects.values()) {
    if (!projectId || record.projectId === projectId) merged.set(record.id, clone(record));
  }
  try {
    const records = await withDatabase((db) => transactionPromise(db, DAMAGED_STORE, 'readonly', (store) => {
      if (projectId && store.indexNames.contains('projectId')) return store.index('projectId').getAll(projectId);
      return store.getAll();
    }));
    for (const record of records ?? []) {
      if (!projectId || record.projectId === projectId) merged.set(record.id, record);
    }
  } catch {
    // Use the in-memory damaged-project records.
  }
  return [...merged.values()]
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((record) => options.includeProject ? clone(record) : damagedMetadata(record));
}

export async function loadDamagedProject(recordId) {
  if (!recordId) return null;
  if (memoryDamagedProjects.has(recordId)) return clone(memoryDamagedProjects.get(recordId));
  try {
    const record = await withDatabase((db) => transactionPromise(db, DAMAGED_STORE, 'readonly', (store) => store.get(recordId)));
    if (record) {
      memoryDamagedProjects.set(record.id, clone(record));
      return clone(record);
    }
  } catch {
    // No persistent damaged-project record is available.
  }
  return null;
}

export async function deleteDamagedProject(recordId) {
  memoryDamagedProjects.delete(recordId);
  try {
    await withDatabase((db) => transactionPromise(db, DAMAGED_STORE, 'readwrite', (store) => store.delete(recordId)));
  } catch {
    // The in-memory record is already removed.
  }
}

export async function deleteLocalProject(projectId) {
  memoryProjects.delete(projectId);
  sessionOnlyProjects.delete(projectId);
  pendingRecoveredProjects.delete(projectId);
  if (memoryRecentId === projectId) memoryRecentId = null;
  try {
    await withDatabase((db) => transactionPromise(db, PROJECT_STORE, 'readwrite', (store) => store.delete(projectId)));
  } catch {
    // The in-memory copy is already deleted.
  }
  await clearProjectBackups(projectId);
  if (safeStorageGet(RECENT_KEY) === projectId) safeStorageRemove(RECENT_KEY);
}

async function preserveDamagedProject(projectId, project, error) {
  const record = {
    id: createId('damaged'),
    projectId,
    createdAt: new Date().toISOString(),
    error: error instanceof Error ? error.message : String(error ?? 'Unknown project error'),
    project: safeClone(project),
  };
  memoryDamagedProjects.set(record.id, clone(record));
  try {
    await withDatabase((db) => transactionPromise(db, DAMAGED_STORE, 'readwrite', (store) => store.put(record)));
  } catch {
    // The in-memory damaged-project record remains available for this session.
  }
  return damagedMetadata(record);
}

async function pruneProjectBackups(projectId, limit) {
  const records = await listProjectBackups(projectId, { includeProject: true });
  const excess = records.slice(normalizeBackupLimit(limit));
  for (const record of excess) await deleteProjectBackup(projectId, record.id);
}

function backupMetadata(record) {
  const project = record.project ?? {};
  return {
    id: record.id,
    projectId: record.projectId,
    projectName: record.projectName,
    createdAt: record.createdAt,
    ordinal: record.ordinal ?? null,
    reason: record.reason,
    revision: record.revision,
    formatVersion: record.formatVersion,
    updatedAt: record.updatedAt,
    contentSignature: record.contentSignature,
    sources: project.sources?.length ?? 0,
    queries: project.queries?.length ?? 0,
    refreshRuns: project.refreshRuns?.length ?? 0,
  };
}

function damagedMetadata(record) {
  return {
    id: record.id,
    projectId: record.projectId,
    createdAt: record.createdAt,
    error: record.error,
  };
}

function compareBackupRecords(a, b) {
  const created = String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''));
  if (created !== 0) return created;
  const ordinal = String(b.ordinal ?? '').localeCompare(String(a.ordinal ?? ''));
  if (ordinal !== 0) return ordinal;
  return String(b.id ?? '').localeCompare(String(a.id ?? ''));
}

function detectedFormatVersion(project) {
  const explicit = Number(project?.formatVersion);
  if (Number.isInteger(explicit)) return explicit;
  if (Array.isArray(project?.sources) && Array.isArray(project?.queries)) return 1;
  return null;
}

function normalizeBackupLimit(value) {
  const number = Number(value);
  if (!Number.isInteger(number)) return DEFAULT_BACKUP_LIMIT;
  return Math.min(100, Math.max(1, number));
}

function safeClone(value) {
  try { return clone(value); } catch { return String(value); }
}

function setStorageNotice(notice) {
  memoryStorageNotice = clone(notice);
  safeStorageSet(STORAGE_NOTICE_KEY, JSON.stringify(notice));
}

async function withDatabase(action) {
  const db = await openDatabase();
  try {
    return await action(db);
  } finally {
    db.close();
  }
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error('IndexedDB is unavailable.'));
      return;
    }
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PROJECT_STORE)) db.createObjectStore(PROJECT_STORE);
      if (!db.objectStoreNames.contains(BACKUP_STORE)) {
        const backups = db.createObjectStore(BACKUP_STORE, { keyPath: 'id' });
        backups.createIndex('projectId', 'projectId', { unique: false });
        backups.createIndex('createdAt', 'createdAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(DAMAGED_STORE)) {
        const damaged = db.createObjectStore(DAMAGED_STORE, { keyPath: 'id' });
        damaged.createIndex('projectId', 'projectId', { unique: false });
        damaged.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Unable to open local project database.'));
  });
}

function transactionPromise(db, storeName, mode, action) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const store = transaction.objectStore(storeName);
    let request;
    try {
      request = action(store);
    } catch (error) {
      reject(error);
      return;
    }
    transaction.oncomplete = () => resolve(request?.result);
    transaction.onerror = () => reject(transaction.error ?? request?.error ?? new Error('Local project transaction failed.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Local project transaction was aborted.'));
  });
}

function safeStorageGet(key) {
  try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; }
}

function safeStorageSet(key, value) {
  try { globalThis.localStorage?.setItem(key, value); } catch { /* restricted origin */ }
}

function safeStorageRemove(key) {
  try { globalThis.localStorage?.removeItem(key); } catch { /* restricted origin */ }
}
