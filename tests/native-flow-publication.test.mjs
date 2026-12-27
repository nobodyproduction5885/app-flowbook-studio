import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_NATIVE_FLOW_VERIFICATION_QUERIES,
  NativeFlowPublicationError,
  collectNativeFlowResult,
  verifyNativeFlowPublication,
} from '../web/core/native-flow-publication.js';
import { createNativeAutoRefreshController } from '../web/core/native-auto-refresh.js';
import {
  createEmptyProject,
  createQuery,
  createSource,
  replaceSourceVersion,
} from '../web/core/workbook.js';

const durableSnapshot = {
  snapshotHandle: 'native_binding_0123456789abcdef_snapshot_0000000000000001',
  artifactFingerprint: 'a'.repeat(16),
  rowCount: 3,
  columnCount: 2,
  columns: [
    { name: 'id', dataType: 'text' },
    { name: 'name', dataType: 'text' },
  ],
};

const supportedFlow = `from "source_csv"
|> trim(["name"])
|> upper(["name"])
|> key(["id"])
|> validate_not_null("id")
|> validate_unique(["id"])`;

function originalProject(overrides = {}) {
  return {
    id: 'project_alpha',
    sources: [{
      id: 'source_csv',
      name: 'Source CSV',
      fileName: 'source.csv',
      format: 'csv',
      rows: [{ id: 'OLD', name: 'Old' }],
      columns: ['id', 'name'],
      profile: { skipRows: 0, hasHeader: true, delimiter: ',', sheet: null },
      parts: [],
      batch: null,
    }],
    queries: [{
      id: 'query_main',
      sourceId: 'source_csv',
      flowText: supportedFlow,
      table: {
        keyColumns: ['id'],
        calculatedColumns: [],
        overlayColumns: [],
        overlays: {},
        orphans: {},
      },
    }],
    ...overrides,
  };
}

function publicationResult(overrides = {}) {
  const rows = [
    { id: 'A', name: 'ALICE' },
    { id: 'B', name: 'BOB' },
    { id: 'C', name: null },
  ];
  return {
    ok: true,
    snapshot: durableSnapshot,
    project: {
      ...originalProject(),
      sources: [{
        ...originalProject().sources[0],
        rows: [
          { id: 'A', name: ' alice ' },
          { id: 'B', name: 'bob' },
          { id: 'C', name: null },
        ],
      }],
      queries: [{
        ...originalProject().queries[0],
        table: {
          ...originalProject().queries[0].table,
          keyColumns: ['id'],
        },
        currentSnapshotId: 'snapshot_new',
        snapshots: [{
          id: 'snapshot_new',
          columns: ['id', 'name'],
          rows,
          rowCount: rows.length,
          validations: [
            { type: 'not_null', columns: ['id'], failures: 0 },
            { type: 'unique', columns: ['id'], failures: 0 },
          ],
        }],
      }],
    },
    rowsRead: 3,
    columnsRead: 2,
    publication: { results: [{ ok: true }] },
    linkRefresh: { generation: 1 },
    ...overrides,
  };
}

function nativeExecutor(rows = [
  ['A', 'ALICE'],
  ['B', 'BOB'],
  ['C', null],
], overrides = {}) {
  const calls = [];
  const executeFlow = async (input) => {
    calls.push(input);
    const pageRows = rows.slice(input.offset, input.offset + input.limit);
    return {
      planFingerprint: overrides.planFingerprint ?? 'b'.repeat(16),
      outputRowCount: rows.length,
      columns: [
        { name: 'id', dataType: 'text' },
        { name: 'name', dataType: 'text' },
      ],
      keyColumns: ['id'],
      validations: [
        { stepIndex: 4, validationType: 'not_null', columns: ['id'], failures: 0 },
        { stepIndex: 5, validationType: 'unique', columns: ['id'], failures: 0 },
      ],
      offset: input.offset,
      limit: input.limit,
      rows: pageRows,
      ...overrides.page,
    };
  };
  return { calls, executeFlow };
}

async function realWorkbookPublication() {
  const project = createEmptyProject('C7 real-shape project');
  const source = await createSource({
    id: 'source_csv',
    name: 'Source CSV',
    fileName: 'source.csv',
    format: 'csv',
    rows: [{ id: 'OLD', name: 'Old' }],
    columns: ['id', 'name'],
    profile: { skipRows: 0, hasHeader: true, delimiter: ',', sheet: null },
  });
  project.sources.push(source);
  const query = createQuery(source, 'C7 query', supportedFlow);
  project.queries.push(query);
  project.active.sourceId = source.id;
  project.active.queryId = query.id;

  const replaced = await replaceSourceVersion(project, source.id, {
    name: source.name,
    fileName: source.fileName,
    format: 'csv',
    rows: [
      { id: 'A', name: ' alice ' },
      { id: 'B', name: 'bob' },
      { id: 'C', name: null },
    ],
    columns: ['id', 'name'],
    profile: { skipRows: 0, hasHeader: true, delimiter: ',', sheet: null },
  }, { allowUnsafeKey: false });
  assert.equal(replaced.ok, true);
  return {
    originalProject: project,
    result: {
      ok: true,
      snapshot: durableSnapshot,
      project: replaced.project,
      rowsRead: 3,
      columnsRead: 2,
      publication: replaced,
      linkRefresh: { generation: 1 },
    },
  };
}

test('eligible printable-ASCII Flow output is shadow-verified before persistence', async () => {
  const native = nativeExecutor();
  const verification = await verifyNativeFlowPublication({
    originalProject: originalProject(),
    sourceId: 'source_csv',
    result: publicationResult(),
    executeFlow: native.executeFlow,
    pageSize: 2,
  });
  assert.equal(verification.passed, true);
  assert.equal(verification.verifiedQueryCount, 1);
  assert.equal(verification.browserOnlyQueryCount, 0);
  assert.equal(verification.outcomes[0].mode, 'native-shadow-verified');
  assert.equal(verification.outcomes[0].pageCount, 2);
  assert.deepEqual(native.calls.map(({ offset, limit }) => ({ offset, limit })), [
    { offset: 0, limit: 2 },
    { offset: 2, limit: 2 },
  ]);
});

test('real replaceSourceVersion output keeps key authority on the query table, not the snapshot', async () => {
  const { originalProject: current, result } = await realWorkbookPublication();
  const publishedQuery = result.project.queries[0];
  const browserSnapshot = publishedQuery.snapshots.find(
    (item) => item.id === publishedQuery.currentSnapshotId,
  );
  assert.deepEqual(publishedQuery.table.keyColumns, ['id']);
  assert.equal(Object.hasOwn(browserSnapshot, 'keyColumns'), false);

  const verification = await verifyNativeFlowPublication({
    originalProject: current,
    sourceId: 'source_csv',
    result,
    executeFlow: nativeExecutor().executeFlow,
    pageSize: 2,
  });
  assert.equal(verification.passed, true);
  assert.equal(verification.verifiedQueryCount, 1);
});

test('unsupported Flow remains browser-authoritative without native invocation', async () => {
  const current = originalProject({
    queries: [{
      ...originalProject().queries[0],
      flowText: 'from "source_csv"\n|> filter("[id] != null")',
    }],
  });
  const published = publicationResult();
  published.project.queries[0].flowText = current.queries[0].flowText;
  const native = nativeExecutor();
  const verification = await verifyNativeFlowPublication({
    originalProject: current,
    sourceId: 'source_csv',
    result: published,
    executeFlow: native.executeFlow,
  });
  assert.equal(verification.verifiedQueryCount, 0);
  assert.equal(verification.browserOnlyQueryCount, 1);
  assert.equal(verification.outcomes[0].code, 'native_flow_operation_unsupported');
  assert.equal(native.calls.length, 0);
});

test('non-ASCII and ASCII-control source values remain browser-authoritative', async () => {
  for (const unsafeValue of ['Álice', '\tAlice\t', 'Alice\nSmith']) {
    const published = publicationResult();
    published.project.sources[0].rows[0].name = unsafeValue;
    const native = nativeExecutor();
    const verification = await verifyNativeFlowPublication({
      originalProject: originalProject(),
      sourceId: 'source_csv',
      result: published,
      executeFlow: native.executeFlow,
    });
    assert.equal(verification.outcomes[0].code, 'native_flow_publication_text_domain_unsupported');
    assert.equal(native.calls.length, 0);
  }
});

test('ASCII-control source column names remain browser-authoritative before native invocation', async () => {
  for (const unsafeColumn of ['review\tstatus', 'review\nstatus', 'review\u001fstatus', 'review\u007fstatus']) {
    const published = publicationResult();
    published.project.sources[0].columns.push(unsafeColumn);
    const native = nativeExecutor();
    const verification = await verifyNativeFlowPublication({
      originalProject: originalProject(),
      sourceId: 'source_csv',
      result: published,
      executeFlow: native.executeFlow,
    });
    assert.equal(verification.outcomes[0].mode, 'browser');
    assert.equal(verification.browserOnlyQueryCount, 1);
    assert.equal(verification.verifiedQueryCount, 0);
    assert.equal(native.calls.length, 0);
  }
});

test('control characters in plan text remain browser-authoritative', async () => {
  const current = originalProject();
  current.queries[0].flowText = `from "source_csv"\n|> replace("name", "Alice", "Alice\\tReview")`;
  const published = publicationResult();
  published.project.queries[0].flowText = current.queries[0].flowText;
  const native = nativeExecutor();
  const verification = await verifyNativeFlowPublication({
    originalProject: current,
    sourceId: 'source_csv',
    result: published,
    executeFlow: native.executeFlow,
  });
  assert.equal(verification.outcomes[0].code, 'native_flow_publication_text_domain_unsupported');
  assert.equal(native.calls.length, 0);
});

test('calculated columns that replace Flow output stay browser-authoritative', async () => {
  const current = originalProject();
  current.queries[0].table.calculatedColumns = [{
    id: 'calc_name',
    name: 'name',
    formula: '"calculated"',
    type: 'text',
  }];
  const published = publicationResult();
  published.project.queries[0].table.calculatedColumns = current.queries[0].table.calculatedColumns;
  const native = nativeExecutor();
  const verification = await verifyNativeFlowPublication({
    originalProject: current,
    sourceId: 'source_csv',
    result: published,
    executeFlow: native.executeFlow,
  });
  assert.equal(verification.outcomes[0].code, 'native_flow_publication_calculated_override');
  assert.equal(native.calls.length, 0);
});

test('appended browser calculated columns do not invalidate native base equivalence', async () => {
  const current = originalProject();
  current.queries[0].table.calculatedColumns = [{
    id: 'calc_review',
    name: 'review_status',
    formula: '"ok"',
    type: 'text',
  }];
  const published = publicationResult();
  published.project.queries[0].table.calculatedColumns = current.queries[0].table.calculatedColumns;
  published.project.queries[0].snapshots[0].columns.push('review_status');
  for (const row of published.project.queries[0].snapshots[0].rows) row.review_status = 'ok';
  const verification = await verifyNativeFlowPublication({
    originalProject: current,
    sourceId: 'source_csv',
    result: published,
    executeFlow: nativeExecutor().executeFlow,
  });
  assert.equal(verification.verifiedQueryCount, 1);
  assert.equal(verification.passed, true);
});

test('row, order, key, or validation mismatch blocks publication verification', async () => {
  const cases = [
    {
      executeFlow: nativeExecutor([
        ['B', 'BOB'],
        ['A', 'ALICE'],
        ['C', null],
      ]).executeFlow,
      category: 'row_values_or_order',
    },
    {
      executeFlow: nativeExecutor(undefined, { page: { keyColumns: [] } }).executeFlow,
      category: 'key_metadata',
    },
    {
      executeFlow: nativeExecutor(undefined, {
        page: {
          validations: [
            { stepIndex: 4, validationType: 'not_null', columns: ['id'], failures: 1 },
            { stepIndex: 5, validationType: 'unique', columns: ['id'], failures: 0 },
          ],
        },
      }).executeFlow,
      category: 'validation_metadata',
    },
  ];
  for (const item of cases) {
    await assert.rejects(
      () => verifyNativeFlowPublication({
        originalProject: originalProject(),
        sourceId: 'source_csv',
        result: publicationResult(),
        executeFlow: item.executeFlow,
      }),
      (error) => (
        error instanceof NativeFlowPublicationError
        && error.code === 'native_flow_publication_mismatch'
        && error.details.category === item.category
      ),
    );
  }
});

test('page metadata and plan fingerprints must remain stable', async () => {
  let calls = 0;
  await assert.rejects(
    () => collectNativeFlowResult({
      executeFlow: async ({ offset, limit }) => {
        calls += 1;
        return {
          planFingerprint: calls === 1 ? 'a'.repeat(16) : 'b'.repeat(16),
          outputRowCount: 3,
          columns: [{ name: 'id', dataType: 'text' }],
          keyColumns: [],
          validations: [],
          offset,
          limit,
          rows: offset === 0 ? [['A'], ['B']] : [['C']],
        };
      },
      snapshot: durableSnapshot,
      flow: 'from "source_csv"\n|> select(["id"])',
      inputColumns: ['id', 'name'],
      pageSize: 2,
    }),
    (error) => error.code === 'native_flow_publication_plan_drift',
  );
});

test('verification query budget routes excess work to browser', async () => {
  const queries = Array.from({ length: MAX_NATIVE_FLOW_VERIFICATION_QUERIES + 1 }, (_, index) => ({
    ...originalProject().queries[0],
    id: `query_${index}`,
  }));
  const current = originalProject({ queries });
  const published = publicationResult();
  published.project.queries = queries.map((query, index) => ({
    ...query,
    table: { ...query.table, keyColumns: ['id'] },
    currentSnapshotId: `snapshot_${index}`,
    snapshots: [{
      ...publicationResult().project.queries[0].snapshots[0],
      id: `snapshot_${index}`,
    }],
  }));
  const native = nativeExecutor();
  const verification = await verifyNativeFlowPublication({
    originalProject: current,
    sourceId: 'source_csv',
    result: published,
    executeFlow: native.executeFlow,
  });
  assert.equal(verification.verifiedQueryCount, MAX_NATIVE_FLOW_VERIFICATION_QUERIES);
  assert.equal(verification.browserOnlyQueryCount, 1);
  assert.equal(verification.outcomes.at(-1).code, 'native_flow_publication_query_limit');
});

function readyControllerHarness(options = {}) {
  const bindingId = 'native_binding_0123456789abcdef';
  let persisted = 0;
  let verified = 0;
  const controller = createNativeAutoRefreshController({
    adapter: {
      async status() {
        return {
          protocolVersion: 1,
          bindingCount: 1,
          snapshotCount: 1,
          bindings: [{
            bindingId,
            fileName: 'source.csv',
            sourceAvailable: true,
            snapshotCount: 1,
            latestSnapshotHandle: `${bindingId}_snapshot_0000000000000001`,
          }],
          snapshots: [],
          unavailable: false,
        };
      },
      async refresh() {},
      async page() {},
    },
    links: {
      get() {
        return {
          projectId: 'project_alpha',
          sourceId: 'source_csv',
          bindingId,
          fileName: 'source.csv',
          linkedAt: '2026-09-01T00:00:00.000Z',
          lastRefresh: null,
        };
      },
      set() {},
    },
    publishCandidate: async () => ({ ok: true }),
    loadProject: async () => originalProject(),
    saveProject: async () => ({ pendingRecovery: false, persisted: true, storage: 'indexeddb' }),
    runNativeRefresh: async () => publicationResult(),
    verifyNativeFlowPublication: async () => {
      verified += 1;
      if (options.verificationError) throw options.verificationError;
      return { version: 1, verifiedQueryCount: 1, passed: true };
    },
    persistRefresh: async () => {
      assert.equal(verified, 1);
      persisted += 1;
      return { projectSaved: true, linkSummarySaved: true, warning: null };
    },
  });
  return { controller, metrics: () => ({ verified, persisted }) };
}

test('controller verifies native Flow before project persistence', async () => {
  const harness = readyControllerHarness();
  const result = await harness.controller.route({
    project: originalProject(),
    queryId: 'query_main',
  });
  assert.equal(result.route, 'native');
  assert.equal(result.ok, true);
  assert.equal(result.nativeFlowVerification.verifiedQueryCount, 1);
  assert.deepEqual(harness.metrics(), { verified: 1, persisted: 1 });
});

test('verification failure blocks persistence and browser retry', async () => {
  const harness = readyControllerHarness({
    verificationError: new NativeFlowPublicationError(
      'Shadow mismatch.',
      'native_flow_publication_mismatch',
    ),
  });
  const result = await harness.controller.route({
    project: originalProject(),
    queryId: 'query_main',
  });
  assert.equal(result.route, 'blocked');
  assert.equal(result.handled, true);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'native_flow_publication_mismatch');
  assert.match(result.error, /Shadow mismatch/);
  assert.deepEqual(harness.metrics(), { verified: 1, persisted: 0 });
});
