import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyProject, touchProject } from '../web/core/workbook.js';
import { clone } from '../web/core/utils.js';
import {
  ProjectSaveIntegrityError,
  persistProjectWithIntegrity,
} from '../web/core/project-save-integrity.js';

function projectPair() {
  const original = createEmptyProject('Original');
  const published = clone(original);
  published.name = 'Published';
  touchProject(published, '2026-09-07T19:00:00.000Z');
  return { original, published };
}

test('verified save requires the stored project to still match the refresh starting point', async () => {
  const { original, published } = projectPair();
  let stored = clone(original);
  let saves = 0;
  const result = await persistProjectWithIntegrity({
    originalProject: original,
    publishedProject: published,
    loadProject: async () => clone(stored),
    saveProject: async (project) => {
      saves += 1;
      stored = clone(project);
      return { pendingRecovery: false, persisted: true, storage: 'indexeddb' };
    },
  });
  assert.equal(result.verified, true);
  assert.equal(saves, 1);
  assert.equal(stored.name, 'Published');
});

test('a concurrent authoritative edit rejects a stale refresh before save', async () => {
  const { original, published } = projectPair();
  const concurrent = clone(original);
  concurrent.name = 'Edited while refresh was running';
  touchProject(concurrent, '2026-09-07T19:15:00.000Z');
  let saves = 0;
  await assert.rejects(
    () => persistProjectWithIntegrity({
      originalProject: original,
      publishedProject: published,
      loadProject: async () => clone(concurrent),
      saveProject: async () => { saves += 1; },
    }),
    (error) => error instanceof ProjectSaveIntegrityError
      && error.code === 'project_save_integrity_stale_project',
  );
  assert.equal(saves, 0);
});

test('a resolved save is rejected when the reloaded project does not match the candidate', async () => {
  const { original, published } = projectPair();
  const stored = clone(original);
  let saves = 0;
  await assert.rejects(
    () => persistProjectWithIntegrity({
      originalProject: original,
      publishedProject: published,
      loadProject: async () => clone(stored),
      saveProject: async () => {
        saves += 1;
        return { pendingRecovery: false, persisted: true, storage: 'indexeddb' };
      },
    }),
    (error) => error instanceof ProjectSaveIntegrityError
      && error.code === 'project_save_integrity_unverified',
  );
  assert.equal(saves, 1);
});

test('staged recovery blocks verified publication', async () => {
  const { original, published } = projectPair();
  let stored = clone(original);
  await assert.rejects(
    () => persistProjectWithIntegrity({
      originalProject: original,
      publishedProject: published,
      loadProject: async () => clone(stored),
      saveProject: async (project) => {
        stored = clone(project);
        return { pendingRecovery: true };
      },
    }),
    (error) => error instanceof ProjectSaveIntegrityError
      && error.code === 'project_save_integrity_recovery_pending',
  );
});

test('revision and updatedAt drift alone do not create a false stale-write conflict', async () => {
  const { original, published } = projectPair();
  const current = clone(original);
  current.revision += 99;
  current.updatedAt = '2026-09-07T19:30:00.000Z';
  let stored = clone(current);
  const result = await persistProjectWithIntegrity({
    originalProject: original,
    publishedProject: published,
    loadProject: async () => clone(stored),
    saveProject: async (project) => {
      stored = clone(project);
      return { pendingRecovery: false, persisted: true, storage: 'indexeddb' };
    },
  });
  assert.equal(result.verified, true);
});

test('a matching session-memory reload cannot verify durable publication', async () => {
  const { original, published } = projectPair();
  let stored = clone(original);
  await assert.rejects(() => persistProjectWithIntegrity({
    originalProject: original,
    publishedProject: published,
    loadProject: async () => clone(stored),
    saveProject: async (project) => {
      stored = clone(project);
      return { pendingRecovery: false, persisted: false, storage: 'session-memory' };
    },
  }), (error) => error.code === 'project_save_integrity_session_only');
  assert.equal(stored.name, published.name);
});

test('verification freezes the intended candidate before calling save', async () => {
  const { original, published } = projectPair();
  let stored = clone(original);
  await assert.rejects(() => persistProjectWithIntegrity({
    originalProject: original,
    publishedProject: published,
    loadProject: async () => clone(stored),
    saveProject: async (project) => {
      project.name = 'Unexpected save-time mutation';
      stored = clone(project);
      return { pendingRecovery: false, persisted: true, storage: 'indexeddb' };
    },
  }), (error) => error.code === 'project_save_integrity_unverified');
});

for (const stage of ['save', 'load']) {
  test(stage + ' failures have readable, path-free integrity errors', async () => {
    const { original, published } = projectPair();
    const privateDetail = ['private-fixture', 'project-record'].join(String.fromCharCode(92));
    await assert.rejects(() => persistProjectWithIntegrity({
      originalProject: original,
      publishedProject: published,
      loadProject: async () => {
        if (stage === 'load') throw new Error(privateDetail);
        return clone(original);
      },
      saveProject: async () => { throw new Error(privateDetail); },
    }), (error) => {
      assert.equal(error.code, 'project_save_integrity_' + stage + '_failed');
      assert.equal(error.message.includes(privateDetail), false);
      assert.ok(error.message.length > 20);
      return true;
    });
  });
}

test('an unspecified save outcome fails closed even when memory matches', async () => {
  const { original, published } = projectPair();
  let stored = clone(original);
  await assert.rejects(() => persistProjectWithIntegrity({
    originalProject: original,
    publishedProject: published,
    loadProject: async () => clone(stored),
    saveProject: async (project) => { stored = clone(project); },
  }), (error) => error.code === 'project_save_integrity_unverified');
});
