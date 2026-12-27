import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

import {
  MAX_LOCAL_ARTIFACT_ROWS,
  parseLocalArtifactProfileArgs,
  runLocalArtifactProfile,
  runLocalArtifactScaleCase,
} from '../scripts/profile-local-artifacts.mjs';

test('bounded synthetic P0 profile preserves three snapshots and exact keyed review recovery', async () => {
  const result = await runLocalArtifactScaleCase({ rowCount: 240, chunkRows: 16 });
  assert.equal(result.rowCount, 240);
  assert.equal(result.snapshotCount, 3);
  assert.equal(result.reviewedRows, 200);
  assert.equal(result.deletedReviewRows, 50);
  assert.equal(result.orphanCountAfterRestore, 0);
  assert.equal(result.sourceOwners, 1);
  assert.equal(result.snapshotOwners, 3);
  assert.equal(result.exactPortableDigestMatched, true);
  assert.ok(result.portableBytes > 0);
  assert.ok(result.manifestBytes > 0);
  assert.ok(result.uniqueChunkBytes > 0);
  assert.ok(result.referencedChunkCount >= result.uniqueChunkCount);
  assert.ok(result.referencedChunkBytes >= result.uniqueChunkBytes);
  for (const time of Object.values(result.timingsMs)) {
    assert.ok(Number.isFinite(time) && time >= 0);
  }
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /BENCH-\d|synthetic-review-|invoice_amount|vendor_name|C:\\Users\\|\/home\/|\/Users\//);
});

test('scale profiler emits measurement-only summaries rather than project payloads', async () => {
  const result = await runLocalArtifactProfile({ rowCounts: [240], iterations: 1, chunkRows: 16 });
  assert.equal(result.authority.measurementOnly, true);
  assert.equal(result.authority.productionStorageChanged, false);
  assert.equal(result.authority.nativeAuthorityChanged, false);
  assert.equal(result.authority.portableProjectFormatChanged, false);
  assert.equal(result.scales[0].runs[0].snapshotCount, 3);
  assert.ok(result.scales[0].medianTimingsMs.partition >= 0);
  assert.equal(result.scales[0].runs[0].exactPortableDigestMatched, true);
});

test('bounded CLI parser rejects unsafe scales, unapproved 50K and in-repository evidence', async () => {
  const selected = parseLocalArtifactProfileArgs([
    '--rows=10000,25000,50000',
    '--iterations=2',
    '--chunk-rows=128',
    '--rss-limit-mib=2048',
    '--allow-50k',
  ]);
  assert.deepEqual(selected.rowCounts, [10_000, 25_000, 50_000]);
  assert.equal(selected.iterations, 2);
  assert.equal(selected.chunkRows, 128);
  assert.equal(selected.rssLimitMiB, 2048);
  assert.equal(MAX_LOCAL_ARTIFACT_ROWS, 50_000);
  assert.throws(() => parseLocalArtifactProfileArgs(['--rows=50000']), /requires explicit/);
  assert.throws(() => parseLocalArtifactProfileArgs(['--rows=50001']), /bounded integer/);
  assert.throws(() => parseLocalArtifactProfileArgs(['--rows=10000', '--chunk-rows=1001']), /bounded integer/);
  assert.throws(() => parseLocalArtifactProfileArgs(['--rows=10000', '--rss-limit-mib=4096']), /bounded integer/);
  assert.throws(() => parseLocalArtifactProfileArgs(['--rows=10000', '--output=evidence.json']), /absolute external path/);
  const inRepo = fileURLToPath(new URL('../synthetic-artifact-profile.json', import.meta.url));
  assert.throws(() => parseLocalArtifactProfileArgs(['--output=' + inRepo]), /outside the repository/);
  const profilerSource = await readFile(new URL('../scripts/profile-local-artifacts.mjs', import.meta.url), 'utf8');
  assert.match(profilerSource, /flag:\s*'wx'/);
});

test('P0 codec is not imported by live project, storage or export authorities', async () => {
  const livePaths = [
    '../web/app.js',
    '../web/core/workbook.js',
    '../web/core/project-format.js',
    '../web/core/storage.js',
    '../web/core/exporters.js',
    '../web/core/project-save-integrity.js',
  ];
  for (const localPath of livePaths) {
    const content = await readFile(new URL(localPath, import.meta.url), 'utf8');
    assert.doesNotMatch(
      content,
      /from\s*['"][^'"]*local-project-artifacts\.js['"]/,
      localPath + ' must not activate the experimental P0 codec.',
    );
  }
});
