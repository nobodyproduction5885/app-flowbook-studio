import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  DEFAULT_EXECUTION_PAGE_SIZE,
  EXECUTION_PREFERENCES,
  EXECUTION_FLOW_PLAN_VERSION,
  EXECUTION_PROTOCOL_VERSION,
  MAX_EXECUTION_FLOW_PLAN_BYTES,
  MAX_EXECUTION_FLOW_STEPS,
  ExecutionContractError,
  discoverExecutionCapabilities,
  normalizeExecutionPageRequest,
  resolveTauriInvoke,
  selectExecutionMode,
} from '../web/core/execution-engine.js';

test('browser execution remains authoritative when Tauri is unavailable', async () => {
  const capabilities = await discoverExecutionCapabilities({ scope: {} });
  assert.equal(capabilities.protocolVersion, EXECUTION_PROTOCOL_VERSION);
  assert.equal(capabilities.browser.available, true);
  assert.equal(capabilities.browser.authoritative, true);
  assert.equal(capabilities.browser.features.flowExecution, false);
  assert.equal(capabilities.native.available, false);
  assert.deepEqual(selectExecutionMode(capabilities), {
    mode: 'browser',
    experimental: false,
    reason: 'Tauri invoke is unavailable in this runtime.',
  });
});

test('the existing native probe cannot claim data execution without compatible features', async () => {
  const capabilities = await discoverExecutionCapabilities({
    invoke: async () => ({
      application: 'Flowbook Studio',
      duckdbVersion: '1.5.0',
      executionMode: 'native-duckdb-adapter',
    }),
  });
  assert.equal(capabilities.native.available, true);
  assert.equal(capabilities.native.protocolVersion, null);
  assert.equal(capabilities.native.features.snapshotRegistration, false);
  assert.equal(capabilities.native.features.flowExecution, false);
  assert.equal(selectExecutionMode(capabilities).mode, 'browser');
  assert.throws(
    () => selectExecutionMode(capabilities, 'native'),
    (error) => error instanceof ExecutionContractError && error.code === 'native_execution_unavailable',
  );
});

test('compatible non-authoritative native execution remains an explicit experiment', async () => {
  const capabilities = await discoverExecutionCapabilities({
    invoke: async () => ({
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      authoritative: false,
      duckdbVersion: '1.5.0',
      features: { snapshotRegistration: true, pagedRead: true, sorting: true },
      limits: { maxPageSize: 10_000, maxOffset: 20_000_000, maxSearchLength: 1_000 },
    }),
  });
  assert.deepEqual(selectExecutionMode(capabilities), {
    mode: 'browser',
    experimental: false,
    reason: 'Native execution is available but not authoritative; browser execution remains selected.',
  });
  assert.deepEqual(selectExecutionMode(capabilities, 'native'), {
    mode: 'native',
    experimental: true,
    reason: 'Native execution is available only as an explicit non-authoritative experiment.',
  });
  assert.deepEqual(capabilities.native.limits, {
    maxPageSize: 1_000,
    maxOffset: 10_000_000,
    maxSearchLength: 512,
    nativeFlowPlanVersion: null,
    maxFlowSteps: null,
    maxFlowPlanBytes: null,
  });
});

test('auto mode selects only a compatible authoritative native boundary', async () => {
  const capabilities = await discoverExecutionCapabilities({
    invoke: async () => ({
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      authoritative: true,
      features: { snapshotRegistration: true, pagedRead: true },
    }),
  });
  assert.deepEqual(selectExecutionMode(capabilities), { mode: 'native', experimental: false, reason: null });
});

test('native probe failures retain a structured browser fallback', async () => {
  const capabilities = await discoverExecutionCapabilities({
    invoke: async () => {
      throw { code: 'native_down', message: 'native probe failed' };
    },
  });
  assert.equal(capabilities.native.available, false);
  assert.equal(capabilities.native.error, 'native probe failed');
  assert.equal(selectExecutionMode(capabilities).mode, 'browser');
});

test('Tauri invocation uses only the supported public global and preserves receiver binding', async () => {
  const calls = [];
  const core = {
    invoke(command, args) {
      assert.equal(this, core);
      calls.push([command, args]);
      return { ok: true };
    },
  };
  const bridge = resolveTauriInvoke({ __TAURI__: { core } });
  assert.deepEqual(bridge('native_engine_info', { profile: 'synthetic' }), { ok: true });
  assert.deepEqual(calls, [['native_engine_info', { profile: 'synthetic' }]]);

  const internalCalls = [];
  const internalOnly = { __TAURI_INTERNALS__: { invoke(command) { internalCalls.push(command); } } };
  assert.equal(resolveTauriInvoke(internalOnly), null);
  assert.equal(resolveTauriInvoke({}), null);
  const discovered = await discoverExecutionCapabilities({ scope: internalOnly });
  assert.equal(discovered.native.available, false);
  assert.equal(discovered.browser.authoritative, true);
  assert.deepEqual(internalCalls, []);
});

test('public native probe rejection reports native unavailable, never privileged browser publication', async () => {
  const denied = await discoverExecutionCapabilities({
    scope: { __TAURI__: { core: { invoke: async () => {
      throw new Error('Synthetic native permission denial');
    } } } },
  });
  assert.equal(denied.native.available, false);
  assert.equal(denied.native.authoritative, false);
  assert.equal(denied.native.error, 'Synthetic native permission denial');
  assert.equal(selectExecutionMode(denied).mode, 'browser');
  assert.throws(
    () => selectExecutionMode(denied, EXECUTION_PREFERENCES.NATIVE),
    (error) => error instanceof ExecutionContractError && error.code === 'native_execution_unavailable',
  );
});

test('page requests receive deterministic bounded defaults', () => {
  const fingerprint = 'a'.repeat(64);
  assert.deepEqual(normalizeExecutionPageRequest({ tableId: 'project:query', fingerprint }), {
    protocolVersion: EXECUTION_PROTOCOL_VERSION,
    tableId: 'project:query',
    fingerprint,
    offset: 0,
    limit: DEFAULT_EXECUTION_PAGE_SIZE,
    search: '',
    sort: null,
  });
  assert.deepEqual(normalizeExecutionPageRequest({
    tableId: 'project:query',
    fingerprint,
    offset: 100,
    limit: 250,
    search: ' vendor ',
    sort: { column: 'open_amount', direction: 'DESC' },
  }), {
    protocolVersion: EXECUTION_PROTOCOL_VERSION,
    tableId: 'project:query',
    fingerprint,
    offset: 100,
    limit: 250,
    search: 'vendor',
    sort: { column: 'open_amount', direction: 'desc' },
  });
});

test('page requests fail closed on unsafe or oversized input', () => {
  const valid = { tableId: 'table', fingerprint: 'b'.repeat(64) };
  const cases = [
    [{ ...valid, tableId: 'unsafe id' }, 'invalid_stable_id'],
    [{ ...valid, fingerprint: 'nope' }, 'invalid_fingerprint'],
    [{ ...valid, offset: -1 }, 'invalid_offset'],
    [{ ...valid, limit: 0 }, 'invalid_limit'],
    [{ ...valid, limit: 1_001 }, 'invalid_limit'],
    [{ ...valid, search: 'x'.repeat(513) }, 'search_limit'],
    [{ ...valid, sort: [] }, 'invalid_sort'],
    [{ ...valid, sort: { column: '', direction: 'asc' } }, 'invalid_column_name'],
    [{ ...valid, sort: { column: 'amount', direction: 'sideways' } }, 'invalid_sort_direction'],
  ];
  for (const [input, code] of cases) {
    assert.throws(
      () => normalizeExecutionPageRequest(input),
      (error) => error instanceof ExecutionContractError && error.code === code,
      `Expected ${code}`,
    );
  }
});

test('durable snapshot capability is normalized without changing browser authority', async () => {
  const capabilities = await discoverExecutionCapabilities({
    invoke: async () => ({
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      authoritative: false,
      features: {
        snapshotRegistration: true,
        pagedRead: true,
        durableSnapshots: true,
      },
    }),
  });
  assert.equal(capabilities.browser.features.durableSnapshots, false);
  assert.equal(capabilities.native.features.durableSnapshots, true);
  assert.equal(selectExecutionMode(capabilities).mode, 'browser');
});

test('native Flow capability and plan limits are normalized without promoting authority', async () => {
  const capabilities = await discoverExecutionCapabilities({
    invoke: async () => ({
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      authoritative: false,
      features: {
        snapshotRegistration: true,
        pagedRead: true,
        durableSnapshots: true,
        flowExecution: true,
      },
      limits: {
        nativeFlowPlanVersion: EXECUTION_FLOW_PLAN_VERSION,
        maxFlowSteps: 999,
        maxFlowPlanBytes: 999_999,
      },
    }),
  });
  assert.equal(capabilities.native.features.flowExecution, true);
  assert.equal(capabilities.native.limits.nativeFlowPlanVersion, EXECUTION_FLOW_PLAN_VERSION);
  assert.equal(capabilities.native.limits.maxFlowSteps, MAX_EXECUTION_FLOW_STEPS);
  assert.equal(capabilities.native.limits.maxFlowPlanBytes, MAX_EXECUTION_FLOW_PLAN_BYTES);
  assert.equal(selectExecutionMode(capabilities).mode, 'browser');
});

test('future native Flow plan versions are preserved rather than clamped into compatibility', async () => {
  const capabilities = await discoverExecutionCapabilities({
    invoke: async () => ({
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      authoritative: false,
      features: { snapshotRegistration: true, pagedRead: true, flowExecution: true },
      limits: { nativeFlowPlanVersion: EXECUTION_FLOW_PLAN_VERSION + 1 },
    }),
  });
  assert.equal(capabilities.native.limits.nativeFlowPlanVersion, EXECUTION_FLOW_PLAN_VERSION + 1);
  assert.notEqual(capabilities.native.limits.nativeFlowPlanVersion, EXECUTION_FLOW_PLAN_VERSION);
  assert.equal(selectExecutionMode(capabilities).mode, 'browser');
});

test('malformed native capability flags cannot silently promote native authority', async () => {
  const responses = [
    { authoritative: 'true', features: { snapshotRegistration: true, pagedRead: true } },
    { authoritative: 1, features: { snapshotRegistration: true, pagedRead: true } },
    { authoritative: true, features: { snapshotRegistration: 'true', pagedRead: true } },
    { authoritative: true, features: { snapshotRegistration: true, pagedRead: 'false' } },
    { authoritative: true, features: { snapshotRegistration: 1, pagedRead: true } },
    { authoritative: true, capabilities: { snapshot_registration: true, paged_read: 'true' } },
  ];
  for (const response of responses) {
    const capabilities = await discoverExecutionCapabilities({
      invoke: async () => ({ protocolVersion: EXECUTION_PROTOCOL_VERSION, ...response }),
    });
    assert.equal(capabilities.native.authoritative, response.authoritative === true);
    assert.equal(selectExecutionMode(capabilities).mode, 'browser');
    assert.notEqual(
      capabilities.native.features.snapshotRegistration && capabilities.native.features.pagedRead
        && capabilities.native.authoritative,
      true,
      'A non-boolean protocol flag must not activate automatic native execution.',
    );
  }

  const accepted = await discoverExecutionCapabilities({
    invoke: async () => ({
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      authoritative: true,
      capabilities: { snapshot_registration: true, paged_read: true },
    }),
  });
  assert.equal(accepted.native.features.snapshotRegistration, true);
  assert.equal(accepted.native.features.pagedRead, true);
  assert.equal(selectExecutionMode(accepted).mode, 'native');
});

test('the shipped base Tauri config declares the public global and no private invoke fallback', async () => {
  const config = JSON.parse(await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  assert.equal(config.app.withGlobalTauri, true);
  assert.equal(config.identifier, 'com.nobodyworld.flowbookstudio');
  const source = await readFile(new URL('../web/core/execution-engine.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /__TAURI_INTERNALS__/);
  assert.match(source, /__TAURI__\?\.core/);
});
