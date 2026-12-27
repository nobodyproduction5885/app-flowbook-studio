import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyProject, parseProject, touchProject } from '../web/core/workbook.js';
import {
  acceptRecoveredProject,
  consumeStorageNotice,
  createProjectBackup,
  deleteLocalProject,
  deleteProjectBackup,
  isRecoveredProjectPending,
  listLocalProjects,
  listProjectBackups,
  loadProjectBackup,
  loadProjectLocal,
  resolveProjectRecovery,
  restoreProjectBackup,
  saveProjectLocal,
  stageRecoveredProject,
} from '../web/core/storage.js';

test('local persistence creates deduplicated recovery points before authoritative changes', async () => {
  const project = createEmptyProject('Recovery test');
  await saveProjectLocal(project);
  assert.equal((await listProjectBackups(project.id)).length, 0);

  project.name = 'Recovery test renamed';
  touchProject(project, '2026-08-24T12:00:00.000Z');
  const saved = await saveProjectLocal(project, { reason: 'rename' });
  assert.ok(saved.backupCreated);
  let backups = await listProjectBackups(project.id);
  assert.equal(backups.length, 1);
  assert.equal(backups[0].reason, 'rename');

  const previous = await loadProjectBackup(project.id, backups[0].id);
  assert.equal(previous.name, 'Recovery test');
  assert.equal(parseProject(JSON.stringify(previous)).name, 'Recovery test');

  project.ui.tableSearch = 'local-only';
  project.active.view = 'settings';
  await saveProjectLocal(project, { reason: 'ui-only' });
  backups = await listProjectBackups(project.id);
  assert.equal(backups.length, 1);
  assert.equal((await loadProjectLocal(project.id)).ui.tableSearch, 'local-only');

  await deleteLocalProject(project.id);
  assert.equal(await loadProjectLocal(project.id), null);
  assert.equal((await listProjectBackups(project.id)).length, 0);
});

test('manual recovery points are pruned to the configured limit and can be deleted', async () => {
  const project = createEmptyProject('Backup limit');
  project.settings.backupLimit = 2;
  const first = await createProjectBackup(project, 'first', { limit: 2 });
  project.name = 'Second';
  touchProject(project, '2026-08-24T12:00:01.000Z');
  await createProjectBackup(project, 'second', { limit: 2 });
  project.name = 'Third';
  touchProject(project, '2026-08-24T12:00:02.000Z');
  await createProjectBackup(project, 'third', { limit: 2 });

  const backups = await listProjectBackups(project.id);
  assert.equal(backups.length, 2);
  assert.deepEqual(backups.map((backup) => backup.reason), ['third', 'second']);
  assert.equal(await loadProjectBackup(project.id, first.id), null);

  await deleteProjectBackup(project.id, backups[0].id);
  assert.equal((await listProjectBackups(project.id)).length, 1);
  await deleteLocalProject(project.id);
});

test('disabling automatic recovery still preserves the previously enabled state once', async () => {
  const project = createEmptyProject('Disable recovery');
  await saveProjectLocal(project);
  project.settings.autoBackup = false;
  touchProject(project, '2026-08-24T12:00:00.000Z');
  await saveProjectLocal(project, { reason: 'disable-auto-backup' });
  let backups = await listProjectBackups(project.id);
  assert.equal(backups.length, 1);
  assert.equal((await loadProjectBackup(project.id, backups[0].id)).settings.autoBackup, true);

  project.name = 'No automatic backup';
  touchProject(project, '2026-08-24T12:00:01.000Z');
  await saveProjectLocal(project, { reason: 'rename-with-backups-off' });
  backups = await listProjectBackups(project.id);
  assert.equal(backups.length, 1);
  await deleteLocalProject(project.id);
});

test('recovery selection uses the newest valid backup when the primary is invalid', () => {
  const valid = createEmptyProject('Valid recovery point');
  const invalid = { ...valid, kind: 'not-a-flowbook-project' };
  const alsoInvalid = { ...valid, id: 'unsafe id with spaces' };
  const resolution = resolveProjectRecovery(invalid, [
    { id: 'backup_invalid', createdAt: '2026-08-24T12:00:02.000Z', ordinal: '2', project: alsoInvalid },
    { id: 'backup_valid', createdAt: '2026-08-24T12:00:01.000Z', ordinal: '1', project: valid },
  ]);

  assert.equal(resolution.recovered, true);
  assert.equal(resolution.backupId, 'backup_valid');
  assert.equal(resolution.project.name, 'Valid recovery point');
  assert.match(resolution.primaryError, /expected "flowbook-project"|expected flowbook-project/i);
});

test('recovery selection reports an unrecoverable invalid primary without a valid backup', () => {
  const valid = createEmptyProject('Broken project');
  const resolution = resolveProjectRecovery(
    { ...valid, formatVersion: 999 },
    [{ id: 'invalid', createdAt: '2026-08-24T12:00:00.000Z', project: { broken: true } }],
  );

  assert.equal(resolution.project, null);
  assert.equal(resolution.recovered, false);
  assert.match(resolution.primaryError, /unsupported flowbook format 999/i);
});

test('staged startup recovery is not authoritative until explicitly accepted', async () => {
  const primary = createEmptyProject('Damaged primary placeholder');
  await saveProjectLocal(primary);

  const recovered = { ...primary, name: 'Recovered project' };
  stageRecoveredProject(recovered);
  assert.equal(isRecoveredProjectPending(primary.id), true);

  const automaticSave = await saveProjectLocal(recovered, { reason: 'startup-persist' });
  assert.equal(automaticSave.pendingRecovery, true);
  assert.equal(isRecoveredProjectPending(primary.id), true);
  assert.equal((await listLocalProjects()).find((item) => item.id === primary.id).name, 'Damaged primary placeholder');

  await acceptRecoveredProject(recovered);
  assert.equal(isRecoveredProjectPending(primary.id), false);
  assert.equal((await listLocalProjects()).find((item) => item.id === primary.id).name, 'Recovered project');
  assert.equal((await loadProjectLocal(primary.id)).name, 'Recovered project');
  assert.equal(consumeStorageNotice().type, 'startup-recovery-accepted');
  await deleteLocalProject(primary.id);
});

test('restoring a recovery point preserves the displaced current project first', async () => {
  const project = createEmptyProject('Original');
  await saveProjectLocal(project);
  const originalBackup = await createProjectBackup(project, 'manual-original');

  project.name = 'Current edited project';
  touchProject(project, '2026-08-24T12:00:00.000Z');
  await saveProjectLocal(project, { createBackup: false });

  const restored = await restoreProjectBackup(project.id, originalBackup.id);
  assert.equal(restored.name, 'Original');
  assert.ok(restored.revision > project.revision);

  const backups = await listProjectBackups(project.id);
  assert.ok(backups.some((backup) => backup.reason === 'before-restore'));
  assert.equal((await loadProjectLocal(project.id)).name, 'Original');

  const notice = consumeStorageNotice();
  assert.equal(notice.type, 'backup-restored');
  assert.equal(notice.backupId, originalBackup.id);
  await deleteLocalProject(project.id);
});

function storageDatabase(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const stores = new Map(['projects', 'backups', 'damaged-projects'].map((name) => [name, new Map()]));
  const control = { failWrites: false, failReads: false, commits: 0 };
  const db = {
    close() {},
    transaction(name, mode) {
      if (name === 'projects' && mode === 'readonly' && control.failReads) throw new Error('Synthetic project read failure');
      const values = stores.get(name);
      const tx = { objectStore: () => store };
      function request(result, write) {
        const request = { result: structuredClone(result) };
        queueMicrotask(() => {
          if (name === 'projects' && mode === 'readwrite' && control.failWrites) {
            tx.onabort?.();
          } else {
            write?.();
            if (name === 'projects' && mode === 'readwrite') control.commits += 1;
            tx.oncomplete?.();
          }
        });
        return request;
      }
      const store = {
        indexNames: { contains: () => false },
        get: (id) => request(values.get(id)),
        getAll: () => request([...values.values()]),
        put: (value, id = value.id) => request(id, () => values.set(id, structuredClone(value))),
        delete: (id) => request(undefined, () => values.delete(id)),
      };
      return tx;
    },
  };
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: {
    open() {
      const request = { result: db };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'indexedDB', original);
    else delete globalThis.indexedDB;
  });
  return { control, projects: stores.get('projects') };
}

test('a project transaction must commit before local storage is reported as persisted', async (t) => {
  const { control, projects } = storageDatabase(t);
  const project = createEmptyProject('Durable project');
  const result = await saveProjectLocal(project);
  assert.equal(result.persisted, true);
  assert.equal(result.storage, 'indexeddb');
  assert.equal(result.pendingRecovery, false);
  assert.equal(control.commits, 1);
  assert.equal(projects.get(project.id).name, project.name);
  assert.equal((await loadProjectLocal(project.id, { requirePersisted: true })).name, project.name);
  await deleteLocalProject(project.id);
});

test('a failed project write preserves session edits even when reads return an older durable project', async (t) => {
  const { control, projects } = storageDatabase(t);
  const project = createEmptyProject('Old durable project');
  await saveProjectLocal(project);
  project.name = 'New session-only edit';
  control.failWrites = true;
  const result = await saveProjectLocal(project, { createBackup: false });
  assert.equal(result.persisted, false);
  assert.equal(result.storage, 'session-memory');
  assert.equal(result.pendingRecovery, false);
  assert.equal(projects.get(project.id).name, 'Old durable project');
  assert.equal((await loadProjectLocal(project.id)).name, 'New session-only edit');
  assert.equal((await listLocalProjects()).find((item) => item.id === project.id).name, 'New session-only edit');
  assert.equal((await loadProjectLocal(project.id, { requirePersisted: true })).name, 'Old durable project');
  assert.equal((await loadProjectLocal(project.id)).name, 'New session-only edit');
  control.failWrites = false;
  const retried = await saveProjectLocal(project, { createBackup: false });
  assert.equal(retried.persisted, true);
  assert.equal((await loadProjectLocal(project.id, { requirePersisted: true })).name, 'New session-only edit');
  control.failReads = true;
  assert.equal(await loadProjectLocal(project.id, { requirePersisted: true }), null);
  assert.equal((await loadProjectLocal(project.id)).name, 'New session-only edit');
  control.failReads = false;
  await deleteLocalProject(project.id);
});

test('unavailable IndexedDB reports session-only success without discarding the project', async () => {
  const project = createEmptyProject('Session project');
  const result = await saveProjectLocal(project);
  assert.equal(result.persisted, false);
  assert.equal(result.storage, 'session-memory');
  assert.equal((await loadProjectLocal(project.id)).name, project.name);
  assert.equal(await loadProjectLocal(project.id, { requirePersisted: true }), null);
  await deleteLocalProject(project.id);
});

test('staged recovery is explicitly distinct from both durable and session-only saves', async (t) => {
  const { projects } = storageDatabase(t);
  const project = createEmptyProject('Authoritative primary');
  await saveProjectLocal(project);
  const staged = { ...project, name: 'Staged recovery' };
  stageRecoveredProject(staged);
  const result = await saveProjectLocal(staged);
  assert.equal(result.persisted, false);
  assert.equal(result.storage, 'staged-recovery');
  assert.equal(result.pendingRecovery, true);
  assert.equal(projects.get(project.id).name, 'Authoritative primary');
  assert.equal(await loadProjectLocal(project.id, { requirePersisted: true }), null);
  await deleteLocalProject(project.id);
});
