import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_NATIVE_REFRESH_PUBLICATION_CELLS,
  MAX_NATIVE_REFRESH_PUBLICATION_ROWS,
  NativeRefreshBridgeError,
  collectNativeSnapshotRows,
  createCoalescedAsyncScheduler,
  evaluateNativeRefreshEligibility,
  formatNativeRefreshError,
  runTransactionalNativeRefresh,
} from '../web/core/native-refresh-bridge.js';

const columns = [
  { name: 'record_id', dataType: 'text' },
  { name: 'amount', dataType: 'text' },
];

test('native refresh enhancement scheduling is coalesced and never concurrent', async () => {
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let notifyFirstStarted;
  const firstStarted = new Promise((resolve) => {
    notifyFirstStarted = resolve;
  });
  let runCount = 0;
  let activeCount = 0;
  let maximumActive = 0;
  const schedule = createCoalescedAsyncScheduler(async () => {
    runCount += 1;
    activeCount += 1;
    maximumActive = Math.max(maximumActive, activeCount);
    if (runCount === 1) {
      notifyFirstStarted();
      await firstGate;
    }
    activeCount -= 1;
  });

  schedule();
  schedule();
  await firstStarted;
  schedule();
  schedule();
  releaseFirst();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(runCount, 2);
  assert.equal(maximumActive, 1);

  schedule();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runCount, 3);
});

test('native refresh errors preserve structured Tauri diagnostics', () => {
  assert.equal(formatNativeRefreshError({ code: 'unsafe_key', message: 'Duplicate stable key.' }), 'Duplicate stable key.');
  assert.equal(formatNativeRefreshError(new Error('Native command failed.')), 'Native command failed.');
  assert.equal(formatNativeRefreshError('Source offline.'), 'Source offline.');
});

function source(overrides = {}) {
  return {
    id: 'source_csv',
    name: 'Recurring CSV',
    fileName: 'recurring.csv',
    format: 'csv',
    rows: [{ record_id: 'OLD', amount: '1.00' }],
    columns: ['record_id', 'amount'],
    profile: { skipRows: 0, hasHeader: true, delimiter: null, sheet: null },
    parts: [],
    batch: null,
    ...overrides,
  };
}

function project(overrides = {}) {
  return {
    id: 'project_alpha',
    sources: [source()],
    queries: [{ id: 'query_1', sourceId: 'source_csv' }],
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    bindingId: 'native_binding_0123456789abcdef',
    snapshotHandle: 'native_binding_0123456789abcdef_snapshot_0000000000000001',
    sourceFingerprint: 'a'.repeat(16),
    artifactFingerprint: 'b'.repeat(16),
    fileName: 'recurring.csv',
    generation: 1,
    rowCount: 3,
    columnCount: 2,
    columns,
    reused: false,
    ...overrides,
  };
}

function adapter(rows = [
  ['R-001', '10.00'],
  ['R-002', null],
  ['R-003', '30.00'],
]) {
  const calls = [];
  return {
    calls,
    async refresh(bindingId) {
      calls.push({ type: 'refresh', bindingId });
      return snapshot({ rowCount: rows.length });
    },
    async page(options) {
      calls.push({ type: 'page', ...options });
      const pageRows = rows.slice(options.offset, options.offset + options.limit);
      return {
        ...snapshot({ rowCount: rows.length }),
        offset: options.offset,
        limit: options.limit,
        totalRows: rows.length,
        rows: pageRows,
        hasMore: options.offset + pageRows.length < rows.length,
      };
    },
  };
}

test('standard single-file CSV sources are eligible while unsupported profiles fail closed', () => {
  assert.equal(evaluateNativeRefreshEligibility(source()).eligible, true);
  assert.equal(evaluateNativeRefreshEligibility(source({ format: 'xlsx' })).code, 'native_refresh_csv_only');
  assert.equal(evaluateNativeRefreshEligibility(source({ batch: { fileCount: 2 } })).code, 'native_refresh_single_file_only');
  assert.equal(evaluateNativeRefreshEligibility(source({ profile: { skipRows: 1, hasHeader: true } })).code, 'native_refresh_profile_unsupported');
  assert.equal(evaluateNativeRefreshEligibility(source({ profile: { delimiter: ';' } })).code, 'native_refresh_delimiter_unsupported');
});

test('bounded durable pages become one browser-authoritative source candidate', async () => {
  const fake = adapter();
  const collected = await collectNativeSnapshotRows(fake, snapshot(), { pageSize: 2 });
  assert.deepEqual(collected.columns, ['record_id', 'amount']);
  assert.deepEqual(collected.rows, [
    { record_id: 'R-001', amount: '10.00' },
    { record_id: 'R-002', amount: null },
    { record_id: 'R-003', amount: '30.00' },
  ]);
  assert.deepEqual(fake.calls.filter((call) => call.type === 'page').map(({ offset, limit }) => ({ offset, limit })), [
    { offset: 0, limit: 2 },
    { offset: 2, limit: 1 },
  ]);
});

test('transactional native refresh publishes only after the complete candidate is ready', async () => {
  const current = project();
  const fake = adapter();
  let received = null;
  const result = await runTransactionalNativeRefresh({
    project: current,
    sourceId: 'source_csv',
    bindingId: snapshot().bindingId,
    adapter: fake,
    pageSize: 2,
    publishCandidate: async (inputProject, sourceId, sourceInput, metadata) => {
      received = { inputProject, sourceId, sourceInput, metadata };
      return { ok: true, project: { ...inputProject, published: sourceInput.rows.length } };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.project.published, 3);
  assert.equal(received.inputProject, current);
  assert.equal(received.sourceInput.format, 'csv');
  assert.equal(received.sourceInput.profile.delimiter, ',');
  assert.equal(received.sourceInput.rows[1].amount, null);
  assert.equal(received.metadata.snapshot.snapshotHandle, snapshot().snapshotHandle);
  assert.equal(result.linkRefresh.rowCount, 3);
});

test('failed publication preserves the exact input project and reports the publication boundary', async () => {
  const current = project();
  const result = await runTransactionalNativeRefresh({
    project: current,
    sourceId: 'source_csv',
    bindingId: snapshot().bindingId,
    adapter: adapter(),
    publishCandidate: async () => ({ ok: false, error: 'stable key failed', diagnostics: [{ severity: 'error' }] }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'publication');
  assert.equal(result.project, current);
  assert.equal(result.error, 'stable key failed');
});

test('row and cell publication limits fail before page transfer', async () => {
  const fake = adapter();
  await assert.rejects(
    () => collectNativeSnapshotRows(fake, snapshot({ rowCount: MAX_NATIVE_REFRESH_PUBLICATION_ROWS + 1 }), {}),
    (error) => error instanceof NativeRefreshBridgeError && error.code === 'native_refresh_row_limit',
  );
  assert.equal(fake.calls.length, 0);
  await assert.rejects(
    () => collectNativeSnapshotRows(fake, snapshot({ rowCount: 100_001, columnCount: 100, columns: Array.from({ length: 100 }, (_, index) => ({ name: `c${index}`, dataType: 'text' })) }), { maxCells: MAX_NATIVE_REFRESH_PUBLICATION_CELLS }),
    (error) => error.code === 'native_refresh_cell_limit',
  );
});

test('schema, total, incomplete-page, and row-shape drift fail closed', async () => {
  const base = adapter();
  base.page = async (options) => ({ ...snapshot(), offset: options.offset, limit: options.limit, totalRows: 2, rows: [['A', '1']] });
  await assert.rejects(() => collectNativeSnapshotRows(base, snapshot()), (error) => error.code === 'native_refresh_total_mismatch');

  const incomplete = adapter();
  incomplete.page = async (options) => ({ ...snapshot(), offset: options.offset, limit: options.limit, totalRows: 3, rows: [] });
  await assert.rejects(() => collectNativeSnapshotRows(incomplete, snapshot()), (error) => error.code === 'native_refresh_incomplete_page');

  const badRow = adapter();
  badRow.page = async (options) => ({ ...snapshot(), offset: options.offset, limit: options.limit, totalRows: 3, rows: [['only-one-cell']] });
  await assert.rejects(() => collectNativeSnapshotRows(badRow, snapshot()), (error) => error.code === 'native_refresh_row_shape_mismatch');
});
