import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import {
  parseProjectScaleArgs,
  runProjectScaleProfile,
  runProjectScaleProbe,
} from '../scripts/profile-project-scale.mjs';

test('project-scale probe measures refresh and portable residuals without row payloads', async () => {
  const result = await runProjectScaleProbe({ rowCount: 240, iteration: 1 });
  assert.equal(result.rowCount, 240);
  assert.ok(result.sourceRows > 0);
  assert.ok(result.outputRows > 0);
  assert.ok(result.portableBytes > 0);
  assert.equal(result.portable.normalizedRows, 240);
  assert.ok(result.refresh.totalMs >= 0);
  assert.ok(result.refresh.flowMetricsMs >= 0);
  for (const [name, timing] of Object.entries(result.timings)) {
    assert.ok(Number.isFinite(timing.durationMs), name);
    assert.ok(timing.durationMs >= 0, name);
  }
  const encoded = JSON.stringify(result);
  assert.doesNotMatch(encoded, /Northstar Industrial|Redwood Freight|INV-24001|BENCH-\d|"rows"\s*:/);
  assert.doesNotMatch(encoded, /[A-Za-z]:\\|\/(?:Users|home|tmp)\//);
});

test('project-scale probe rejects lost reopened rows even when rowCount metadata is unchanged', () => {
  const loader = String.raw`
    export async function load(url, context, nextLoad) {
      const result = await nextLoad(url, context);
      if (url.endsWith('/web/core/workbook.js')) {
        result.source = String(result.source).replace('export function parseProject(', 'function originalParseProject(')
          + '\nexport function parseProject(...args) { const project = originalParseProject(...args); project.sources[0].rows.pop(); return project; }\n';
      }
      return result;
    }
  `;
  const probe = `
    import { register } from 'node:module';
    register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(loader)}`)}, import.meta.url);
    const { runProjectScaleProbe } = await import(${JSON.stringify(new URL('../scripts/profile-project-scale.mjs', import.meta.url).href)});
    const result = await runProjectScaleProbe({ rowCount: 120 });
    console.log(JSON.stringify({ normalizedRows: result.portable.normalizedRows, injectedActualRows: 119 }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stdout || child.stderr || 'Profiler accepted missing source rows.');
  assert.match(child.stderr, /Project-scale portable reopen row count mismatch/);
});

test('project-scale profile aggregates bounded scales without changing authority', async () => {
  const result = await runProjectScaleProfile({ rowCounts: [120], iterations: 2 });
  assert.equal(result.scales.length, 1);
  assert.equal(result.scales[0].runs.length, 2);
  assert.equal(result.scope.measurementOnly, true);
  assert.equal(result.scope.projectFormatChanged, false);
  assert.equal(result.scope.publicationAuthorityChanged, false);
  assert.equal(result.scope.storageImplementationChanged, false);
  assert.equal(result.scope.nativeExecutionChanged, false);
  assert.ok(result.scales[0].summary.medianPortableBytes > 0);
});

test('project-scale CLI parser supports explicit scales, iterations and 250K opt-in', () => {
  const parsed = parseProjectScaleArgs([
    '--rows=1000,10000',
    '--iterations=2',
    '--output=profile.json',
    '--include-250k',
  ]);
  assert.deepEqual(parsed.rowCounts, [1000, 10000, 250000]);
  assert.equal(parsed.iterations, 2);
  assert.equal(parsed.output, 'profile.json');
});
