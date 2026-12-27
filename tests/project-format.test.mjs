import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROJECT_FORMAT_VERSION,
  createEmptyProject,
  createSampleProject,
  parseProject,
  serializeProject,
  touchProject,
} from '../web/core/workbook.js';
import { PROJECT_KIND, projectContentSignature, validateProject } from '../web/core/project-format.js';
import { clone } from '../web/core/utils.js';

test('new projects use the current explicit project format', () => {
  const project = createEmptyProject('Format test');
  assert.equal(project.kind, PROJECT_KIND);
  assert.equal(project.formatVersion, PROJECT_FORMAT_VERSION);
  assert.equal(project.revision, 0);
  assert.equal(project.settings.autoBackup, true);
  assert.equal(project.settings.backupLimit, 20);
  assert.equal(validateProject(project).valid, true);
});

test('format 1 projects migrate to format 2 without losing workbook state', async () => {
  const current = await createSampleProject();
  const legacy = clone(current);
  legacy.formatVersion = 1;
  delete legacy.kind;
  delete legacy.revision;
  delete legacy.settings.autoBackup;
  delete legacy.settings.backupLimit;
  for (const source of legacy.sources) {
    delete source.parts;
    delete source.batch;
    delete source.profile.schemaPolicy;
    delete source.profile.includeSourceColumns;
  }

  const migrated = parseProject(JSON.stringify(legacy));
  assert.equal(migrated.kind, PROJECT_KIND);
  assert.equal(migrated.formatVersion, 2);
  assert.equal(migrated.settings.autoBackup, true);
  assert.equal(migrated.settings.backupLimit, 20);
  assert.equal(migrated.queries[0].currentSnapshotId, current.queries[0].currentSnapshotId);
  assert.equal(migrated.sources[0].rowCount, current.sources[0].rowCount);
});

test('portable serialization is deterministic and excludes local UI state', async () => {
  const project = await createSampleProject();
  const before = serializeProject(project);
  project.ui.tableSearch = 'vendor';
  project.ui.tablePage = 7;
  project.active.view = 'settings';
  const after = serializeProject(project);
  assert.equal(after, before);
  assert.ok(!after.includes('tableSearch'));
  assert.ok(!after.includes('"active"'));
  assert.equal(projectContentSignature(project), projectContentSignature(parseProject(after)));
});

test('project validation rejects broken references and unsafe imported IDs', async () => {
  const project = await createSampleProject();
  project.queries[0].sourceId = 'missing_source';
  assert.throws(() => parseProject(JSON.stringify(project)), /references missing source/i);

  const unsafe = await createSampleProject();
  unsafe.sources[0].id = 'source\" onclick=\"alert(1)';
  unsafe.queries[0].sourceId = unsafe.sources[0].id;
  assert.throws(() => parseProject(JSON.stringify(unsafe)), /safe stable identifier/i);
});


test('project validation rejects unsafe snapshot and refresh-run identities', async () => {
  const snapshotProject = await createSampleProject();
  snapshotProject.queries[0].snapshots[0].id = 'snapshot" data-action="navigate';
  snapshotProject.queries[0].currentSnapshotId = snapshotProject.queries[0].snapshots[0].id;
  assert.throws(() => parseProject(JSON.stringify(snapshotProject)), /safe stable identifier/i);

  const runProject = await createSampleProject();
  runProject.refreshRuns[0].id = 'refresh<script>';
  assert.throws(() => parseProject(JSON.stringify(runProject)), /safe stable identifier/i);
});

test('future project formats fail closed and authoritative changes advance revision', () => {
  const project = createEmptyProject('Revision test');
  const updatedAt = project.updatedAt;
  touchProject(project, '2026-08-24T12:00:00.000Z');
  assert.equal(project.revision, 1);
  assert.equal(project.updatedAt, '2026-08-24T12:00:00.000Z');
  assert.notEqual(project.updatedAt, updatedAt);

  const future = { ...project, formatVersion: PROJECT_FORMAT_VERSION + 1 };
  assert.throws(() => parseProject(JSON.stringify(future)), /supports up to/i);
});
