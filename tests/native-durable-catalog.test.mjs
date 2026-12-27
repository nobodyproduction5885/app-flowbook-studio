import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DURABLE_CATALOG_COMMANDS,
  MAX_DURABLE_BINDINGS,
  MAX_DURABLE_SNAPSHOTS,
  MAX_DURABLE_SNAPSHOTS_PER_BINDING,
  createNativeDurableCatalogAdapter,
  normalizeBindingResponse,
  normalizeCatalogStatus,
  normalizePageResponse,
  normalizeRefreshResponse,
} from '../web/core/native-durable-catalog.js';

const sourceFingerprint = 'a'.repeat(16);
const artifactFingerprint = 'b'.repeat(16);
const columns = [
  { name: 'record_id', dataType: 'text' },
  { name: 'amount', dataType: 'text' },
];

function binding(overrides = {}) {
  return {
    protocolVersion: 1,
    bindingId: 'native_binding_0123456789abcdef',
    fileName: 'source.csv',
    snapshotCount: 0,
    sourceAvailable: true,
    reused: false,
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    protocolVersion: 1,
    manifestVersion: 1,
    bindingId: binding().bindingId,
    snapshotHandle: `${binding().bindingId}_snapshot_0000000000000001`,
    sourceFingerprint,
    artifactFingerprint,
    fileName: 'source.csv',
    generation: 1,
    parquetBytes: 2_048,
    manifestBytes: 640,
    rowCount: 2,
    columnCount: columns.length,
    columns,
    reused: false,
    prunedSnapshotCount: 0,
    durationMs: 4,
    ...overrides,
  };
}

function page(overrides = {}) {
  return {
    protocolVersion: 1,
    bindingId: binding().bindingId,
    snapshotHandle: snapshot().snapshotHandle,
    sourceFingerprint,
    artifactFingerprint,
    fileName: 'source.csv',
    generation: 1,
    columns,
    offset: 0,
    limit: 25,
    totalRows: 2,
    rows: [
      ['R-001', '10.00'],
      ['R-002', null],
    ],
    durationMs: 2,
    ...overrides,
  };
}

function status(overrides = {}) {
  const current = snapshot();
  return {
    protocolVersion: 1,
    bindingCount: 1,
    snapshotCount: 1,
    invalidBindingCount: 0,
    discardedSnapshotCount: 0,
    bindings: [{
      bindingId: binding().bindingId,
      fileName: 'source.csv',
      sourceAvailable: true,
      snapshotCount: 1,
      latestSnapshotHandle: current.snapshotHandle,
    }],
    snapshots: [{
      bindingId: current.bindingId,
      snapshotHandle: current.snapshotHandle,
      sourceFingerprint: current.sourceFingerprint,
      artifactFingerprint: current.artifactFingerprint,
      fileName: current.fileName,
      generation: current.generation,
      parquetBytes: current.parquetBytes,
      manifestBytes: current.manifestBytes,
      rowCount: current.rowCount,
      columnCount: current.columnCount,
    }],
    ...overrides,
  };
}

test('durable binding, refresh, and page requests remain opaque and bounded', async () => {
  const calls = [];
  const adapter = createNativeDurableCatalogAdapter({
    invoke: async (command, args = {}) => {
      calls.push({ command, args });
      if (command === DURABLE_CATALOG_COMMANDS.bind) return binding();
      if (command === DURABLE_CATALOG_COMMANDS.refresh) return snapshot();
      if (command === DURABLE_CATALOG_COMMANDS.page) return page();
      throw new Error(`Unexpected command ${command}`);
    },
  });

  assert.equal((await adapter.bind()).bindingId, binding().bindingId);
  assert.equal((await adapter.refresh()).snapshotHandle, snapshot().snapshotHandle);
  const result = await adapter.page({
    offset: 0,
    limit: 25,
    search: ' R- ',
    sort: { column: 'record_id', direction: 'DESC' },
  });
  assert.equal(result.rows.length, 2);
  const refreshCall = calls.find((item) => item.command === DURABLE_CATALOG_COMMANDS.refresh);
  assert.deepEqual(refreshCall.args.request, {
    protocolVersion: 1,
    bindingId: binding().bindingId,
  });
  const pageCall = calls.find((item) => item.command === DURABLE_CATALOG_COMMANDS.page);
  assert.deepEqual(pageCall.args.request, {
    protocolVersion: 1,
    snapshotHandle: snapshot().snapshotHandle,
    artifactFingerprint,
    offset: 0,
    limit: 25,
    search: 'R-',
    sort: { column: 'record_id', direction: 'desc' },
  });
  assert.doesNotMatch(JSON.stringify(calls).toLowerCase(), /filepath|canonicalpath|sql|rows\s*:/u);
});

test('binding a different machine-local source clears only the adapter snapshot selection', async () => {
  let bindCount = 0;
  const adapter = createNativeDurableCatalogAdapter({
    invoke: async (command) => {
      if (command === DURABLE_CATALOG_COMMANDS.bind) {
        bindCount += 1;
        return binding({
          bindingId: bindCount === 1
            ? binding().bindingId
            : 'native_binding_fedcba9876543210',
        });
      }
      if (command === DURABLE_CATALOG_COMMANDS.refresh) return snapshot();
      throw new Error(`Unexpected command ${command}`);
    },
  });
  await adapter.bind();
  await adapter.refresh();
  assert.ok(adapter.describe().snapshot);
  await adapter.bind();
  assert.equal(adapter.describe().snapshot, null);
  assert.equal(adapter.describe().binding.bindingId, 'native_binding_fedcba9876543210');
});

test('catalog status enforces binding and snapshot referential consistency', () => {
  const normalized = normalizeCatalogStatus(status());
  assert.equal(normalized.bindingCount, 1);
  assert.equal(normalized.snapshotCount, 1);

  assert.throws(
    () => normalizeCatalogStatus(status({
      snapshots: [{ ...status().snapshots[0], bindingId: 'native_binding_deadbeefdeadbeef' }],
    })),
    (error) => error.code === 'durable_catalog_snapshot_binding_mismatch',
  );
  assert.throws(
    () => normalizeCatalogStatus(status({
      bindings: [{ ...status().bindings[0], snapshotCount: 0 }],
    })),
    (error) => error.code === 'durable_binding_snapshot_count_mismatch',
  );
  assert.throws(
    () => normalizeCatalogStatus(status({
      bindings: [{ ...status().bindings[0], latestSnapshotHandle: null }],
    })),
    (error) => error.code === 'durable_binding_latest_snapshot_mismatch',
  );
});

test('catalog status rejects native records above every durable retention bound', () => {
  assert.throws(
    () => normalizeCatalogStatus(status({ bindingCount: MAX_DURABLE_BINDINGS + 1 })),
    (error) => error.code === 'invalid_durable_integer',
  );
  assert.throws(
    () => normalizeCatalogStatus(status({ snapshotCount: MAX_DURABLE_SNAPSHOTS + 1 })),
    (error) => error.code === 'invalid_durable_integer',
  );
  assert.throws(
    () => normalizeBindingResponse(binding({ snapshotCount: MAX_DURABLE_SNAPSHOTS_PER_BINDING + 1 })),
    (error) => error.code === 'invalid_durable_integer',
  );
});

test('durable responses fail closed on path, directory, or SQL-shaped fields', () => {
  for (const leak of [
    { path: 'C:/secret/source.csv' },
    { canonicalSourcePath: 'C:/secret/source.csv' },
    { nested: { directoryPath: 'C:/secret/catalog' } },
    { sql: 'select * from secret' },
  ]) {
    assert.throws(
      () => normalizeBindingResponse({ ...binding(), ...leak }),
      (error) => error.code === 'durable_catalog_path_or_sql_disclosure',
    );
  }
});

test('durable page normalization rejects identity, lineage, schema, and cell drift', () => {
  const current = normalizeRefreshResponse(snapshot(), binding().bindingId);
  const request = {
    protocolVersion: 1,
    snapshotHandle: current.snapshotHandle,
    artifactFingerprint: current.artifactFingerprint,
    offset: 0,
    limit: 25,
    search: '',
    sort: null,
  };
  assert.throws(
    () => normalizePageResponse(page({ bindingId: 'native_binding_fedcba9876543210' }), current, request),
    (error) => error.code === 'durable_page_identity_mismatch',
  );
  assert.throws(
    () => normalizePageResponse(page({ sourceFingerprint: 'c'.repeat(16) }), current, request),
    (error) => error.code === 'durable_page_identity_mismatch',
  );
  assert.throws(
    () => normalizePageResponse(page({ columns: [...columns, { name: 'extra', dataType: 'text' }] }), current, request),
    (error) => error.code === 'durable_page_schema_mismatch',
  );
  assert.throws(
    () => normalizePageResponse(page({ rows: [['R-001', 10]] }), current, request),
    (error) => error.code === 'durable_cell_type_mismatch',
  );
});

test('remove binding and clear cache are explicit machine-local destructive operations', async () => {
  const calls = [];
  const adapter = createNativeDurableCatalogAdapter({
    invoke: async (command, args = {}) => {
      calls.push({ command, args });
      if (command === DURABLE_CATALOG_COMMANDS.bind) return binding();
      if (command === DURABLE_CATALOG_COMMANDS.refresh) return snapshot();
      if (command === DURABLE_CATALOG_COMMANDS.removeBinding) {
        return {
          protocolVersion: 1,
          bindingId: binding().bindingId,
          removed: true,
          deletedSnapshotCount: 1,
        };
      }
      if (command === DURABLE_CATALOG_COMMANDS.clearCache) {
        return { protocolVersion: 1, deletedSnapshotCount: 0, remainingBindingCount: 0 };
      }
      throw new Error(`Unexpected command ${command}`);
    },
  });
  await adapter.bind();
  await adapter.refresh();
  const removed = await adapter.removeBinding({ deleteSnapshots: true });
  assert.equal(removed.removed, true);
  const removeCall = calls.find((item) => item.command === DURABLE_CATALOG_COMMANDS.removeBinding);
  assert.deepEqual(removeCall.args.request, {
    protocolVersion: 1,
    bindingId: binding().bindingId,
    deleteSnapshots: true,
  });
  assert.deepEqual(adapter.describe(), { disposed: false, binding: null, snapshot: null });
  await adapter.clearCache();
});

test('disposing the frontend adapter does not delete durable machine-local state', async () => {
  const calls = [];
  const adapter = createNativeDurableCatalogAdapter({
    invoke: async (command) => {
      calls.push(command);
      if (command === DURABLE_CATALOG_COMMANDS.bind) return binding();
      if (command === DURABLE_CATALOG_COMMANDS.refresh) return snapshot();
      throw new Error(`Unexpected command ${command}`);
    },
  });
  await adapter.bind();
  await adapter.refresh();
  await adapter.dispose();
  assert.deepEqual(calls, [DURABLE_CATALOG_COMMANDS.bind, DURABLE_CATALOG_COMMANDS.refresh]);
  assert.deepEqual(adapter.describe(), { disposed: true, binding: null, snapshot: null });
  await assert.rejects(() => adapter.status(), (error) => error.code === 'durable_catalog_adapter_disposed');
});

test('browser-only contexts report an unavailable empty durable catalog', async () => {
  const adapter = createNativeDurableCatalogAdapter({ scope: {} });
  assert.deepEqual(await adapter.status(), {
    protocolVersion: 1,
    bindingCount: 0,
    snapshotCount: 0,
    invalidBindingCount: 0,
    discardedSnapshotCount: 0,
    bindings: [],
    snapshots: [],
    unavailable: true,
  });
  await assert.rejects(() => adapter.bind(), (error) => error.code === 'durable_catalog_invoke_unavailable');
});
