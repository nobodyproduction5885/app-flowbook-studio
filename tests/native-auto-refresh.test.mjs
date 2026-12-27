import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeAutoRefreshController } from '../web/core/native-auto-refresh.js';

const bindingId = 'native_binding_0123456789abcdef';

function project(sourceOverrides = {}) {
  return {
    id: 'project_alpha',
    revision: 1,
    sources: [{
      id: 'source_csv',
      name: 'Source CSV',
      fileName: 'source.csv',
      format: 'csv',
      rows: [{ id: 'A', value: '1' }],
      columns: ['id', 'value'],
      profile: { skipRows: 0, hasHeader: true, delimiter: ',', sheet: null },
      parts: [],
      batch: null,
      ...sourceOverrides,
    }],
    queries: [
      { id: 'query_main', sourceId: 'source_csv' },
      { id: 'query_second', sourceId: 'source_csv' },
    ],
  };
}

function link(overrides = {}) {
  return {
    projectId: 'project_alpha',
    sourceId: 'source_csv',
    bindingId,
    fileName: 'source.csv',
    linkedAt: '2026-08-29T12:00:00.000Z',
    lastRefresh: null,
    ...overrides,
  };
}

function readyStatus(overrides = {}) {
  return {
    protocolVersion: 1,
    bindingCount: 1,
    snapshotCount: 1,
    bindings: [{
      bindingId,
      fileName: 'source.csv',
      sourceAvailable: true,
      snapshotCount: 1,
      latestSnapshotHandle: `${bindingId}_snapshot_0000000000000001`,
    }],
    snapshots: [],
    unavailable: false,
    ...overrides,
  };
}

function harness(options = {}) {
  let savedProject = null;
  let updatedLink = null;
  let statusCalls = 0;
  let nativeCalls = 0;
  let persistCalls = 0;
  const currentLink = Object.hasOwn(options, 'currentLink') ? options.currentLink : link();
  const links = {
    get() {
      if (options.linkError) throw options.linkError;
      return currentLink;
    },
    set(value) {
      updatedLink = value;
      if (options.linkSetError) throw options.linkSetError;
      return value;
    },
  };
  const adapter = {
    async status() {
      statusCalls += 1;
      if (options.statusError) throw options.statusError;
      return options.status ?? readyStatus();
    },
    async refresh() {},
    async page() {},
  };
  const publishedProject = { ...project(), revision: 2 };
  const nativeResult = options.nativeResult ?? {
    ok: true,
    project: publishedProject,
    rowsRead: 3,
    columnsRead: 2,
    snapshot: {
      snapshotHandle: `${bindingId}_snapshot_0000000000000002`,
      sourceFingerprint: 'a'.repeat(16),
      artifactFingerprint: 'b'.repeat(16),
      fileName: 'source.csv',
      generation: 2,
      rowCount: 3,
      columnCount: 2,
    },
    linkRefresh: {
      snapshotHandle: `${bindingId}_snapshot_0000000000000002`,
      sourceFingerprint: 'a'.repeat(16),
      artifactFingerprint: 'b'.repeat(16),
      generation: 2,
      rowCount: 3,
      columnCount: 2,
      publishedAt: '2026-08-29T13:00:00.000Z',
    },
    publication: { results: [{ ok: true }, { ok: true }] },
  };
  const runNativeRefresh = async (input) => {
    nativeCalls += 1;
    if (options.nativeError) throw options.nativeError;
    assert.equal(input.bindingId, bindingId);
    return nativeResult;
  };
  const persistRefresh = async (input) => {
    persistCalls += 1;
    if (options.persistError) throw options.persistError;
    savedProject = input.project;
    try {
      await input.updateLink();
      return options.persistence ?? { projectSaved: true, linkSummarySaved: true, warning: null };
    } catch (error) {
      return {
        projectSaved: true,
        linkSummarySaved: false,
        warning: error?.message ?? String(error),
      };
    }
  };
  const controller = createNativeAutoRefreshController({
    adapter,
    links,
    publishCandidate: async () => ({ ok: true }),
    loadProject: async () => project(),
    saveProject: async () => ({ pendingRecovery: false, persisted: true, storage: 'indexeddb' }),
    runNativeRefresh,
    persistRefresh,
    verifyNativeFlowPublication: options.verifyNativeFlowPublication ?? (async () => ({
      version: 1,
      mode: 'shadow-verification',
      verifiedQueryCount: 0,
      browserOnlyQueryCount: 2,
      dependentQueryCount: 2,
      verifiedCells: 0,
      outcomes: [],
      passed: true,
    })),
  });
  return {
    controller,
    metrics: () => ({ statusCalls, nativeCalls, persistCalls, savedProject, updatedLink }),
  };
}

test('unlinked sources use the established browser refresh without probing native status', async () => {
  const { controller, metrics } = harness({ currentLink: null });
  const result = await controller.route({ project: project(), queryId: 'query_main' });
  assert.deepEqual(result, {
    route: 'browser', handled: false, ok: null, fallbackReason: null, code: null,
  });
  assert.equal(metrics().statusCalls, 0);
});

test('ineligible linked sources fall back to browser before native status lookup', async () => {
  const { controller, metrics } = harness();
  const result = await controller.route({
    project: project({ format: 'xlsx', fileName: 'source.xlsx' }),
    queryId: 'query_main',
  });
  assert.equal(result.route, 'browser');
  assert.equal(result.code, 'native_refresh_csv_only');
  assert.match(result.fallbackReason, /Browser refresh will be used/);
  assert.equal(metrics().statusCalls, 0);
});

test('unavailable or corrupt machine-local state falls back explicitly to browser', async () => {
  const unavailable = harness({ statusError: { code: 'native_down', message: 'offline' } });
  const statusResult = await unavailable.controller.route({ project: project(), queryId: 'query_main' });
  assert.equal(statusResult.route, 'browser');
  assert.equal(statusResult.code, 'native_down');

  const corrupt = harness({ linkError: { code: 'link_corrupt', message: 'bad link' } });
  const linkResult = await corrupt.controller.route({ project: project(), queryId: 'query_main' });
  assert.equal(linkResult.route, 'browser');
  assert.equal(linkResult.code, 'link_corrupt');
});

test('offline and missing bindings use browser fallback with a visible reason', async () => {
  const offline = harness({
    status: readyStatus({
      bindings: [{ bindingId, fileName: 'source.csv', sourceAvailable: false, snapshotCount: 1 }],
    }),
  });
  const offlineResult = await offline.controller.route({ project: project(), queryId: 'query_main' });
  assert.equal(offlineResult.route, 'browser');
  assert.equal(offlineResult.code, 'native_auto_refresh_offline');
  assert.match(offlineResult.fallbackReason, /offline/);

  const missing = harness({ status: readyStatus({ bindingCount: 0, snapshotCount: 0, bindings: [] }) });
  const missingResult = await missing.controller.route({ project: project(), queryId: 'query_main' });
  assert.equal(missingResult.route, 'browser');
  assert.equal(missingResult.code, 'native_auto_refresh_missing_binding');
});

test('ready bindings publish natively and update the link only after persistence', async () => {
  const { controller, metrics } = harness();
  const result = await controller.route({ project: project(), queryId: 'query_main' });
  assert.equal(result.route, 'native');
  assert.equal(result.ok, true);
  assert.equal(result.rowsRead, 3);
  assert.equal(result.dependentQueryCount, 2);
  assert.equal(result.generation, 2);
  assert.equal(result.linkSummarySaved, true);
  assert.equal(metrics().nativeCalls, 1);
  assert.equal(metrics().persistCalls, 1);
  assert.equal(metrics().savedProject.revision, 2);
  assert.equal(metrics().updatedLink.lastRefresh.generation, 2);
});

test('publication rejection is blocked and never triggers browser fallback or persistence', async () => {
  const { controller, metrics } = harness({
    nativeResult: {
      ok: false,
      error: 'Duplicate stable key.',
      diagnostics: [{ severity: 'error', message: 'Duplicate stable key.' }],
    },
  });
  const result = await controller.route({ project: project(), queryId: 'query_main' });
  assert.equal(result.route, 'blocked');
  assert.equal(result.handled, true);
  assert.equal(result.ok, false);
  assert.match(result.error, /Duplicate stable key/);
  assert.equal(metrics().persistCalls, 0);
});

test('native and persistence exceptions remain blocked with structured diagnostics', async () => {
  const native = harness({ nativeError: { code: 'native_failed', message: 'Native candidate failed.' } });
  const nativeResult = await native.controller.route({ project: project(), queryId: 'query_main' });
  assert.equal(nativeResult.route, 'blocked');
  assert.equal(nativeResult.code, 'native_failed');
  assert.equal(nativeResult.error, 'Native candidate failed.');

  const persistence = harness({ persistError: { code: 'recovery_pending', message: 'Accept recovery first.' } });
  const persistenceResult = await persistence.controller.route({ project: project(), queryId: 'query_main' });
  assert.equal(persistenceResult.route, 'blocked');
  assert.equal(persistenceResult.code, 'recovery_pending');
  assert.equal(persistenceResult.error, 'Accept recovery first.');
});

test('post-publication link-summary warning remains a successful native route', async () => {
  const { controller } = harness({
    linkSetError: new Error('Local link summary unavailable.'),
  });
  const result = await controller.route({ project: project(), sourceId: 'source_csv' });
  assert.equal(result.route, 'native');
  assert.equal(result.ok, true);
  assert.equal(result.linkSummarySaved, false);
  assert.equal(result.warning, 'Local link summary unavailable.');
});

test('invalid controller dependencies fail before routing', () => {
  assert.throws(
    () => createNativeAutoRefreshController({}),
    /durable native catalog adapter/i,
  );
});
