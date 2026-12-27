import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRowKey } from '../web/core/reconcile.js';
import { createSampleProject } from '../web/core/workbook.js';
import {
  NATIVE_TABLE_PREFERENCE_KEY,
  NATIVE_TABLE_PREFERENCES,
  REQUIRED_NATIVE_TABLE_FEATURES,
  buildNativeExecutionTableId,
  buildNativeTableContext,
  nativeTableCapabilityReason,
  nativeTableIneligibilityReason,
  normalizeNativeOverlayInputValue,
  normalizeNativeTablePreference,
  pageSummary,
  readNativeTablePreference,
  reattachNativePageRowKeys,
  renderNativeTableGrid,
  writeNativeTablePreference,
} from '../web/core/native-table-view.js';

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    snapshot() { return Object.fromEntries(values); },
  };
}

test('native table preference is machine-local, normalized, and browser-safe by default', () => {
  const storage = memoryStorage();
  assert.equal(normalizeNativeTablePreference('unknown'), NATIVE_TABLE_PREFERENCES.BROWSER);
  assert.equal(readNativeTablePreference(storage), NATIVE_TABLE_PREFERENCES.BROWSER);
  assert.equal(writeNativeTablePreference('native', storage), NATIVE_TABLE_PREFERENCES.NATIVE);
  assert.equal(storage.snapshot()[NATIVE_TABLE_PREFERENCE_KEY], NATIVE_TABLE_PREFERENCES.NATIVE);
  assert.equal(readNativeTablePreference(storage), NATIVE_TABLE_PREFERENCES.NATIVE);
  assert.equal(writeNativeTablePreference('invalid', storage), NATIVE_TABLE_PREFERENCES.BROWSER);
});

test('native Table integration requires every capability used by its controls and cleanup', () => {
  const features = Object.fromEntries(REQUIRED_NATIVE_TABLE_FEATURES.map((feature) => [feature, true]));
  const capabilities = {
    native: {
      available: true,
      protocolVersion: 1,
      authoritative: false,
      features,
      error: null,
    },
  };
  assert.equal(nativeTableCapabilityReason(capabilities), null);

  for (const feature of REQUIRED_NATIVE_TABLE_FEATURES) {
    assert.match(
      nativeTableCapabilityReason({
        native: {
          ...capabilities.native,
          features: { ...features, [feature]: false },
        },
      }),
      new RegExp(feature),
    );
  }

  assert.equal(
    nativeTableCapabilityReason({ native: { available: false, error: 'No native bridge.' } }),
    'No native bridge.',
  );
  assert.match(
    nativeTableCapabilityReason({ native: { available: true, protocolVersion: 2, features } }),
    /protocol version 1/,
  );
});

test('native overlay input normalization matches authoritative stored materialization', () => {
  assert.equal(normalizeNativeOverlayInputValue({ type: 'text' }, '', false), null);
  assert.equal(normalizeNativeOverlayInputValue({ type: 'text', defaultValue: 'Pending' }, '', false), 'Pending');
  assert.equal(normalizeNativeOverlayInputValue({ type: 'text' }, 'Review', false), 'Review');
  assert.equal(normalizeNativeOverlayInputValue({ type: 'number' }, '', false), null);
  assert.equal(normalizeNativeOverlayInputValue({ type: 'number', defaultValue: 0 }, '', false), 0);
  assert.equal(normalizeNativeOverlayInputValue({ type: 'number' }, '12.5', false), 12.5);
  assert.equal(normalizeNativeOverlayInputValue({ type: 'boolean' }, 'on', true), true);
  assert.equal(normalizeNativeOverlayInputValue({ type: 'boolean' }, 'on', false), false);
});

test('execution table identity is deterministic, bounded, and query-specific', async () => {
  const first = await buildNativeExecutionTableId('project_demo', 'query_one');
  const repeated = await buildNativeExecutionTableId('project_demo', 'query_one');
  const other = await buildNativeExecutionTableId('project_demo', 'query_two');
  assert.equal(first, repeated);
  assert.notEqual(first, other);
  assert.match(first, /^flowbook_[A-Za-z0-9]{8,64}$/);
  assert.ok(first.length <= 73);
  await assert.rejects(() => buildNativeExecutionTableId('', 'query'), /identities are required/);
});

test('sample project builds an eligible native table context without caching overlays', async () => {
  const project = await createSampleProject();
  const context = await buildNativeTableContext(project);
  assert.ok(context);
  assert.equal(context.projectId, project.id);
  assert.equal(context.queryId, project.active.queryId);
  assert.match(context.tableId, /^flowbook_[A-Za-z0-9]+$/);
  assert.equal(context.fingerprint, context.snapshot.fingerprint);
  assert.equal(context.ineligibilityReason, null);
  assert.equal(context.keyValid, true);
  assert.deepEqual(context.keyColumns, context.query.table.keyColumns);
  assert.ok(context.rows.length > 0);
  assert.ok(context.rows.every((row) => typeof row.__row_key === 'string' && row.__row_key.length > 0));

  const overlayNames = context.overlayColumns.map((column) => column.name);
  assert.ok(overlayNames.length > 0);
  for (const name of overlayNames) {
    assert.ok(context.columns.includes(name));
    assert.ok(!context.snapshotColumns.includes(name));
  }
  assert.equal(context.columnTypes.approved, 'boolean');
  assert.equal(context.columnTypes.reviewer_note, 'text');
});

test('formula errors and unsafe overlay keys keep the established browser table authoritative', () => {
  const base = {
    snapshot: { fingerprint: 'a'.repeat(64) },
    rows: [{ invoice_id: 'INV-1' }],
    columns: ['invoice_id'],
    overlayColumns: [],
    keyValid: true,
  };
  assert.equal(nativeTableIneligibilityReason(base), null);
  assert.match(
    nativeTableIneligibilityReason({ ...base, rows: [{ invoice_id: 'INV-1', __error_amount: 'bad formula' }] }),
    /Formula-error metadata/,
  );
  assert.match(
    nativeTableIneligibilityReason({
      ...base,
      snapshot: { ...base.snapshot, diagnostics: [{ severity: 'warning', op: 'calculated_column' }] },
    }),
    /Formula-error metadata/,
  );
  assert.match(
    nativeTableIneligibilityReason({ ...base, overlayColumns: [{ name: 'note' }], keyValid: false }),
    /valid stable row key/,
  );
});

test('page summary clamps empty and out-of-range windows deterministically', () => {
  assert.deepEqual(pageSummary({ offset: 0, limit: 50, totalRows: 0, rowCount: 0 }), {
    first: 0,
    last: 0,
    pageNumber: 1,
    pageCount: 1,
  });
  assert.deepEqual(pageSummary({ offset: 50, limit: 50, totalRows: 123, rowCount: 50 }), {
    first: 51,
    last: 100,
    pageNumber: 2,
    pageCount: 3,
  });
  assert.deepEqual(pageSummary({ offset: 100, limit: 50, totalRows: 123, rowCount: 23 }), {
    first: 101,
    last: 123,
    pageNumber: 3,
    pageCount: 3,
  });
});

test('native grid keeps one visible data table and reuses the established overlay edit contract', () => {
  const query = {
    table: {
      calculatedColumns: [{ name: 'open_amount' }],
      overlayColumns: [{ id: 'overlay_note', name: 'reviewer_note', type: 'text' }],
    },
  };
  const html = renderNativeTableGrid([
    {
      __row_key: '["INV-1"]',
      invoice_id: 'INV-1',
      open_amount: 10,
      reviewer_note: 'Review',
    },
  ], ['invoice_id', 'open_amount', 'reviewer_note'], query, {
    startIndex: 0,
    editableOverlays: true,
  });

  assert.equal((html.match(/<table\b/g) ?? []).length, 1);
  assert.doesNotMatch(html, /<th[^>]*>__row_key/);
  assert.match(html, /data-overlay-change/);
  assert.match(html, /data-column-id="overlay_note"/);
  assert.match(html, /data-row-key="\[&quot;INV-1&quot;\]"/);
  assert.match(html, /column-kind">source/);
  assert.match(html, /column-kind">calc/);
  assert.match(html, /column-kind">review/);
});

test('native page rows recover authoritative stable keys using workbook key semantics', () => {
  const keyColumns = ['code', 'revision'];
  const sourceRows = [
    { code: ' A ', revision: 1, reviewer_note: 'First' },
    { code: 'B', revision: 2, reviewer_note: 'Second' },
  ].map((row) => ({ ...row, __row_key: makeRowKey(row, keyColumns) }));

  const rows = reattachNativePageRowKeys([
    { code: 'B', revision: 2, reviewer_note: 'Second' },
    { code: 'A', revision: 1, reviewer_note: 'First' },
  ], sourceRows, keyColumns);

  assert.deepEqual(rows.map((row) => row.__row_key), [
    makeRowKey(sourceRows[1], keyColumns),
    makeRowKey(sourceRows[0], keyColumns),
  ]);
  assert.throws(
    () => reattachNativePageRowKeys([{ code: 'C', revision: 3 }], sourceRows, keyColumns),
    /could not be matched/,
  );
});

test('native grid disables overlay edits when stable keys are unsafe', () => {
  const query = {
    table: {
      calculatedColumns: [],
      overlayColumns: [{ id: 'overlay_approved', name: 'approved', type: 'boolean' }],
    },
  };
  const html = renderNativeTableGrid([
    { __row_key: null, approved: false },
  ], ['approved'], query, { editableOverlays: false });
  assert.match(html, /data-overlay-change/);
  assert.match(html, /disabled/);
});
