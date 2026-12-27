import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeFlowPublicationVerifier } from '../web/core/native-flow-publication.js';

function project() {
  return {
    id: 'project_alpha',
    queries: [
      { id: 'query_1', sourceId: 'source_csv' },
      { id: 'query_2', sourceId: 'source_csv' },
    ],
  };
}

test('unavailable native Flow capability stays browser-authoritative without native invocation', async () => {
  let nativeInvokes = 0;
  const verify = createNativeFlowPublicationVerifier({
    executeFlow: async () => {
      nativeInvokes += 1;
      throw new Error('must not execute');
    },
    discoverCapabilities: async () => ({
      native: {
        available: false,
        protocolVersion: null,
        features: {},
        limits: {},
      },
    }),
  });

  const result = await verify({
    originalProject: project(),
    sourceId: 'source_csv',
    result: { ok: true },
  });

  assert.equal(result.mode, 'browser-only');
  assert.equal(result.verifiedQueryCount, 0);
  assert.equal(result.browserOnlyQueryCount, 2);
  assert.equal(result.dependentQueryCount, 2);
  assert.equal(nativeInvokes, 0);
  assert.ok(result.outcomes.every((item) => (
    item.mode === 'browser'
    && item.code === 'native_flow_publication_capability_unavailable'
  )));
});

test('incompatible native Flow plan capability stays browser-authoritative', async () => {
  let nativeInvokes = 0;
  const verify = createNativeFlowPublicationVerifier({
    executeFlow: async () => {
      nativeInvokes += 1;
      throw new Error('must not execute');
    },
    discoverCapabilities: async () => ({
      native: {
        available: true,
        protocolVersion: 1,
        features: { flowExecution: true, durableSnapshots: true },
        limits: {
          nativeFlowPlanVersion: 2,
          maxFlowSteps: 32,
          maxFlowPlanBytes: 65536,
          maxPageSize: 1000,
        },
      },
    }),
  });

  const result = await verify({
    originalProject: project(),
    sourceId: 'source_csv',
    result: { ok: true },
  });

  assert.equal(result.mode, 'browser-only');
  assert.equal(result.browserOnlyQueryCount, 2);
  assert.equal(nativeInvokes, 0);
});
