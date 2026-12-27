import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_NATIVE_SNAPSHOT_ARTIFACTS,
  NATIVE_SNAPSHOT_ARTIFACT_COMMANDS,
  createNativeSnapshotArtifactAdapter,
  normalizeMaterializationResponse,
  normalizeSnapshotPageResponse,
  normalizeSnapshotStatusResponse,
} from '../web/core/native-snapshot-artifacts.js';

const artifactFingerprint = 'a'.repeat(16);
const sourceFingerprint = 'b'.repeat(16);
const columns = [
  { name: 'record_id', dataType: 'text' },
  { name: 'category', dataType: 'text' },
  { name: 'amount', dataType: 'text' },
];

function materialization(overrides = {}) {
  return {
    protocolVersion: 1,
    manifestVersion: 1,
    snapshotHandle: 'native_snapshot_0000000000000001',
    artifactFingerprint,
    sourceFingerprint,
    fileName: 'native-csv-large.csv',
    parquetBytes: 12_345,
    manifestBytes: 640,
    rowCount: 120,
    columnCount: columns.length,
    columns,
    reused: false,
    durationMs: 6,
    ...overrides,
  };
}

function pageResponse(overrides = {}) {
  return {
    protocolVersion: 1,
    snapshotHandle: materialization().snapshotHandle,
    artifactFingerprint,
    sourceFingerprint,
    fileName: 'native-csv-large.csv',
    columns,
    offset: 25,
    limit: 25,
    totalRows: 60,
    rows: [
      ['R-026', 'Beta', '325.00'],
      ['R-030', 'Beta', '375.00'],
    ],
    durationMs: 2,
    ...overrides,
  };
}

test('snapshot materialization and page requests remain opaque and row-free', async () => {
  const calls = [];
  const adapter = createNativeSnapshotArtifactAdapter({
    invoke: async (command, args) => {
      calls.push({ command, args });
      if (command === NATIVE_SNAPSHOT_ARTIFACT_COMMANDS.materialize) return materialization();
      if (command === NATIVE_SNAPSHOT_ARTIFACT_COMMANDS.page) return pageResponse();
      if (command === NATIVE_SNAPSHOT_ARTIFACT_COMMANDS.release) {
        return {
          protocolVersion: 1,
          snapshotHandle: materialization().snapshotHandle,
          artifactFingerprint,
          released: true,
        };
      }
      throw new Error(`Unexpected command ${command}`);
    },
  });

  const snapshot = await adapter.materialize();
  assert.equal(snapshot.rowCount, 120);
  const page = await adapter.page({
    offset: 25,
    limit: 25,
    search: ' beta ',
    sort: { column: 'amount', direction: 'DESC' },
  });
  assert.equal(page.rows.length, 2);
  const call = calls.find((item) => item.command === NATIVE_SNAPSHOT_ARTIFACT_COMMANDS.page);
  assert.deepEqual(call.args.request, {
    protocolVersion: 1,
    snapshotHandle: snapshot.snapshotHandle,
    artifactFingerprint,
    offset: 25,
    limit: 25,
    search: 'beta',
    sort: { column: 'amount', direction: 'desc' },
  });
  assert.doesNotMatch(JSON.stringify(call.args.request).toLowerCase(), /path|rows|sql/);
  assert.equal(await adapter.release(), true);
});

test('snapshot adapter preserves cleanup state after failed release', async () => {
  let failRelease = true;
  const adapter = createNativeSnapshotArtifactAdapter({
    invoke: async (command) => {
      if (command === NATIVE_SNAPSHOT_ARTIFACT_COMMANDS.materialize) return materialization();
      if (command === NATIVE_SNAPSHOT_ARTIFACT_COMMANDS.release) {
        if (failRelease) throw new Error('synthetic release failure');
        return {
          protocolVersion: 1,
          snapshotHandle: materialization().snapshotHandle,
          artifactFingerprint,
          released: true,
        };
      }
      throw new Error(`Unexpected command ${command}`);
    },
  });
  await adapter.materialize();
  await assert.rejects(() => adapter.dispose(), /synthetic release failure/);
  assert.equal(adapter.describe().disposed, false);
  assert.equal(adapter.describe().snapshot.snapshotHandle, materialization().snapshotHandle);
  failRelease = false;
  await adapter.dispose();
  assert.equal(adapter.describe().disposed, true);
  assert.equal(adapter.describe().snapshot, null);
});

test('snapshot responses reject path, directory, and SQL disclosure', () => {
  for (const disclosure of [
    { path: 'C:/secret/data.parquet' },
    { directoryPath: 'C:/secret' },
    { nested: { canonical_path: 'C:/secret/data.parquet' } },
    { sql: 'select * from secret' },
  ]) {
    assert.throws(
      () => normalizeMaterializationResponse({ ...materialization(), ...disclosure }),
      (error) => error.code === 'native_snapshot_path_or_sql_disclosure',
    );
  }
});

test('snapshot page normalization rejects lineage, metadata, and cell mismatches', () => {
  const snapshot = normalizeMaterializationResponse(materialization());
  const request = {
    protocolVersion: 1,
    snapshotHandle: snapshot.snapshotHandle,
    artifactFingerprint,
    offset: 25,
    limit: 25,
    search: '',
    sort: null,
  };
  assert.throws(
    () => normalizeSnapshotPageResponse(pageResponse({ sourceFingerprint: 'c'.repeat(16) }), snapshot, request),
    (error) => error.code === 'native_snapshot_lineage_mismatch',
  );
  assert.throws(
    () => normalizeSnapshotPageResponse(pageResponse({ fileName: 'other.csv' }), snapshot, request),
    (error) => error.code === 'native_snapshot_file_name_mismatch',
  );
  assert.throws(
    () => normalizeSnapshotPageResponse(pageResponse({ rows: [['R-026', 'Beta', 325]] }), snapshot, request),
    (error) => error.code === 'native_snapshot_cell_type_mismatch',
  );
});

test('browser-only snapshot contexts fail closed and report unavailable status', async () => {
  const adapter = createNativeSnapshotArtifactAdapter({ scope: {} });
  await assert.rejects(() => adapter.materialize(), (error) => error.code === 'native_snapshot_invoke_unavailable');
  await assert.rejects(() => adapter.page(), (error) => error.code === 'native_snapshot_invoke_unavailable');
  assert.deepEqual(await adapter.status(), {
    protocolVersion: 1,
    snapshotCount: 0,
    snapshots: [],
    unavailable: true,
  });
});

test('snapshot status is opaque, bounded, and internally consistent', () => {
  assert.equal(MAX_NATIVE_SNAPSHOT_ARTIFACTS, 32);
  const status = normalizeSnapshotStatusResponse({
    protocolVersion: 1,
    snapshotCount: 1,
    snapshots: [{
      snapshotHandle: materialization().snapshotHandle,
      artifactFingerprint,
      sourceFingerprint,
      fileName: 'native-csv-large.csv',
      parquetBytes: 12_345,
      manifestBytes: 640,
      rowCount: 120,
      columnCount: 6,
    }],
  });
  assert.equal(status.snapshotCount, 1);
  assert.doesNotMatch(JSON.stringify(status).toLowerCase(), /path|directory|sql/);
  assert.throws(
    () => normalizeSnapshotStatusResponse({ protocolVersion: 1, snapshotCount: 2, snapshots: status.snapshots }),
    (error) => error.code === 'native_snapshot_status_count_mismatch',
  );
  assert.throws(
    () => normalizeSnapshotStatusResponse({ protocolVersion: 1, snapshotCount: 33, snapshots: [] }),
    (error) => error.code === 'invalid_native_snapshot_snapshotCount',
  );
});
