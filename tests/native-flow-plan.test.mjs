import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_NATIVE_FLOW_STEPS,
  NATIVE_FLOW_COMMAND,
  NATIVE_FLOW_PLAN_VERSION,
  NativeFlowPlanError,
  analyzeNativeFlowPlan,
  compileNativeFlowPlan,
  createNativeFlowExecutionAdapter,
  normalizeNativeFlowResponse,
} from '../web/core/native-flow-plan.js';

const fingerprint = 'a'.repeat(16);
const snapshot = {
  snapshotHandle: 'native_binding_0123456789abcdef_snapshot_0000000000000001',
  artifactFingerprint: fingerprint,
  rowCount: 3,
  columns: [
    { name: 'id', dataType: 'text' },
    { name: 'name', dataType: 'text' },
    { name: 'category', dataType: 'text' },
    { name: 'note', dataType: 'text' },
  ],
};

function supportedFlow() {
  return `from "source_csv"
|> trim(["name"])
|> upper(["name"])
|> replace("note", "old", "new")
|> remove(["category"])
|> rename("note", "memo")
|> distinct(["name", "memo"])
|> key(["id"])
|> validate_not_null("id")
|> validate_unique(["id"])
|> limit(2)`;
}

function response(overrides = {}) {
  return {
    protocolVersion: 1,
    planVersion: 1,
    snapshotHandle: snapshot.snapshotHandle,
    artifactFingerprint: fingerprint,
    planFingerprint: 'b'.repeat(16),
    stepCount: 10,
    inputRowCount: 3,
    inputColumnCount: 4,
    outputRowCount: 2,
    outputColumnCount: 3,
    columns: [
      { name: 'id', dataType: 'text' },
      { name: 'name', dataType: 'text' },
      { name: 'memo', dataType: 'text' },
    ],
    keyColumns: ['id'],
    validations: [
      { stepIndex: 8, validationType: 'not_null', columns: ['id'], failures: 0 },
      { stepIndex: 9, validationType: 'unique', columns: ['id'], failures: 0 },
    ],
    offset: 0,
    limit: 25,
    rows: [
      ['1', 'ALICE', 'new value'],
      ['2', 'BOB', null],
    ],
    durationMs: 4,
    ...overrides,
  };
}

test('supported structural and text Flow steps compile to a bounded typed plan', () => {
  const analysis = compileNativeFlowPlan(supportedFlow(), snapshot.columns.map((column) => column.name));
  assert.equal(analysis.eligible, true);
  assert.equal(analysis.plan.planVersion, NATIVE_FLOW_PLAN_VERSION);
  assert.equal(analysis.plan.steps.length, 10);
  assert.deepEqual(analysis.outputColumns, ['id', 'name', 'memo']);
  assert.deepEqual(analysis.keyColumns, ['id']);
  assert.deepEqual(analysis.validations, [
    { stepIndex: 8, validationType: 'not_null', columns: ['id'] },
    { stepIndex: 9, validationType: 'unique', columns: ['id'] },
  ]);
  assert.deepEqual(analysis.plan.steps[0], { op: 'trim', columns: ['name'] });
  assert.deepEqual(analysis.plan.steps[2], {
    op: 'replace',
    column: 'note',
    search: 'old',
    replacement: 'new',
  });
  assert.ok(analysis.encodedBytes > 0);
});

test('unsupported formula, cast, sort, grouping, fill and unpivot steps select browser fallback', () => {
  const unsupported = ['filter', 'derive', 'cast', 'sort', 'group_sum', 'group_count', 'fill_down', 'fill_up', 'unpivot'];
  for (const op of unsupported) {
    const analysis = analyzeNativeFlowPlan({
      sourceRef: 'source_csv',
      valid: true,
      diagnostics: [],
      steps: [{ op, args: [] }],
    }, ['id']);
    assert.equal(analysis.eligible, false, op);
    assert.equal(analysis.code, 'native_flow_operation_unsupported', op);
    assert.equal(analysis.unsupportedStepIndex, 1, op);
    assert.equal(analysis.unsupportedOperation, op, op);
  }
});

test('invalid schema mutations and replace arguments fail closed', () => {
  const cases = [
    [{ op: 'select', args: [['missing']] }, 'native_flow_column_list_invalid'],
    [{ op: 'remove', args: [['id', 'value']] }, 'native_flow_empty_schema'],
    [{ op: 'rename', args: ['id', 'value'] }, 'native_flow_rename_collision'],
    [{ op: 'replace', args: ['value', '', 'x'] }, 'native_flow_replace_search_empty'],
    [{ op: 'trim', args: [['missing']] }, 'native_flow_column_missing'],
  ];
  for (const [step, code] of cases) {
    const analysis = analyzeNativeFlowPlan({
      sourceRef: 'source_csv',
      valid: true,
      diagnostics: [],
      steps: [step],
    }, ['id', 'value']);
    assert.equal(analysis.eligible, false, code);
    assert.equal(analysis.code, code, code);
  }
});

test('step and serialized plan boundaries are enforced before native invocation', () => {
  const tooMany = analyzeNativeFlowPlan({
    sourceRef: 'source_csv',
    valid: true,
    diagnostics: [],
    steps: Array.from({ length: MAX_NATIVE_FLOW_STEPS + 1 }, () => ({ op: 'limit', args: [1] })),
  }, ['id']);
  assert.equal(tooMany.code, 'native_flow_step_limit');

  const oversized = analyzeNativeFlowPlan({
    sourceRef: 'source_csv',
    valid: true,
    diagnostics: [],
    steps: Array.from({ length: MAX_NATIVE_FLOW_STEPS }, (_, index) => ({
      op: 'replace',
      args: ['id', `s${index}`, 'x'.repeat(4_096)],
    })),
  }, ['id']);
  assert.equal(oversized.code, 'native_flow_plan_size_limit');
});

test('adapter sends only snapshot identity, typed plan and bounded page state', async () => {
  const calls = [];
  const adapter = createNativeFlowExecutionAdapter({
    invoke: async (command, args) => {
      calls.push({ command, args });
      return response();
    },
  });
  const result = await adapter.execute({
    snapshot,
    flow: supportedFlow(),
    offset: 0,
    limit: 25,
  });
  assert.equal(result.outputRowCount, 2);
  assert.equal(result.rows.length, 2);
  assert.equal(result.hasMore, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, NATIVE_FLOW_COMMAND);
  assert.deepEqual(Object.keys(calls[0].args.request).sort(), [
    'artifactFingerprint',
    'limit',
    'offset',
    'planVersion',
    'protocolVersion',
    'snapshotHandle',
    'steps',
  ]);
  const serialized = JSON.stringify(calls[0].args.request).toLowerCase();
  assert.doesNotMatch(serialized, /path|directory|sql|rows/);
});

test('response normalization rejects identity, schema, page, row, key and validation drift', () => {
  const analysis = compileNativeFlowPlan(supportedFlow(), snapshot.columns.map((column) => column.name));
  const request = {
    protocolVersion: 1,
    planVersion: 1,
    snapshotHandle: snapshot.snapshotHandle,
    artifactFingerprint: fingerprint,
    steps: analysis.plan.steps,
    offset: 0,
    limit: 25,
  };
  const normalizedSnapshot = {
    ...snapshot,
    columnNames: snapshot.columns.map((column) => column.name),
  };
  const context = { request, snapshot: normalizedSnapshot, analysis };
  const cases = [
    [response({ snapshotHandle: 'native_binding_deadbeef_snapshot_0000000000000001' }), 'native_flow_snapshot_identity_mismatch'],
    [response({ columns: [{ name: 'wrong', dataType: 'text' }], outputColumnCount: 1 }), 'native_flow_output_schema_mismatch'],
    [response({ rows: [['1', 'ALICE'], ['2', 'BOB', null]] }), 'native_flow_row_shape_mismatch'],
    [response({ rows: [['1', 'ALICE', 'new value']] }), 'native_flow_page_window_mismatch'],
    [response({ keyColumns: [] }), 'native_flow_key_metadata_mismatch'],
    [response({ validations: [{ stepIndex: 8, validationType: 'other', columns: ['id'], failures: 0 }] }), 'native_flow_validation_type_invalid'],
    [response({ validations: [{ stepIndex: 8, validationType: 'not_null', columns: ['id'], failures: 0 }] }), 'native_flow_validation_metadata_mismatch'],
  ];
  for (const [raw, code] of cases) {
    assert.throws(
      () => normalizeNativeFlowResponse(raw, context),
      (error) => error instanceof NativeFlowPlanError && error.code === code,
      code,
    );
  }
});

test('native Flow responses fail closed on path, directory or SQL disclosure', () => {
  const analysis = compileNativeFlowPlan(supportedFlow(), snapshot.columns.map((column) => column.name));
  const context = {
    request: {
      protocolVersion: 1,
      planVersion: 1,
      snapshotHandle: snapshot.snapshotHandle,
      artifactFingerprint: fingerprint,
      steps: analysis.plan.steps,
      offset: 0,
      limit: 25,
    },
    snapshot: {
      ...snapshot,
      columnNames: snapshot.columns.map((column) => column.name),
    },
    analysis,
  };
  for (const leak of [
    { path: 'C:/secret/data.parquet' },
    { directoryPath: 'C:/secret' },
    { nested: { sql: 'select * from secret' } },
  ]) {
    assert.throws(
      () => normalizeNativeFlowResponse({ ...response(), ...leak }, context),
      (error) => error.code === 'native_flow_path_or_sql_disclosure',
    );
  }
});

test('browser-only contexts fail before native Flow invocation', async () => {
  const adapter = createNativeFlowExecutionAdapter({ scope: {} });
  await assert.rejects(
    () => adapter.execute({ snapshot, flow: 'from "source_csv"\n|> limit(1)' }),
    (error) => error.code === 'native_flow_invoke_unavailable',
  );
});

test('key and validation steps remain metadata while cleanup operations retain schema', () => {
  const analysis = compileNativeFlowPlan(`from "source_csv"
|> remove_repeated_headers()
|> remove_blank_rows()
|> key(["id"])
|> validate_not_null("id")
|> validate_unique(["id"])`, ['id', 'value']);
  assert.deepEqual(analysis.outputColumns, ['id', 'value']);
  assert.deepEqual(analysis.keyColumns, ['id']);
  assert.deepEqual(analysis.plan.steps.slice(-3), [
    { op: 'key', columns: ['id'] },
    { op: 'validate_not_null', column: 'id' },
    { op: 'validate_unique', columns: ['id'] },
  ]);
});
