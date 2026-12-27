import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ExecutionMaterializationError,
  applyCurrentOverlayValues,
  prepareExecutionMaterialization,
} from '../web/core/execution-materialization.js';

const overlayColumns = [
  { id: 'overlay_note', name: 'reviewer_note', type: 'text' },
  { id: 'overlay_approved', name: 'approved', type: 'boolean' },
];
const rows = [
  {
    __row_key: '["INV-1"]',
    invoice_id: 'INV-1',
    amount: 10,
    reviewer_note: 'First note',
    approved: false,
  },
  {
    __row_key: '["INV-2"]',
    invoice_id: 'INV-2',
    amount: 20,
    reviewer_note: null,
    approved: true,
  },
];

test('stable-key overlays stay outside a native snapshot payload', () => {
  const prepared = prepareExecutionMaterialization({
    rows,
    columns: ['invoice_id', 'amount', 'reviewer_note', 'approved'],
    overlayColumns,
  });
  assert.equal(prepared.nativeEligible, true);
  assert.equal(prepared.hasStableRowKeys, true);
  assert.deepEqual(prepared.executionColumnNames, ['invoice_id', 'amount', '__row_key']);
  assert.deepEqual(prepared.executionRows, [
    { invoice_id: 'INV-1', amount: 10, __row_key: '["INV-1"]' },
    { invoice_id: 'INV-2', amount: 20, __row_key: '["INV-2"]' },
  ]);
  assert.deepEqual(prepared.overlayByKey.get('["INV-1"]'), {
    reviewer_note: 'First note',
    approved: false,
  });
});

test('current overlay values can change without mutating registered snapshot rows', () => {
  const prepared = prepareExecutionMaterialization({
    rows,
    columns: ['invoice_id', 'amount', 'reviewer_note', 'approved'],
    overlayColumns,
  });
  const nativePage = prepared.executionRows.map((row) => ({ ...row }));
  const changed = new Map(prepared.overlayByKey);
  changed.set('["INV-1"]', { reviewer_note: 'Changed after registration', approved: true });
  const result = applyCurrentOverlayValues(nativePage, changed);
  assert.equal(result[0].reviewer_note, 'Changed after registration');
  assert.equal(result[0].approved, true);
  assert.equal(nativePage[0].reviewer_note, undefined);
});

test('tables without overlays remain eligible even without stable row keys', () => {
  const prepared = prepareExecutionMaterialization({
    rows: [{ invoice_id: 'INV-1', amount: 10 }],
    columns: ['invoice_id', 'amount'],
  });
  assert.equal(prepared.nativeEligible, true);
  assert.equal(prepared.hasStableRowKeys, false);
  assert.deepEqual(prepared.executionRows, [{ invoice_id: 'INV-1', amount: 10 }]);
});

test('configured overlays fail native eligibility when a row key is missing', () => {
  const prepared = prepareExecutionMaterialization({
    rows: [{ invoice_id: 'INV-1', reviewer_note: 'Browser value' }],
    columns: ['invoice_id', 'reviewer_note'],
    overlayColumns: [overlayColumns[0]],
  });
  assert.equal(prepared.nativeEligible, false);
  assert.match(prepared.ineligibilityReason, /does not have a stable row key/i);
  assert.deepEqual(prepared.executionColumnNames, ['invoice_id', 'reviewer_note']);
  assert.equal(prepared.overlayByKey.size, 0);
});

test('duplicate stable row keys fail native overlay separation', () => {
  const prepared = prepareExecutionMaterialization({
    rows: [
      { __row_key: '["A"]', invoice_id: 'A', reviewer_note: 'one' },
      { __row_key: '["A"]', invoice_id: 'A-copy', reviewer_note: 'two' },
    ],
    columns: ['invoice_id', 'reviewer_note'],
    overlayColumns: [overlayColumns[0]],
  });
  assert.equal(prepared.nativeEligible, false);
  assert.match(prepared.ineligibilityReason, /duplicated/i);
});

test('empty materializations remain eligible and deterministic', () => {
  const prepared = prepareExecutionMaterialization({
    rows: [],
    columns: ['invoice_id', 'reviewer_note'],
    overlayColumns: [overlayColumns[0]],
  });
  assert.equal(prepared.nativeEligible, true);
  assert.deepEqual(prepared.executionColumnNames, ['invoice_id']);
  assert.deepEqual(prepared.executionRows, []);
});

test('materialization rejects duplicate, missing, or unknown column definitions', () => {
  const cases = [
    [{ rows, columns: ['invoice_id', 'invoice_id'], overlayColumns: [] }, 'duplicate_column'],
    [{ rows, columns: ['invoice_id'], overlayColumns: [{ name: '' }] }, 'invalid_overlay_column'],
    [{ rows, columns: ['invoice_id'], overlayColumns: [{ name: 'missing' }] }, 'unknown_overlay_column'],
  ];
  for (const [input, code] of cases) {
    assert.throws(
      () => prepareExecutionMaterialization(input),
      (error) => error instanceof ExecutionMaterializationError && error.code === code,
    );
  }
});

test('overlay application returns copies and validates page rows', () => {
  const nativePage = [{ __row_key: '["A"]', id: 'A' }];
  const result = applyCurrentOverlayValues(nativePage, new Map([['["A"]', { note: 'Review' }]]));
  assert.notEqual(result[0], nativePage[0]);
  assert.equal(result[0].note, 'Review');
  assert.equal(nativePage[0].note, undefined);
  assert.throws(
    () => applyCurrentOverlayValues([null], new Map()),
    (error) => error instanceof ExecutionMaterializationError && error.code === 'invalid_row',
  );
});
