import test from 'node:test';
import assert from 'node:assert/strict';
import { applyOverlays, makeRowKey, reconcileOverlays, setOverlayValue, validateKeys } from '../web/core/reconcile.js';

const columns = [{ id: 'note', name: 'reviewer_note', type: 'text' }];

test('stable row keys are independent of visible row position', () => {
  const first = { invoice_id: 'INV-1' };
  const second = { invoice_id: 'INV-2' };
  const key = makeRowKey(first, ['invoice_id']);
  let overlays = setOverlayValue({}, key, 'note', 'Investigate');
  const materialized = applyOverlays([second, first], ['invoice_id'], columns, overlays);
  assert.equal(materialized[0].reviewer_note, null);
  assert.equal(materialized[1].reviewer_note, 'Investigate');
});

test('reconciliation preserves matches, creates orphans, and recovers returning rows', () => {
  const oldRows = [{ invoice_id: 'A' }, { invoice_id: 'B' }];
  const keyA = makeRowKey(oldRows[0], ['invoice_id']);
  const keyB = makeRowKey(oldRows[1], ['invoice_id']);
  const overlays = {
    [keyA]: { note: 'A note' },
    [keyB]: { note: 'B note' },
  };
  const firstRefresh = reconcileOverlays([{ invoice_id: 'B' }, { invoice_id: 'C' }], ['invoice_id'], overlays, {});
  assert.equal(firstRefresh.valid, true);
  assert.equal(firstRefresh.stats.matched, 1);
  assert.equal(firstRefresh.stats.newRows, 1);
  assert.equal(firstRefresh.stats.orphaned, 1);
  assert.equal(firstRefresh.orphans[keyA].note, 'A note');

  const secondRefresh = reconcileOverlays([{ invoice_id: 'A' }, { invoice_id: 'B' }], ['invoice_id'], firstRefresh.overlays, firstRefresh.orphans);
  assert.equal(secondRefresh.stats.recovered, 1);
  assert.equal(secondRefresh.overlays[keyA].note, 'A note');
});

test('duplicate or missing keys are rejected', () => {
  const duplicate = validateKeys([{ id: 'A' }, { id: 'A' }], ['id']);
  assert.equal(duplicate.valid, false);
  assert.equal(duplicate.duplicateRows, 2);
  const missing = validateKeys([{ id: '' }, { id: 'B' }], ['id']);
  assert.equal(missing.valid, false);
  assert.equal(missing.missingKeyRows, 1);
});
