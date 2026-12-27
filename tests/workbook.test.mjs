import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addSourceToProject,
  createEmptyProject,
  createSampleProject,
  getCurrentSnapshot,
  getMaterializedTable,
  parseProject,
  refreshQuery,
  replaceSourceVersion,
  serializeProject,
} from '../web/core/workbook.js';
import { makeRowKey, setOverlayValue } from '../web/core/reconcile.js';

test('sample workbook builds an end-to-end refreshable table', async () => {
  const project = await createSampleProject();
  const snapshot = getCurrentSnapshot(project);
  const table = getMaterializedTable(project);
  assert.ok(snapshot);
  assert.ok(snapshot.rowCount > 0);
  assert.ok(table.columns.includes('open_amount'));
  assert.ok(table.columns.includes('age_days'));
  assert.ok(table.columns.includes('approved'));
  assert.equal(project.refreshRuns[0].status, 'success');
});

test('project serialization round-trips authoritative state', async () => {
  const project = await createSampleProject();
  const parsed = parseProject(serializeProject(project));
  assert.equal(parsed.name, project.name);
  assert.equal(parsed.sources.length, project.sources.length);
  assert.equal(parsed.queries[0].snapshots[0].fingerprint, project.queries[0].snapshots[0].fingerprint);
});

test('a failed query refresh retains the last good snapshot', async () => {
  const project = await createSampleProject();
  const queryId = project.active.queryId;
  const previousSnapshotId = project.queries[0].currentSnapshotId;
  project.queries[0].flowText += '\n|> cast("missing_column", "number")';
  const result = await refreshQuery(project, queryId);
  assert.equal(result.ok, false);
  assert.equal(result.project.queries[0].currentSnapshotId, previousSnapshotId);
  assert.equal(result.project.refreshRuns[0].status, 'failed');
});

test('source replacement reconciles overlays by stable key across reorder, removal and insertion', async () => {
  let project = await createSampleProject();
  const query = project.queries[0];
  const table = getMaterializedTable(project);
  const target = table.rows[0];
  const rowKey = makeRowKey(target, query.table.keyColumns);
  query.table.overlays = setOverlayValue(query.table.overlays, rowKey, 'overlay_note', 'Keep with this invoice');
  const originalSource = project.sources[0];
  const retained = originalSource.rows.filter((row) => row.invoice_id !== target.invoice_id).reverse();
  retained.push({
    ...originalSource.rows[0],
    invoice_id: 'INV-NEW-9001',
    invoice_amount: '900.00',
    amount_paid: '0.00',
  });
  const result = await replaceSourceVersion(project, originalSource.id, {
    name: originalSource.name,
    fileName: 'ap-aging-v2.csv',
    format: 'csv',
    rows: retained,
    columns: originalSource.columns,
  }, { refreshDate: '2026-08-23T12:00:00.000Z', allowUnsafeKey: false });
  assert.equal(result.ok, true);
  project = result.project;
  const refreshedQuery = project.queries[0];
  assert.equal(Object.keys(refreshedQuery.table.orphans).length, 1);
  assert.equal(refreshedQuery.table.orphans[rowKey].overlay_note, 'Keep with this invoice');
  assert.ok(getMaterializedTable(project).rows.some((row) => row.invoice_id === 'INV-NEW-9001'));
});


test('batch source metadata and provenance survive portable project round-trip', async () => {
  let project = createEmptyProject('Batch source');
  project = await addSourceToProject(project, {
    id: 'source_monthly_batch',
    name: 'Monthly reports',
    fileName: 'monthly-batch (2 files)',
    format: 'batch',
    columns: ['id', 'amount', '__flowbook_source_file'],
    rows: [
      { id: 'A', amount: 10, __flowbook_source_file: 'july.csv' },
      { id: 'B', amount: 20, __flowbook_source_file: 'august.csv' },
    ],
    profile: { schemaPolicy: 'union', includeSourceColumns: true },
    parts: [
      { fileName: 'july.csv', relativePath: 'monthly/july.csv', rowCount: 1, columns: ['id', 'amount'] },
      { fileName: 'august.csv', relativePath: 'monthly/august.csv', rowCount: 1, columns: ['id', 'amount'] },
    ],
    batch: { fileCount: 2, skippedFiles: [], schemaPolicy: 'union', hasSchemaDrift: false },
  });
  const parsed = parseProject(serializeProject(project));
  assert.equal(parsed.sources[0].format, 'batch');
  assert.equal(parsed.sources[0].batch.fileCount, 2);
  assert.equal(parsed.sources[0].parts[1].relativePath, 'monthly/august.csv');
  assert.equal(parsed.sources[0].rows[0].__flowbook_source_file, 'july.csv');
});
