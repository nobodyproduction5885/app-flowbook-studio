import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_NATIVE_SOURCE_LINKS,
  NativeSourceLinkError,
  createNativeSourceLinkStore,
  reconcileNativeSourceLink,
} from '../web/core/native-source-links.js';

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
    dump() { return Object.fromEntries(values); },
  };
}

function link(overrides = {}) {
  return {
    projectId: 'project_alpha',
    sourceId: 'source_csv',
    bindingId: 'native_binding_0123456789abcdef',
    fileName: 'source.csv',
    linkedAt: '2026-08-28T12:00:00.000Z',
    lastRefresh: null,
    ...overrides,
  };
}

test('machine-local source links persist outside project content', () => {
  const storage = memoryStorage();
  const store = createNativeSourceLinkStore({ storage });
  const saved = store.set(link());
  assert.equal(saved.bindingId, link().bindingId);
  assert.deepEqual(store.get('project_alpha', 'source_csv'), saved);
  const project = { id: 'project_alpha', sources: [{ id: 'source_csv' }] };
  const portable = JSON.stringify(project);
  assert.equal(portable.includes(saved.bindingId), false);
  assert.equal(storage.dump()['flowbook:native-source-links:v1'].includes(saved.bindingId), true);
});

test('link updates preserve one record per project and source', () => {
  const store = createNativeSourceLinkStore({ storage: memoryStorage() });
  store.set(link());
  store.set(link({ bindingId: 'native_binding_fedcba9876543210', fileName: 'replacement.csv' }));
  assert.equal(store.list().length, 1);
  assert.equal(store.get('project_alpha', 'source_csv').fileName, 'replacement.csv');
});

test('refresh metadata is bounded and normalized', () => {
  const store = createNativeSourceLinkStore({ storage: memoryStorage() });
  const saved = store.set(link({
    lastRefresh: {
      snapshotHandle: 'native_binding_0123456789abcdef_snapshot_0000000000000001',
      sourceFingerprint: 'A'.repeat(16),
      artifactFingerprint: 'B'.repeat(16),
      generation: 1,
      rowCount: 120,
      columnCount: 6,
      publishedAt: '2026-08-28T13:00:00Z',
    },
  }));
  assert.equal(saved.lastRefresh.sourceFingerprint, 'a'.repeat(16));
  assert.equal(saved.lastRefresh.artifactFingerprint, 'b'.repeat(16));
  assert.equal(saved.lastRefresh.publishedAt, '2026-08-28T13:00:00.000Z');
});

test('project pruning and clearing remove only machine-local links in scope', () => {
  const store = createNativeSourceLinkStore({ storage: memoryStorage() });
  store.set(link());
  store.set(link({ sourceId: 'source_other', bindingId: 'native_binding_1111111111111111' }));
  store.set(link({ projectId: 'project_beta', bindingId: 'native_binding_2222222222222222' }));
  assert.equal(store.pruneProject('project_alpha', ['source_csv']), 1);
  assert.equal(store.list('project_alpha').length, 1);
  assert.equal(store.clearProject('project_alpha'), 1);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].projectId, 'project_beta');
});

test('link reconciliation distinguishes ready, offline, missing, and unbound states', () => {
  const current = link();
  const ready = reconcileNativeSourceLink(current, {
    bindings: [{ bindingId: current.bindingId, fileName: current.fileName, sourceAvailable: true, snapshotCount: 2 }],
  });
  assert.equal(ready.state, 'ready');
  const offline = reconcileNativeSourceLink(current, {
    bindings: [{ bindingId: current.bindingId, fileName: current.fileName, sourceAvailable: false, snapshotCount: 2 }],
  });
  assert.equal(offline.state, 'offline');
  assert.equal(reconcileNativeSourceLink(current, { bindings: [] }).state, 'missing-binding');
  assert.equal(reconcileNativeSourceLink(null, { bindings: [] }).state, 'unbound');
});

test('corrupt, duplicate, unsafe, and excessive stores fail closed', () => {
  const invalidJson = createNativeSourceLinkStore({ storage: memoryStorage({ 'flowbook:native-source-links:v1': '{' }) });
  assert.throws(() => invalidJson.list(), (error) => error instanceof NativeSourceLinkError && error.code === 'native_source_link_store_invalid');

  const duplicate = JSON.stringify({ version: 1, links: [link(), link()] });
  const duplicateStore = createNativeSourceLinkStore({ storage: memoryStorage({ 'flowbook:native-source-links:v1': duplicate }) });
  assert.throws(() => duplicateStore.list(), (error) => error.code === 'duplicate_native_source_link');

  const store = createNativeSourceLinkStore({ storage: memoryStorage() });
  assert.throws(() => store.set(link({ bindingId: 'unsafe binding' })), (error) => error.code === 'invalid_native_source_link_id');
  for (let index = 0; index < MAX_NATIVE_SOURCE_LINKS; index += 1) {
    store.set(link({
      projectId: `project_${index}`,
      bindingId: `native_binding_${index.toString(16).padStart(16, '0')}`,
    }));
  }
  assert.throws(
    () => store.set(link({ projectId: 'project_overflow', bindingId: 'native_binding_ffffffffffffffff' })),
    (error) => error.code === 'native_source_link_limit',
  );
});
