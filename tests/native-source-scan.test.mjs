import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NATIVE_CSV_SOURCE_COMMANDS,
  createNativeCsvSourceAdapter,
  normalizePageResponse,
  normalizeSelectionResponse,
  normalizeStatusResponse,
} from '../web/core/native-source-scan.js';

const fingerprint = 'a'.repeat(16);
const columns = [
  { name: 'record_id', dataType: 'text' },
  { name: 'category', dataType: 'text' },
  { name: 'amount', dataType: 'text' },
];

function selection(overrides = {}) {
  return {
    protocolVersion: 1,
    sourceHandle: 'csv_source_0000000000000001',
    fingerprint,
    fileName: 'native-csv-large.csv',
    fileSizeBytes: 5_494,
    rowCount: 120,
    columnCount: columns.length,
    columns,
    reused: false,
    durationMs: 3,
    ...overrides,
  };
}

function pageResponse(overrides = {}) {
  return {
    protocolVersion: 1,
    sourceHandle: 'csv_source_0000000000000001',
    fingerprint,
    fileName: 'native-csv-large.csv',
    fileSizeBytes: 5_494,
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

test('opaque CSV selection and page requests contain no path, rows, or SQL', async () => {
  const calls = [];
  const adapter = createNativeCsvSourceAdapter({
    invoke: async (command, args) => {
      calls.push({ command, args });
      if (command === NATIVE_CSV_SOURCE_COMMANDS.select) return selection();
      if (command === NATIVE_CSV_SOURCE_COMMANDS.page) return pageResponse();
      if (command === NATIVE_CSV_SOURCE_COMMANDS.release) {
        return {
          protocolVersion: 1,
          sourceHandle: selection().sourceHandle,
          fingerprint,
          released: true,
        };
      }
      throw new Error(`Unexpected command ${command}`);
    },
  });

  const selected = await adapter.select();
  assert.equal(selected.sourceHandle, selection().sourceHandle);
  assert.equal(selected.fileName, 'native-csv-large.csv');
  const page = await adapter.page({
    offset: 25,
    limit: 25,
    search: ' beta ',
    sort: { column: 'amount', direction: 'DESC' },
  });
  assert.equal(page.rows.length, 2);
  assert.equal(page.hasMore, true);

  const pageCall = calls.find((call) => call.command === NATIVE_CSV_SOURCE_COMMANDS.page);
  assert.deepEqual(pageCall.args.request, {
    protocolVersion: 1,
    sourceHandle: selection().sourceHandle,
    fingerprint,
    offset: 25,
    limit: 25,
    search: 'beta',
    sort: { column: 'amount', direction: 'desc' },
  });
  const serialized = JSON.stringify(pageCall.args.request).toLowerCase();
  assert.doesNotMatch(serialized, /path|rows|sql/);
  await assert.rejects(() => adapter.select(), (error) => error.code === 'native_csv_source_already_selected');
  assert.equal(await adapter.release(), true);
  assert.equal(adapter.describe().selection, null);
});

test('release and dispose clear the process-local selection', async () => {
  let releaseCount = 0;
  const adapter = createNativeCsvSourceAdapter({
    invoke: async (command) => {
      if (command === NATIVE_CSV_SOURCE_COMMANDS.select) return selection();
      if (command === NATIVE_CSV_SOURCE_COMMANDS.release) {
        releaseCount += 1;
        return {
          protocolVersion: 1,
          sourceHandle: selection().sourceHandle,
          fingerprint,
          released: true,
        };
      }
      throw new Error(`Unexpected command ${command}`);
    },
  });
  await adapter.select();
  await adapter.dispose();
  assert.equal(releaseCount, 1);
  assert.equal(adapter.describe().disposed, true);
  await assert.rejects(() => adapter.select(), (error) => error.code === 'native_csv_source_adapter_disposed');
});

test('a failed dispose preserves the opaque selection for cleanup retry', async () => {
  let failRelease = true;
  const adapter = createNativeCsvSourceAdapter({
    invoke: async (command) => {
      if (command === NATIVE_CSV_SOURCE_COMMANDS.select) return selection();
      if (command === NATIVE_CSV_SOURCE_COMMANDS.release) {
        if (failRelease) throw new Error('synthetic release failure');
        return {
          protocolVersion: 1,
          sourceHandle: selection().sourceHandle,
          fingerprint,
          released: true,
        };
      }
      throw new Error(`Unexpected command ${command}`);
    },
  });
  await adapter.select();
  await assert.rejects(() => adapter.dispose(), /synthetic release failure/);
  assert.equal(adapter.describe().disposed, false);
  assert.equal(adapter.describe().selection.sourceHandle, selection().sourceHandle);
  failRelease = false;
  await adapter.dispose();
  assert.equal(adapter.describe().disposed, true);
  assert.equal(adapter.describe().selection, null);
});

test('native CSV responses fail closed on path or SQL disclosure', () => {
  const disclosed = [
    { path: 'C:/secret/source.csv' },
    { filePath: 'C:/secret/source.csv' },
    { nested: { absolute_path: 'C:/secret/source.csv' } },
    { sql: 'select * from secret' },
  ];
  for (const leak of disclosed) {
    assert.throws(
      () => normalizeSelectionResponse({ ...selection(), ...leak }),
      (error) => error.code === 'native_csv_path_or_sql_disclosure',
    );
  }
});

test('native CSV page normalization rejects mismatched metadata and cell types', () => {
  const selected = normalizeSelectionResponse(selection());
  const request = {
    protocolVersion: 1,
    sourceHandle: selected.sourceHandle,
    fingerprint: selected.fingerprint,
    offset: 25,
    limit: 25,
    search: 'beta',
    sort: null,
  };
  assert.throws(
    () => normalizePageResponse(pageResponse({ fileName: 'other.csv' }), selected, request),
    (error) => error.code === 'native_csv_source_metadata_mismatch',
  );
  assert.throws(
    () => normalizePageResponse(pageResponse({ rows: [['R-026', 'Beta', 325]] }), selected, request),
    (error) => error.code === 'native_csv_cell_type_mismatch',
  );
  assert.throws(
    () => normalizePageResponse(pageResponse({ columns: [...columns, { name: 'extra', dataType: 'text' }] }), selected, request),
    (error) => error.code === 'native_csv_page_column_mismatch',
  );
});

test('browser-only contexts fail closed before selection and report unavailable status', async () => {
  const adapter = createNativeCsvSourceAdapter({ scope: {} });
  await assert.rejects(() => adapter.select(), (error) => error.code === 'native_csv_invoke_unavailable');
  await assert.rejects(() => adapter.page(), (error) => error.code === 'native_csv_invoke_unavailable');
  assert.deepEqual(await adapter.status(), {
    protocolVersion: 1,
    sourceCount: 0,
    sources: [],
    unavailable: true,
  });
});

test('native CSV status is bounded, opaque, and internally consistent', () => {
  const status = normalizeStatusResponse({
    protocolVersion: 1,
    sourceCount: 1,
    sources: [{
      sourceHandle: selection().sourceHandle,
      fingerprint,
      fileName: 'native-csv-large.csv',
      fileSizeBytes: 5_494,
      rowCount: 120,
      columnCount: 6,
    }],
  });
  assert.equal(status.sourceCount, 1);
  assert.equal(status.sources[0].rowCount, 120);
  assert.doesNotMatch(JSON.stringify(status).toLowerCase(), /path|sql/);
  assert.throws(
    () => normalizeStatusResponse({ protocolVersion: 1, sourceCount: 2, sources: status.sources }),
    (error) => error.code === 'native_csv_status_count_mismatch',
  );
});
