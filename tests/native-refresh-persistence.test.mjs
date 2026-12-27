import test from 'node:test';
import assert from 'node:assert/strict';
import { persistPublishedNativeRefresh, runTransactionalNativeRefresh } from '../web/core/native-refresh-bridge.js';
import { createNativeAutoRefreshController } from '../web/core/native-auto-refresh.js';
import { createSampleProject, getCurrentSnapshot, getMaterializedTable, replaceSourceVersion } from '../web/core/workbook.js';
import { projectContentSignature } from '../web/core/project-format.js';
import { makeRowKey, setOverlayValue } from '../web/core/reconcile.js';
import { clone } from '../web/core/utils.js';

const bindingId = 'native_binding_0123456789abcdef';

async function harness(route, failure = null) {
  const original = await createSampleProject();
  const source = original.sources[0];
  let stored = clone(original);
  const events = [];
  let link = {
    projectId: original.id, sourceId: source.id, bindingId,
    fileName: source.fileName, linkedAt: '2026-09-07T12:00:00.000Z', lastRefresh: null,
  };
  let release;
  let started;
  const outstanding = new Promise((resolve) => { release = resolve; });
  const nativeStarted = new Promise((resolve) => { started = resolve; });
  const rows = clone(source.rows);
  rows[0].invoice_amount = '9900.00';
  const snapshot = {
    bindingId, snapshotHandle: bindingId + '_snapshot_0000000000000002',
    sourceFingerprint: 'a'.repeat(16), artifactFingerprint: 'b'.repeat(16),
    fileName: source.fileName, generation: 2,
    rowCount: rows.length, columnCount: source.columns.length,
    columns: source.columns.map((name) => ({ name, dataType: 'text' })),
  };
  const adapter = {
    async status() { return { bindings: [{ bindingId, sourceAvailable: true }], snapshots: [] }; },
    async refresh() {
      events.push('native');
      started();
      await outstanding;
      return snapshot;
    },
    async page({ offset, limit }) {
      return { ...snapshot, totalRows: rows.length,
        rows: rows.slice(offset, offset + limit).map((row) => source.columns.map((column) => row[column] == null ? null : String(row[column]))),
      };
    },
  };
  const loadProject = async (_id, options) => {
    events.push(options?.requirePersisted ? 'reload-persisted' : 'reload-current');
    if (failure === 'read' && options?.requirePersisted) return null;
    return clone(stored);
  };
  const saveProject = async (project) => {
    events.push('save');
    if (failure === 'reject') throw new Error('Synthetic persistence rejection');
    if (failure === 'staged') return { pendingRecovery: true, persisted: false, storage: 'staged-recovery' };
    if (failure !== 'different') stored = clone(project);
    return { pendingRecovery: false, persisted: failure !== 'session', storage: failure === 'session' ? 'session-memory' : 'indexeddb' };
  };
  const links = { get: () => clone(link), set: (value) => {
    events.push('link');
    if (failure === 'link') throw new Error('Local link summary unavailable.');
    link = clone(value);
  } };
  const publishCandidate = (project, sourceId, input) => replaceSourceVersion(project, sourceId, input, {
    refreshDate: '2026-09-07T12:00:00.000Z', allowUnsafeKey: false,
  });
  const controller = createNativeAutoRefreshController({ adapter, links, loadProject, saveProject, publishCandidate });
  async function run() {
    if (route === 'C5') return controller.route({ project: original, queryId: original.active.queryId });
    const result = await runTransactionalNativeRefresh({ project: original, sourceId: source.id, bindingId, adapter, publishCandidate });
    assert.equal(result.ok, true);
    const persistence = await persistPublishedNativeRefresh({
      originalProject: original, project: result.project, loadProject, saveProject,
      updateLink: () => links.set({ ...link, lastRefresh: result.linkRefresh }),
    });
    return { ...result, ...persistence };
  }
  return {
    original, events, run, release, nativeStarted,
    stored: () => clone(stored), link: () => clone(link),
    editOverlay() {
      const query = stored.queries[0];
      const key = makeRowKey(getMaterializedTable(stored).rows[0], query.table.keyColumns);
      query.table.overlays = setOverlayValue(query.table.overlays, key, 'overlay_note', 'Review completed during refresh');
      // The controller must also detach from its caller's mutable project.
      if (route === 'C5') original.queries[0].table.overlays = clone(query.table.overlays);
      // Deliberately do not touch revision/updatedAt: content is the authority.
      return { key, project: clone(stored) };
    },
  };
}

for (const route of ['explicit', 'C5']) {
  test(route + ': verified persistence reloads before advancing the link summary', async () => {
    const h = await harness(route);
    h.release();
    const result = await h.run();
    assert.equal(result.ok, true);
    assert.deepEqual(h.events, ['native', 'reload-current', 'save', 'reload-persisted', 'link']);
    assert.equal(h.link().lastRefresh.generation, 2);
    assert.equal(projectContentSignature(h.stored()), projectContentSignature(result.project));
  });

  test(route + ': an overlay edit during native work keeps the newer snapshot authoritative', async () => {
    const h = await harness(route);
    const before = projectContentSignature(h.original);
    const pending = h.run();
    await h.nativeStarted;
    const edited = h.editOverlay();
    assert.notEqual(projectContentSignature(edited.project), before);
    assert.equal(edited.project.revision, h.original.revision);
    h.release();
    if (route === 'C5') {
      const result = await pending;
      assert.equal(result.route, 'blocked');
      assert.equal(result.handled, true); // Integration must not dispatch its browser fallback.
      assert.equal(result.code, 'project_save_integrity_stale_project');
      assert.match(result.error, /project changed while refresh was running/i);
    } else {
      await assert.rejects(pending, (error) => error.code === 'project_save_integrity_stale_project');
    }
    assert.deepEqual(h.events, ['native', 'reload-current']);
    assert.deepEqual(h.stored(), edited.project);
    assert.deepEqual(getCurrentSnapshot(h.stored()), getCurrentSnapshot(h.original));
    assert.equal(h.stored().queries[0].table.overlays[edited.key].overlay_note, 'Review completed during refresh');
    assert.equal(h.link().lastRefresh, null);
  });

  for (const [failure, code] of [
    ['reject', 'project_save_integrity_save_failed'],
    ['different', 'project_save_integrity_unverified'],
    ['staged', 'project_save_integrity_recovery_pending'],
    ['session', 'project_save_integrity_session_only'],
    ['read', 'project_save_integrity_unverified'],
  ]) {
    test(route + ': ' + failure + ' persistence blocks link mutation and browser retry', async () => {
      const h = await harness(route, failure);
      h.release();
      if (route === 'C5') {
        const result = await h.run();
        assert.equal(result.route, 'blocked');
        assert.equal(result.handled, true);
        assert.equal(result.code, code);
      } else {
        await assert.rejects(h.run(), (error) => error.code === code);
      }
      assert.equal(h.events.filter((event) => event === 'native').length, 1);
      assert.equal(h.events.filter((event) => event === 'save').length, 1);
      assert.equal(h.events.includes('link'), false);
      assert.equal(h.link().lastRefresh, null);
      if (['reject', 'different', 'staged'].includes(failure)) assert.deepEqual(h.stored(), h.original);
      if (failure === 'session') assert.notEqual(projectContentSignature(h.stored()), projectContentSignature(h.original));
    });
  }

  test(route + ': a link failure stays a warning after verified project persistence', async () => {
    const h = await harness(route, 'link');
    h.release();
    const result = await h.run();
    assert.equal(result.ok, true);
    assert.equal(result.linkSummarySaved, false);
    assert.equal(result.warning, 'Local link summary unavailable.');
    assert.deepEqual(h.events, ['native', 'reload-current', 'save', 'reload-persisted', 'link']);
  });
}

test('C7 prerequisite uses real published query keys without inventing snapshot fields', async () => {
  const original = await createSampleProject();
  const source = original.sources[0];
  const result = await replaceSourceVersion(original, source.id, source, { allowUnsafeKey: false });
  assert.equal(result.ok, true);
  const publishedQuery = result.project.queries[0];
  assert.deepEqual(publishedQuery.table.keyColumns, ['invoice_id']);
  assert.ok(publishedQuery.snapshots.length > 0);
  for (const snapshot of publishedQuery.snapshots) assert.equal(Object.hasOwn(snapshot, 'keyColumns'), false);
  assert.equal(Object.hasOwn(getCurrentSnapshot(result.project), 'keyColumns'), false);
});
