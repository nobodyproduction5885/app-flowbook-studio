import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSampleProject, parseProject, replaceSourceVersion, serializeProject } from '../web/core/workbook.js';
import { makeRowKey } from '../web/core/reconcile.js';

test('invoice review survives a rejected replacement, disappearance, reopen and reordered return', async () => {
  const original = await createSampleProject();
  const source = original.sources[0];
  const query = original.queries[0];
  const invoice = source.rows.find(row => row.invoice_id === 'INV-24001');
  const key = makeRowKey(invoice, query.table.keyColumns);
  assert.equal(key, '["INV-24001"]');
  const review = { overlay_note: 'Retain through refresh', overlay_approved: false };
  query.table.overlays[key] = structuredClone(review);
  const before = serializeProject(original);
  const replace = (project, rows) => replaceSourceVersion(project, source.id,
    { ...source, rows }, { allowUnsafeKey: false, refreshDate: '2026-08-22T12:00:00.000Z' });

  const duplicate = await replace(original, [...source.rows, invoice]);
  assert.equal(duplicate.ok, false);
  assert.equal(serializeProject(duplicate.project), before);
  assert.equal(serializeProject(original), before);

  const removed = await replace(original, source.rows.filter(row => row.invoice_id !== invoice.invoice_id));
  assert.equal(removed.ok, true);
  const reopened = parseProject(serializeProject(removed.project));
  assert.deepEqual(reopened.queries[0].table.orphans, { [key]: review });
  assert.deepEqual(reopened.queries[0].table.overlays, {});

  const returned = await replace(reopened, source.rows.slice().reverse());
  assert.equal(returned.ok, true);
  const restored = parseProject(serializeProject(returned.project)).queries[0].table;
  assert.deepEqual(restored.overlays, { [key]: review });
  assert.deepEqual(restored.orphans, {});
});
