import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LOCAL_ARTIFACT_MANIFEST_KIND,
  LOCAL_ARTIFACT_MANIFEST_VERSION,
  partitionProjectArtifacts,
  rehydrateProjectArtifacts,
  ProjectArtifactContractError,
} from '../web/core/local-project-artifacts.js';
import {
  createEmptyProject,
  createQuery,
  createSampleProject,
  createSource,
  getCurrentSnapshot,
  getMaterializedTable,
  replaceSourceVersion,
  refreshQuery,
  serializeProject,
} from '../web/core/workbook.js';
import { makeRowKey, setOverlayValue } from '../web/core/reconcile.js';
import { projectContentSignature } from '../web/core/project-format.js';
import { stableStringify } from '../web/core/utils.js';
import { sampleRows } from '../web/sample-data.js';

const DATE = '2026-08-22T12:00:00.000Z';

async function withReviews() {
  const project = await createSampleProject();
  const query = project.queries[0];
  const key = makeRowKey(getCurrentSnapshot(project).rows[0], query.table.keyColumns);
  assert.ok(key);
  query.table.overlays = setOverlayValue(query.table.overlays, key, 'overlay_approved', true);
  query.table.overlays = setOverlayValue(query.table.overlays, key, 'overlay_note', 'synthetic review');
  return { project, key };
}

async function partitioned() {
  const { project } = await withReviews();
  return partitionProjectArtifacts(project, { chunkRows: 4 });
}

function expectCode(error, code) {
  assert.ok(error instanceof ProjectArtifactContractError);
  assert.equal(error.code, code);
  return true;
}

test('pure manifest round-trips the real sample with keys, reviews and exact portable bytes', async () => {
  const { project, key } = await withReviews();
  const original = stableStringify(project);
  const { manifest, artifacts } = await partitionProjectArtifacts(project, { chunkRows: 4 });
  assert.equal(stableStringify(project), original, 'partition must not mutate the caller');
  assert.equal(manifest.kind, LOCAL_ARTIFACT_MANIFEST_KIND);
  assert.equal(manifest.version, LOCAL_ARTIFACT_MANIFEST_VERSION);
  assert.equal(manifest.project.id, project.id);
  assert.deepEqual(manifest.project.sources.map((source) => source.rows), [[]]);
  assert.ok(manifest.project.queries[0].snapshots.every((snapshot) => snapshot.rows.length === 0));
  assert.equal(manifest.project.queries[0].table.overlays[key].overlay_note, 'synthetic review');
  assert.ok(artifacts.size > 1);
  for (const [digest, artifact] of artifacts) {
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.equal(artifact.digest, digest);
    assert.ok(artifact.bytes > 0);
  }
  const restored = await rehydrateProjectArtifacts({ manifest, artifacts });
  assert.equal(serializeProject(restored), serializeProject(project));
  assert.equal(projectContentSignature(restored), projectContentSignature(project));
  assert.deepEqual(restored.active, project.active);
  assert.deepEqual(restored.ui, project.ui);
  assert.deepEqual(restored.refreshRuns, project.refreshRuns);
  assert.deepEqual(restored.queries[0].table, project.queries[0].table);
  assert.equal(restored.queries[0].currentSnapshotId, project.queries[0].currentSnapshotId);
  assert.equal(getMaterializedTable(restored).rows.find((row) => row.__row_key === key)?.reviewer_note, 'synthetic review');
});

test('retained changed-source snapshots and orphan recovery round-trip without losing review identity', async () => {
  const { project, key } = await withReviews();
  const columns = Object.keys(sampleRows[0]);
  const changed = await replaceSourceVersion(project, 'source_ap_aging', {
    name: 'AP Aging Export',
    fileName: 'synthetic-changed.csv',
    format: 'csv',
    columns,
    rows: sampleRows.slice(1),
  }, { refreshDate: DATE });
  assert.equal(changed.ok, true);
  assert.equal(changed.project.queries[0].table.orphans[key].overlay_note, 'synthetic review');
  const restored = await replaceSourceVersion(changed.project, 'source_ap_aging', {
    name: 'AP Aging Export',
    fileName: 'synthetic-restored.csv',
    format: 'csv',
    columns,
    rows: sampleRows,
  }, { refreshDate: DATE });
  assert.equal(restored.ok, true);
  assert.ok(restored.project.queries[0].snapshots.length >= 3);
  assert.equal(restored.project.queries[0].table.overlays[key].overlay_note, 'synthetic review');
  const separated = await partitionProjectArtifacts(restored.project, { chunkRows: 5 });
  const roundTrip = await rehydrateProjectArtifacts(separated);
  assert.equal(serializeProject(roundTrip), serializeProject(restored.project));
  assert.equal(roundTrip.queries[0].currentSnapshotId, restored.project.queries[0].currentSnapshotId);
  assert.equal(roundTrip.queries[0].snapshots.length, restored.project.queries[0].snapshots.length);
  assert.equal(roundTrip.queries[0].table.overlays[key].overlay_approved, true);
  assert.equal(roundTrip.queries[0].table.orphans[key], undefined);
});

test('identical source chunks use one immutable artifact across distinct owners', async () => {
  const project = createEmptyProject('Chunk sharing');
  const rows = Array.from({ length: 11 }, (_, id) => ({ id: `ID-${id}`, value: `V-${id}` }));
  const source = await createSource({ id: 'source_a', name: 'A', rows, columns: ['id', 'value'], format: 'csv' });
  project.sources.push(source, { ...structuredClone(source), id: 'source_b', name: 'B' });
  const query = createQuery(source, 'A', 'from "source_a"\n|> key(["id"])');
  project.queries.push(query);
  project.active.sourceId = source.id;
  project.active.queryId = query.id;
  const refreshed = await refreshQuery(project, query.id, null, { refreshDate: DATE });
  assert.equal(refreshed.ok, true);
  const separated = await partitionProjectArtifacts(refreshed.project, { chunkRows: 4 });
  const sources = separated.manifest.parts.filter((part) => part.owner === 'source');
  assert.deepEqual(sources[0].chunks, sources[1].chunks);
  const totalRefs = separated.manifest.parts.reduce((sum, part) => sum + part.chunks.length, 0);
  assert.ok(separated.artifacts.size < totalRefs);
  const restored = await rehydrateProjectArtifacts(separated);
  assert.equal(serializeProject(restored), serializeProject(refreshed.project));
});

test('missing/corrupt/extra artifacts fail closed without returning a partial project', async () => {
  const data = await partitioned();
  const [first] = data.artifacts.keys();
  const missing = new Map(data.artifacts);
  missing.delete(first);
  await assert.rejects(() => rehydrateProjectArtifacts({ ...data, artifacts: missing }), (e) => expectCode(e, 'artifact_missing_or_invalid'));

  const tampered = new Map(data.artifacts);
  tampered.set(first, { ...tampered.get(first), payload: '[]' });
  await assert.rejects(() => rehydrateProjectArtifacts({ ...data, artifacts: tampered }), (e) => expectCode(e, 'artifact_integrity_mismatch'));

  const extra = new Map(data.artifacts);
  extra.set('a'.repeat(64), { version: 1, digest: 'a'.repeat(64), bytes: 2, rowCount: 0, payload: '[]' });
  await assert.rejects(() => rehydrateProjectArtifacts({ ...data, artifacts: extra }), (e) => expectCode(e, 'artifact_manifest_incomplete'));
});

test('invalid manifests and row-count mismatches fail closed', async () => {
  const data = await partitioned();
  const mutated = (apply) => {
    const manifest = structuredClone(data.manifest);
    apply(manifest);
    return { manifest, artifacts: data.artifacts };
  };
  await assert.rejects(() => rehydrateProjectArtifacts(mutated((m) => { m.version = 999; })), (e) => expectCode(e, 'artifact_manifest_version_invalid'));
  await assert.rejects(() => rehydrateProjectArtifacts(mutated((m) => { m.projectId = 'other'; })), (e) => expectCode(e, 'artifact_project_identity_invalid'));
  await assert.rejects(() => rehydrateProjectArtifacts(mutated((m) => { m.parts[0].rowCount += 1; })), (e) => expectCode(e, 'artifact_row_count_mismatch'));
  await assert.rejects(() => rehydrateProjectArtifacts(mutated((m) => { m.parts.pop(); })), (e) => expectCode(e, 'artifact_manifest_incomplete'));
  await assert.rejects(() => rehydrateProjectArtifacts(mutated((m) => { m.parts.push(structuredClone(m.parts[0])); })), (e) => expectCode(e, 'artifact_owner_invalid'));
  await assert.rejects(() => rehydrateProjectArtifacts(mutated((m) => { m.project.sources[0].rows.push({ injected: true }); })), (e) => expectCode(e, 'artifact_manifest_embedded_rows'));
  await assert.rejects(() => rehydrateProjectArtifacts(mutated((m) => { m.parts[0].chunks[0].digest = '../escape'; })), (e) => expectCode(e, 'artifact_chunk_reference_invalid'));
});

test('partition rejects mismatched source metadata or unsafe chunk requests', async () => {
  const { project } = await withReviews();
  project.sources[0].rowCount += 1;
  await assert.rejects(() => partitionProjectArtifacts(project), (e) => expectCode(e, 'artifact_row_count_mismatch'));
  await assert.rejects(() => partitionProjectArtifacts(project, { chunkRows: 0 }), (e) => expectCode(e, 'artifact_chunk_rows_invalid'));
});

test('owner identities containing colons remain unambiguous across distinct snapshot pairs', async () => {
  const project = await createSampleProject();
  const original = project.queries[0];
  const oldId = original.id;
  original.id = 'query:a';
  original.snapshots[0].id = 'b';
  original.currentSnapshotId = 'b';
  for (const run of project.refreshRuns) {
    if (run.queryId === oldId) run.queryId = original.id;
  }
  const sibling = structuredClone(original);
  sibling.id = 'query';
  sibling.snapshots[0].id = 'a:b';
  sibling.currentSnapshotId = 'a:b';
  project.queries.push(sibling);
  const separated = await partitionProjectArtifacts(project, { chunkRows: 8 });
  const owners = separated.manifest.parts.filter((part) => part.owner === 'snapshot');
  assert.equal(owners.length, 2);
  const roundTrip = await rehydrateProjectArtifacts(separated);
  assert.equal(serializeProject(roundTrip), serializeProject(project));
  assert.deepEqual(roundTrip.queries.map((query) => query.currentSnapshotId), ['b', 'a:b']);
});

test('manifest checksum rejects modified reviews, reordered chunks, and missing digest', async () => {
  const data = await partitioned();
  assert.match(data.manifest.digest, /^[a-f0-9]{64}$/);
  const altered = (update) => {
    const manifest = structuredClone(data.manifest);
    update(manifest);
    return { manifest, artifacts: data.artifacts };
  };
  await assert.rejects(
    () => rehydrateProjectArtifacts(altered((manifest) => {
      const overlays = manifest.project.queries[0].table.overlays;
      const reviewed = Object.keys(overlays)[0];
      overlays[reviewed].overlay_note = 'changed review without resealing manifest';
    })),
    (error) => expectCode(error, 'artifact_manifest_integrity_mismatch'),
  );
  await assert.rejects(
    () => rehydrateProjectArtifacts(altered((manifest) => {
      const chunks = manifest.parts.find((part) => part.owner === 'source').chunks;
      [chunks[0], chunks[1]] = [chunks[1], chunks[0]];
    })),
    (error) => expectCode(error, 'artifact_manifest_integrity_mismatch'),
  );
  await assert.rejects(
    () => rehydrateProjectArtifacts(altered((manifest) => { delete manifest.digest; })),
    (error) => expectCode(error, 'artifact_manifest_integrity_mismatch'),
  );
});
