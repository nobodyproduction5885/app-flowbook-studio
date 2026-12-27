import test from 'node:test';
import assert from 'node:assert/strict';
import { createTableExecutionAdapter, NATIVE_EXECUTION_COMMANDS } from '../web/core/execution-adapter.js';
import { createBrowserExecutionCapabilities, EXECUTION_PROTOCOL_VERSION } from '../web/core/execution-engine.js';

const FINGERPRINT_A = 'a'.repeat(64);
const FINGERPRINT_B = 'b'.repeat(64);

function nativeCapabilities() {
  return {
    protocolVersion: EXECUTION_PROTOCOL_VERSION,
    browser: createBrowserExecutionCapabilities(),
    native: {
      available: true,
      authoritative: false,
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      engine: { name: 'duckdb', version: 'v1.5.5' },
      features: {
        snapshotRegistration: true,
        pagedRead: true,
        search: true,
        sorting: true,
        release: true,
        executionStatus: true,
        sourceScan: false,
        immutableSnapshots: false,
        cancellation: false,
        fixedPrecisionDecimals: false,
      },
      limits: { maxPageSize: 1_000, maxOffset: 10_000_000, maxSearchLength: 512 },
      error: null,
    },
  };
}

function overlayTable(overrides = {}) {
  return {
    tableId: 'project:query',
    fingerprint: FINGERPRINT_A,
    rows: [
      { __row_key: '["A"]', id: 'A', amount: 10, note: 'Current A' },
      { __row_key: '["B"]', id: 'B', amount: 20, note: 'Current B' },
    ],
    columns: ['id', 'amount', 'note'],
    snapshotColumns: ['id', 'amount'],
    overlayColumns: [{ id: 'overlay_note', name: 'note', type: 'text' }],
    columnTypes: { id: 'text', amount: 'number' },
    ...overrides,
  };
}

function nativeMock({ failPage = false } = {}) {
  const calls = [];
  let registration = null;
  const invoke = async (command, args = {}) => {
    calls.push({ command, args });
    if (command === NATIVE_EXECUTION_COMMANDS.register) {
      const nextRegistration = args.request;
      const sameIdentity = registration
        && registration.tableId === nextRegistration.tableId
        && registration.fingerprint === nextRegistration.fingerprint;
      const sameContent = sameIdentity
        && JSON.stringify(registration.columns) === JSON.stringify(nextRegistration.columns)
        && JSON.stringify(registration.rows) === JSON.stringify(nextRegistration.rows);
      if (sameIdentity && !sameContent) {
        throw { code: 'fingerprint_contract_mismatch', message: 'Fingerprint content changed' };
      }
      const reused = Boolean(sameContent);
      const replaced = Boolean(
        registration
        && registration.tableId === nextRegistration.tableId
        && registration.fingerprint !== nextRegistration.fingerprint,
      );
      registration = nextRegistration;
      return {
        protocolVersion: 1,
        tableId: registration.tableId,
        fingerprint: registration.fingerprint,
        rowCount: registration.rows.length,
        columnCount: registration.columns.length,
        payloadBytes: JSON.stringify(registration.rows).length,
        reused,
        replaced,
        durationMs: 1,
      };
    }
    if (command === NATIVE_EXECUTION_COMMANDS.page) {
      if (failPage) throw { code: 'native_page_failed', message: 'DuckDB page failed' };
      const request = args.request;
      return {
        protocolVersion: 1,
        tableId: request.tableId,
        fingerprint: request.fingerprint,
        columns: registration.columns,
        offset: request.offset,
        limit: request.limit,
        totalRows: registration.rows.length,
        rows: registration.rows.slice(request.offset, request.offset + request.limit),
        durationMs: 2,
      };
    }
    if (command === NATIVE_EXECUTION_COMMANDS.release) {
      const released = Boolean(
        registration
        && registration.tableId === args.request.tableId
        && registration.fingerprint === args.request.fingerprint,
      );
      if (released) registration = null;
      return { protocolVersion: 1, ...args.request, released };
    }
    if (command === NATIVE_EXECUTION_COMMANDS.status) {
      return {
        protocolVersion: 1,
        tableCount: registration ? 1 : 0,
        tables: registration ? [{
          tableId: registration.tableId,
          fingerprint: registration.fingerprint,
          rowCount: registration.rows.length,
          columnCount: registration.columns.length,
        }] : [],
      };
    }
    throw new Error(`Unexpected command ${command}`);
  };
  return { calls, invoke };
}

test('browser paging keeps stable ties and nulls last in either direction', async () => {
  const adapter = createTableExecutionAdapter({
    tableId: 'browser:table',
    fingerprint: FINGERPRINT_A,
    rows: [
      { id: 'A', amount: null },
      { id: 'B', amount: 20 },
      { id: 'C', amount: 20 },
    ],
    columns: ['id', 'amount'],
    columnTypes: { id: 'text', amount: 'number' },
    capabilities: {
      protocolVersion: 1,
      browser: createBrowserExecutionCapabilities(),
      native: {
        available: false,
        authoritative: false,
        protocolVersion: null,
        features: {},
        limits: {},
        error: 'No native runtime',
      },
    },
  });
  const descending = await adapter.page({ sort: { column: 'amount', direction: 'desc' } });
  assert.equal(descending.mode, 'browser');
  assert.deepEqual(descending.rows.map((row) => row.id), ['B', 'C', 'A']);
  const searched = await adapter.page({ search: 'c' });
  assert.deepEqual(searched.rows.map((row) => row.id), ['C']);
});

test('explicit native mode registers once and page requests never retransmit rows', async () => {
  const mock = nativeMock();
  const adapter = createTableExecutionAdapter({
    ...overlayTable(),
    preference: 'native',
    capabilities: nativeCapabilities(),
    invoke: mock.invoke,
  });
  const first = await adapter.page({ limit: 1 });
  const second = await adapter.page({ offset: 1, limit: 1 });

  assert.equal(first.mode, 'native');
  assert.equal(first.experimental, true);
  assert.equal(first.rows[0].note, 'Current A');
  assert.equal(second.rows[0].note, 'Current B');
  assert.equal(mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.register).length, 1);
  const pageCalls = mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.page);
  assert.equal(pageCalls.length, 2);
  assert.ok(pageCalls.every((call) => !Object.hasOwn(call.args.request, 'rows')));
});

test('overlay changes reuse an unchanged snapshot registration', async () => {
  const mock = nativeMock();
  const adapter = createTableExecutionAdapter({
    ...overlayTable(),
    preference: 'native',
    capabilities: nativeCapabilities(),
    invoke: mock.invoke,
  });
  await adapter.page();
  await adapter.replaceTable(overlayTable({
    rows: [
      { __row_key: '["A"]', id: 'A', amount: 10, note: 'Changed after registration' },
      { __row_key: '["B"]', id: 'B', amount: 20, note: 'Current B' },
    ],
  }));
  const page = await adapter.page();
  assert.equal(page.rows[0].note, 'Changed after registration');
  assert.equal(mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.register).length, 1);
  assert.equal(mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.release).length, 0);
});

test('same-table fingerprint replacement registers atomically without releasing the old fingerprint', async () => {
  const mock = nativeMock();
  const adapter = createTableExecutionAdapter({
    ...overlayTable(),
    preference: 'native',
    capabilities: nativeCapabilities(),
    invoke: mock.invoke,
  });
  await adapter.page();

  await adapter.replaceTable({
    fingerprint: FINGERPRINT_B,
    rows: [
      { __row_key: '["A"]', id: 'A', amount: 11, note: 'Replacement A' },
      { __row_key: '["B"]', id: 'B', amount: 20, note: 'Replacement B' },
    ],
  });
  assert.equal(mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.release).length, 0);

  const page = await adapter.page();
  assert.equal(page.mode, 'native');
  assert.equal(page.rows[0].amount, 11);
  assert.deepEqual(
    mock.calls.map((call) => call.command),
    [
      NATIVE_EXECUTION_COMMANDS.register,
      NATIVE_EXECUTION_COMMANDS.page,
      NATIVE_EXECUTION_COMMANDS.register,
      NATIVE_EXECUTION_COMMANDS.page,
    ],
  );
  assert.deepEqual(
    mock.calls
      .filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.register)
      .map((call) => call.args.request.fingerprint),
    [FINGERPRINT_A, FINGERPRINT_B],
  );
  assert.equal(mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.release).length, 0);
  assert.equal(adapter.describe().registered.fingerprint, FINGERPRINT_B);
});

test('partial replacements merge against the most recently accepted table context', async () => {
  const mock = nativeMock();
  const adapter = createTableExecutionAdapter({
    ...overlayTable(),
    preference: 'native',
    capabilities: nativeCapabilities(),
    invoke: mock.invoke,
  });

  await adapter.replaceTable({
    tableId: 'project:replacement-query',
    fingerprint: FINGERPRINT_B,
    rows: [
      { __row_key: '["X"]', code: 'X', score: null, label: 'First X' },
      { __row_key: '["Y"]', code: 'Y', score: 2, label: 'First Y' },
    ],
    columns: ['code', 'score', 'label'],
    snapshotColumns: ['code', 'score'],
    overlayColumns: [{ id: 'overlay_label', name: 'label', type: 'text' }],
    columnTypes: { code: 'text', score: 'number' },
  });
  await adapter.replaceTable({
    rows: [
      { __row_key: '["X"]', code: 'X', score: null, label: 'Latest X' },
      { __row_key: '["Y"]', code: 'Y', score: 2, label: 'Latest Y' },
    ],
  });
  await adapter.replaceTable({
    columnTypes: { code: 'text', score: 'number', label: 'text' },
  });

  assert.deepEqual(adapter.describe(), {
    tableId: 'project:replacement-query',
    fingerprint: FINGERPRINT_B,
    displayColumns: ['code', 'score', 'label'],
    executionColumns: [
      { name: 'code', dataType: 'text' },
      { name: 'score', dataType: 'number' },
      { name: '__row_key', dataType: 'text' },
    ],
    rowCount: 2,
    nativeEligible: true,
    ineligibilityReason: null,
    preference: 'native',
    registered: null,
    disposed: false,
  });

  const page = await adapter.page();
  assert.equal(page.mode, 'native');
  assert.deepEqual(page.rows, [
    { code: 'X', score: null, label: 'Latest X' },
    { code: 'Y', score: 2, label: 'Latest Y' },
  ]);
  const registration = mock.calls.find((call) => call.command === NATIVE_EXECUTION_COMMANDS.register);
  assert.equal(registration.args.request.tableId, 'project:replacement-query');
  assert.equal(registration.args.request.fingerprint, FINGERPRINT_B);
  assert.deepEqual(registration.args.request.columns, [
    { name: 'code', dataType: 'text' },
    { name: 'score', dataType: 'number' },
    { name: '__row_key', dataType: 'text' },
  ]);
});

test('overlay search and sort stay browser-authoritative while snapshot operations stay native', async () => {
  const mock = nativeMock();
  const adapter = createTableExecutionAdapter({
    ...overlayTable(),
    preference: 'native',
    capabilities: nativeCapabilities(),
    invoke: mock.invoke,
  });
  assert.equal((await adapter.page()).mode, 'native');
  await adapter.replaceTable({
    rows: [
      { __row_key: '["A"]', id: 'A', amount: 10, note: 'Latest Zulu' },
      { __row_key: '["B"]', id: 'B', amount: 20, note: 'Latest Alpha' },
    ],
  });

  const searched = await adapter.page({ search: 'latest zulu' });
  assert.equal(searched.mode, 'browser');
  assert.match(searched.fallbackReason, /overlay values.*browser-authoritative/i);
  assert.deepEqual(searched.rows, [{ id: 'A', amount: 10, note: 'Latest Zulu' }]);

  const overlaySorted = await adapter.page({ sort: { column: 'note', direction: 'asc' } });
  assert.equal(overlaySorted.mode, 'browser');
  assert.match(overlaySorted.fallbackReason, /overlay column.*browser-authoritative/i);
  assert.deepEqual(overlaySorted.rows.map((row) => row.id), ['B', 'A']);
  assert.deepEqual(overlaySorted.rows.map((row) => row.note), ['Latest Alpha', 'Latest Zulu']);

  const snapshotSorted = await adapter.page({ sort: { column: 'amount', direction: 'desc' } });
  assert.equal(snapshotSorted.mode, 'native');
  const nativePages = mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.page);
  assert.equal(nativePages.length, 2);
  assert.deepEqual(nativePages[1].args.request.sort, { column: 'amount', direction: 'desc' });
  assert.equal(mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.register).length, 1);
  assert.equal(mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.release).length, 0);
});

test('different table IDs release the prior registration', async () => {
  const mock = nativeMock();
  const adapter = createTableExecutionAdapter({
    ...overlayTable(),
    preference: 'native',
    capabilities: nativeCapabilities(),
    invoke: mock.invoke,
  });
  await adapter.page();
  await adapter.replaceTable({
    tableId: 'project:other-query',
    fingerprint: FINGERPRINT_B,
  });
  assert.equal(mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.release).length, 1);
  await adapter.page();
  assert.equal(mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.register).length, 2);
});

test('native page failure releases derived cache and falls back to browser authority', async () => {
  const mock = nativeMock({ failPage: true });
  const adapter = createTableExecutionAdapter({
    ...overlayTable(),
    preference: 'native',
    capabilities: nativeCapabilities(),
    invoke: mock.invoke,
  });
  const page = await adapter.page();
  assert.equal(page.mode, 'browser');
  assert.match(page.fallbackReason, /DuckDB page failed/);
  assert.equal(page.rows[0].note, 'Current A');
  assert.equal(mock.calls.filter((call) => call.command === NATIVE_EXECUTION_COMMANDS.release).length, 1);
  assert.equal(adapter.describe().registered, null);
});

test('status, explicit release and disposal expose bounded registry lifecycle', async () => {
  const mock = nativeMock();
  const adapter = createTableExecutionAdapter({
    ...overlayTable(),
    preference: 'native',
    capabilities: nativeCapabilities(),
    invoke: mock.invoke,
  });
  await adapter.page();
  const status = await adapter.status();
  assert.equal(status.tableCount, 1);
  assert.equal(await adapter.release(), true);
  assert.equal(await adapter.release(), false);
  await adapter.dispose();
  await assert.rejects(() => adapter.page(), /disposed/i);
});

test('date, fingerprint and overlay collisions fail before native mutation', async () => {
  assert.throws(
    () => createTableExecutionAdapter(overlayTable({ snapshotColumns: ['id', 'amount', 'note'] })),
    (error) => error.code === 'overlay_snapshot_collision',
  );
  assert.throws(
    () => createTableExecutionAdapter({
      tableId: 'dates',
      fingerprint: FINGERPRINT_A,
      rows: [{ invoice_date: '2026-02-30' }],
      columns: ['invoice_date'],
      columnTypes: { invoice_date: 'date' },
    }),
    (error) => error.code === 'invalid_execution_cell',
  );
  assert.throws(
    () => createTableExecutionAdapter({
      tableId: 'reserved',
      fingerprint: FINGERPRINT_A,
      rows: [{ __row_key: 'source value' }],
      columns: ['__row_key'],
    }),
    (error) => error.code === 'reserved_row_key_column',
  );

  const mock = nativeMock();
  const adapter = createTableExecutionAdapter({
    ...overlayTable(),
    preference: 'native',
    capabilities: nativeCapabilities(),
    invoke: mock.invoke,
  });
  await adapter.page();
  await assert.rejects(
    () => adapter.replaceTable(overlayTable({
      rows: [
        { __row_key: '["A"]', id: 'A', amount: 999, note: 'Current A' },
        { __row_key: '["B"]', id: 'B', amount: 20, note: 'Current B' },
      ],
    })),
    (error) => error.code === 'fingerprint_contract_mismatch',
  );
});
