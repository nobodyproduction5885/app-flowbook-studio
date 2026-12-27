import { parseFlow } from './flow.js';
import {
  EXECUTION_FLOW_PLAN_VERSION,
  EXECUTION_PROTOCOL_VERSION,
  MAX_EXECUTION_FLOW_PLAN_BYTES,
  MAX_EXECUTION_FLOW_STEPS,
  ExecutionContractError,
  normalizeExecutionPageRequest,
  resolveTauriInvoke,
} from './execution-engine.js';

export const NATIVE_FLOW_PLAN_VERSION = EXECUTION_FLOW_PLAN_VERSION;
export const MAX_NATIVE_FLOW_STEPS = MAX_EXECUTION_FLOW_STEPS;
export const MAX_NATIVE_FLOW_PLAN_BYTES = MAX_EXECUTION_FLOW_PLAN_BYTES;
export const MAX_NATIVE_FLOW_TEXT_ARGUMENT = 4 * 1024;
export const NATIVE_FLOW_COMMAND = 'execute_durable_native_flow_plan';

export const NATIVE_FLOW_SUPPORTED_OPERATIONS = Object.freeze([
  'select',
  'remove',
  'rename',
  'trim',
  'upper',
  'lower',
  'replace',
  'limit',
  'distinct',
  'key',
  'validate_not_null',
  'validate_unique',
  'remove_blank_rows',
  'remove_repeated_headers',
]);

const SUPPORTED = new Set(NATIVE_FLOW_SUPPORTED_OPERATIONS);
const SAFE_FINGERPRINT = /^[A-Fa-f0-9]{16,128}$/;
const DISCLOSED_FIELD_NAMES = new Set([
  'path',
  'filepath',
  'absolutepath',
  'canonicalpath',
  'directory',
  'directorypath',
  'sql',
  'querysql',
]);

export class NativeFlowPlanError extends ExecutionContractError {
  constructor(message, code = 'native_flow_plan_error', details = null) {
    super(message, code, details);
    this.name = 'NativeFlowPlanError';
  }
}

export function analyzeNativeFlowPlan(flow, inputColumns = []) {
  let parsed;
  try {
    parsed = typeof flow === 'string' ? parseFlow(flow) : flow;
  } catch (error) {
    return ineligible(errorMessage(error), 'native_flow_parse_invalid', null, null);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.steps)) {
    return ineligible('A parsed Flow query is required.', 'native_flow_parse_invalid', null, null);
  }
  if (parsed.valid === false || parsed.diagnostics?.some((item) => item.severity === 'error')) {
    return ineligible(
      parsed.diagnostics?.find((item) => item.severity === 'error')?.message
        ?? 'The Flow query contains syntax errors.',
      'native_flow_parse_invalid',
      null,
      null,
    );
  }

  let columns;
  try {
    columns = normalizeColumnList(inputColumns, 'inputColumns', false);
  } catch (error) {
    return ineligible(errorMessage(error), error.code, null, null);
  }
  if (parsed.steps.length > MAX_NATIVE_FLOW_STEPS) {
    return ineligible(
      `Native Flow plans may contain at most ${MAX_NATIVE_FLOW_STEPS} steps.`,
      'native_flow_step_limit',
      MAX_NATIVE_FLOW_STEPS + 1,
      parsed.steps[MAX_NATIVE_FLOW_STEPS]?.op ?? null,
    );
  }

  const planSteps = [];
  let keyColumns = [];
  for (let index = 0; index < parsed.steps.length; index += 1) {
    const step = parsed.steps[index] ?? {};
    const op = String(step.op ?? '').toLowerCase();
    if (!SUPPORTED.has(op)) {
      return ineligible(
        `${op || 'Unknown operation'} is not supported by native Flow execution.`,
        'native_flow_operation_unsupported',
        index + 1,
        op || null,
      );
    }
    try {
      const normalized = normalizeStep(step, columns, index + 1);
      planSteps.push(normalized.step);
      columns = normalized.columns;
      if (normalized.keyColumns) keyColumns = normalized.keyColumns;
    } catch (error) {
      return ineligible(errorMessage(error), error.code, index + 1, op);
    }
  }

  const plan = {
    planVersion: NATIVE_FLOW_PLAN_VERSION,
    steps: planSteps,
  };
  const encodedBytes = new TextEncoder().encode(JSON.stringify(plan)).byteLength;
  if (encodedBytes > MAX_NATIVE_FLOW_PLAN_BYTES) {
    return ineligible(
      `Native Flow plans may not exceed ${MAX_NATIVE_FLOW_PLAN_BYTES} bytes.`,
      'native_flow_plan_size_limit',
      null,
      null,
    );
  }

  return {
    eligible: true,
    code: null,
    reason: null,
    unsupportedStepIndex: null,
    unsupportedOperation: null,
    sourceRef: parsed.sourceRef ?? null,
    plan,
    outputColumns: [...columns],
    keyColumns: [...keyColumns],
    validations: expectedValidations(planSteps),
    encodedBytes,
  };
}

export function compileNativeFlowPlan(flow, inputColumns = []) {
  const analysis = analyzeNativeFlowPlan(flow, inputColumns);
  if (!analysis.eligible) {
    throw new NativeFlowPlanError(
      analysis.reason,
      analysis.code,
      {
        stepIndex: analysis.unsupportedStepIndex,
        operation: analysis.unsupportedOperation,
      },
    );
  }
  return analysis;
}

export function createNativeFlowExecutionAdapter(options = {}) {
  const invoke = options.invoke ?? resolveTauriInvoke(options.scope ?? globalThis);

  async function execute(input = {}) {
    if (typeof invoke !== 'function') {
      throw new NativeFlowPlanError(
        'Tauri native Flow execution is unavailable.',
        'native_flow_invoke_unavailable',
      );
    }
    const snapshot = normalizeSnapshotIdentity(input.snapshot);
    const analysis = compileNativeFlowPlan(
      input.flow,
      input.inputColumns ?? snapshot.columnNames,
    );
    const normalizedPage = normalizeExecutionPageRequest({
      tableId: snapshot.snapshotHandle,
      fingerprint: snapshot.artifactFingerprint,
      offset: input.offset,
      limit: input.limit,
    });
    const request = {
      protocolVersion: EXECUTION_PROTOCOL_VERSION,
      planVersion: NATIVE_FLOW_PLAN_VERSION,
      snapshotHandle: normalizedPage.tableId,
      artifactFingerprint: normalizedPage.fingerprint,
      steps: analysis.plan.steps,
      offset: normalizedPage.offset,
      limit: normalizedPage.limit,
    };
    const raw = await invoke(NATIVE_FLOW_COMMAND, { request });
    return normalizeNativeFlowResponse(raw, { request, snapshot, analysis });
  }

  return Object.freeze({ execute });
}

export function normalizeNativeFlowResponse(raw, context) {
  assertNoDisclosedFields(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.rows)) {
    throw new NativeFlowPlanError(
      'Native Flow execution returned an invalid response.',
      'invalid_native_flow_response',
    );
  }
  const { request, snapshot, analysis } = context;
  if (raw.protocolVersion !== EXECUTION_PROTOCOL_VERSION || raw.planVersion !== NATIVE_FLOW_PLAN_VERSION) {
    throw new NativeFlowPlanError(
      'Native Flow execution returned an unsupported protocol or plan version.',
      'native_flow_version_mismatch',
    );
  }
  const snapshotHandle = normalizeStableId(raw.snapshotHandle, 'snapshotHandle');
  const artifactFingerprint = normalizeFingerprint(raw.artifactFingerprint);
  if (snapshotHandle !== request.snapshotHandle || artifactFingerprint !== request.artifactFingerprint) {
    throw new NativeFlowPlanError(
      'Native Flow execution returned a different snapshot identity.',
      'native_flow_snapshot_identity_mismatch',
    );
  }
  const planFingerprint = normalizeFingerprint(raw.planFingerprint);
  const stepCount = normalizeInteger(raw.stepCount, 0, MAX_NATIVE_FLOW_STEPS, 'stepCount');
  if (stepCount !== analysis.plan.steps.length) {
    throw new NativeFlowPlanError(
      'Native Flow execution returned a different step count.',
      'native_flow_step_count_mismatch',
    );
  }
  const inputRowCount = normalizeInteger(raw.inputRowCount, 0, 5_000_000, 'inputRowCount');
  const inputColumnCount = normalizeInteger(raw.inputColumnCount, 1, 256, 'inputColumnCount');
  if (inputRowCount !== snapshot.rowCount || inputColumnCount !== snapshot.columnNames.length) {
    throw new NativeFlowPlanError(
      'Native Flow input metadata does not match the durable snapshot.',
      'native_flow_input_metadata_mismatch',
    );
  }
  const columns = normalizeColumnDescriptors(raw.columns);
  const outputColumnCount = normalizeInteger(raw.outputColumnCount, 1, 256, 'outputColumnCount');
  if (outputColumnCount !== columns.length || !sameNames(columns, analysis.outputColumns)) {
    throw new NativeFlowPlanError(
      'Native Flow output schema does not match the compiled plan.',
      'native_flow_output_schema_mismatch',
    );
  }
  const outputRowCount = normalizeInteger(raw.outputRowCount, 0, inputRowCount, 'outputRowCount');
  const offset = normalizeInteger(raw.offset, 0, 10_000_000, 'offset');
  const limit = normalizeInteger(raw.limit, 1, 1_000, 'limit');
  const expectedPageLength = Math.min(limit, Math.max(0, outputRowCount - offset));
  if (
    offset !== request.offset
    || limit !== request.limit
    || raw.rows.length !== expectedPageLength
  ) {
    throw new NativeFlowPlanError(
      'Native Flow output page does not match the request.',
      'native_flow_page_window_mismatch',
    );
  }
  const rows = raw.rows.map((row, index) => normalizeRow(row, columns.length, index));
  const keyColumns = normalizeColumnList(raw.keyColumns ?? [], 'keyColumns', true);
  if (!sameStrings(keyColumns, analysis.keyColumns)) {
    throw new NativeFlowPlanError(
      'Native Flow stable-key metadata does not match the compiled plan.',
      'native_flow_key_metadata_mismatch',
    );
  }
  const validations = normalizeValidations(raw.validations ?? []);
  if (!sameValidations(validations, analysis.validations)) {
    throw new NativeFlowPlanError(
      'Native Flow validation metadata does not match the compiled plan.',
      'native_flow_validation_metadata_mismatch',
    );
  }
  const durationMs = Number(raw.durationMs ?? 0);
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    throw new NativeFlowPlanError(
      'Native Flow duration must be non-negative.',
      'native_flow_duration_invalid',
    );
  }

  return {
    protocolVersion: EXECUTION_PROTOCOL_VERSION,
    planVersion: NATIVE_FLOW_PLAN_VERSION,
    snapshotHandle,
    artifactFingerprint,
    planFingerprint,
    stepCount,
    inputRowCount,
    inputColumnCount,
    outputRowCount,
    outputColumnCount,
    columns,
    keyColumns,
    validations,
    offset,
    limit,
    rows,
    hasMore: offset + rows.length < outputRowCount,
    durationMs,
  };
}

function normalizeStep(step, currentColumns, stepIndex) {
  const op = String(step.op ?? '').toLowerCase();
  const args = Array.isArray(step.args) ? step.args : [];
  if (op === 'select') {
    const requested = flattenColumns(args);
    const selected = requested.filter((column) => currentColumns.includes(column));
    normalizeColumnList(selected, `steps[${stepIndex}].columns`, false);
    return { step: { op, columns: selected }, columns: selected };
  }
  if (op === 'remove') {
    const requested = normalizeColumnList(flattenColumns(args), `steps[${stepIndex}].columns`, true);
    for (const column of requested) requireColumn(column, currentColumns, stepIndex);
    const removed = new Set(requested);
    const columns = currentColumns.filter((column) => !removed.has(column));
    if (!columns.length) {
      throw new NativeFlowPlanError(
        `Native Flow step ${stepIndex} would remove every visible column.`,
        'native_flow_empty_schema',
      );
    }
    return { step: { op, columns: requested }, columns };
  }
  if (op === 'rename') {
    const from = String(args[0] ?? '');
    const to = normalizeColumnName(args[1], `steps[${stepIndex}].to`);
    requireColumn(from, currentColumns, stepIndex);
    if (from !== to && currentColumns.includes(to)) {
      throw new NativeFlowPlanError(
        `Native Flow step ${stepIndex} would create a duplicate column.`,
        'native_flow_rename_collision',
      );
    }
    return {
      step: { op, from, to },
      columns: currentColumns.map((column) => column === from ? to : column),
    };
  }
  if (op === 'trim' || op === 'upper' || op === 'lower') {
    const columns = normalizeColumnList(flattenColumns(args), `steps[${stepIndex}].columns`, false);
    for (const column of columns) requireColumn(column, currentColumns, stepIndex);
    return { step: { op, columns }, columns: currentColumns };
  }
  if (op === 'replace') {
    const column = String(args[0] ?? '');
    requireColumn(column, currentColumns, stepIndex);
    const search = normalizeTextArgument(args[1], `steps[${stepIndex}].search`);
    const replacement = normalizeTextArgument(args[2] ?? '', `steps[${stepIndex}].replacement`);
    if (!search) {
      throw new NativeFlowPlanError(
        'Native Flow replace requires a non-empty search value.',
        'native_flow_replace_search_empty',
      );
    }
    return { step: { op, column, search, replacement }, columns: currentColumns };
  }
  if (op === 'limit') {
    const raw = Number(args[0]);
    if (!Number.isFinite(raw)) {
      throw new NativeFlowPlanError('Native Flow limit must be numeric.', 'native_flow_limit_invalid');
    }
    const count = Math.max(0, Math.trunc(raw));
    if (count > 5_000_000) {
      throw new NativeFlowPlanError(
        'Native Flow limit exceeds the accepted row boundary.',
        'native_flow_limit_invalid',
      );
    }
    return { step: { op, count }, columns: currentColumns };
  }
  if (op === 'distinct') {
    const requested = flattenColumns(args);
    const columns = requested.length
      ? normalizeColumnList(requested, `steps[${stepIndex}].columns`, false)
      : [...currentColumns];
    for (const column of columns) requireColumn(column, currentColumns, stepIndex);
    return { step: { op, columns }, columns: currentColumns };
  }
  if (op === 'key') {
    const columns = normalizeColumnList(flattenColumns(args), `steps[${stepIndex}].columns`, false);
    for (const column of columns) requireColumn(column, currentColumns, stepIndex);
    return { step: { op, columns }, columns: currentColumns, keyColumns: columns };
  }
  if (op === 'validate_not_null') {
    const column = String(args[0] ?? '');
    requireColumn(column, currentColumns, stepIndex);
    return { step: { op, column }, columns: currentColumns };
  }
  if (op === 'validate_unique') {
    const columns = normalizeColumnList(flattenColumns(args), `steps[${stepIndex}].columns`, false);
    for (const column of columns) requireColumn(column, currentColumns, stepIndex);
    return { step: { op, columns }, columns: currentColumns };
  }
  if (op === 'remove_blank_rows' || op === 'remove_repeated_headers') {
    if (args.length) {
      throw new NativeFlowPlanError(
        `${op} does not accept arguments in native Flow execution.`,
        'native_flow_arguments_invalid',
      );
    }
    return { step: { op }, columns: currentColumns };
  }
  throw new NativeFlowPlanError(
    `${op} is not supported by native Flow execution.`,
    'native_flow_operation_unsupported',
  );
}

function normalizeSnapshotIdentity(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new NativeFlowPlanError(
      'A durable snapshot identity is required.',
      'native_flow_snapshot_missing',
    );
  }
  const columns = normalizeColumnDescriptors(snapshot.columns);
  return {
    snapshotHandle: normalizeStableId(snapshot.snapshotHandle, 'snapshot.snapshotHandle'),
    artifactFingerprint: normalizeFingerprint(snapshot.artifactFingerprint),
    rowCount: normalizeInteger(snapshot.rowCount, 0, 5_000_000, 'snapshot.rowCount'),
    columns,
    columnNames: columns.map((column) => column.name),
  };
}

function normalizeColumnDescriptors(value) {
  if (!Array.isArray(value) || !value.length || value.length > 256) {
    throw new NativeFlowPlanError('Native Flow columns are invalid.', 'native_flow_columns_invalid');
  }
  const names = normalizeColumnList(value.map((column) => column?.name), 'columns', false);
  return names.map((name, index) => {
    if (String(value[index]?.dataType ?? '').toLowerCase() !== 'text') {
      throw new NativeFlowPlanError(
        'Native Flow Phase C6 accepts text output columns only.',
        'native_flow_column_type_unsupported',
      );
    }
    return { name, dataType: 'text' };
  });
}

function normalizeValidations(value) {
  if (!Array.isArray(value) || value.length > MAX_NATIVE_FLOW_STEPS) {
    throw new NativeFlowPlanError(
      'Native Flow validation results are invalid.',
      'native_flow_validations_invalid',
    );
  }
  return value.map((item) => {
    const stepIndex = normalizeInteger(item?.stepIndex, 1, MAX_NATIVE_FLOW_STEPS, 'validation.stepIndex');
    const validationType = String(item?.validationType ?? '');
    if (!['not_null', 'unique'].includes(validationType)) {
      throw new NativeFlowPlanError(
        'Native Flow returned an unknown validation type.',
        'native_flow_validation_type_invalid',
      );
    }
    const columns = normalizeColumnList(item?.columns, 'validation.columns', false);
    const failures = normalizeInteger(item?.failures, 0, 5_000_000, 'validation.failures');
    return { stepIndex, validationType, columns, failures };
  });
}

function expectedValidations(steps) {
  const results = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step.op === 'validate_not_null') {
      results.push({ stepIndex: index + 1, validationType: 'not_null', columns: [step.column] });
    } else if (step.op === 'validate_unique') {
      results.push({ stepIndex: index + 1, validationType: 'unique', columns: [...step.columns] });
    }
  }
  return results;
}

function normalizeRow(row, columnCount, rowIndex) {
  if (!Array.isArray(row) || row.length !== columnCount) {
    throw new NativeFlowPlanError(
      `Native Flow row ${rowIndex + 1} does not match the output schema.`,
      'native_flow_row_shape_mismatch',
    );
  }
  return row.map((value, columnIndex) => {
    if (value === null || typeof value === 'string') return value;
    throw new NativeFlowPlanError(
      `Native Flow row ${rowIndex + 1}, column ${columnIndex + 1} is not text or null.`,
      'native_flow_cell_type_mismatch',
    );
  });
}

function normalizeColumnList(value, path, allowEmpty) {
  if (!Array.isArray(value) || (!allowEmpty && !value.length) || value.length > 256) {
    throw new NativeFlowPlanError(`${path} is invalid.`, 'native_flow_column_list_invalid');
  }
  const seen = new Set();
  return value.map((item, index) => {
    const column = normalizeColumnName(item, `${path}[${index}]`);
    if (seen.has(column)) {
      throw new NativeFlowPlanError(`${path} repeats a column.`, 'native_flow_duplicate_column');
    }
    seen.add(column);
    return column;
  });
}

function normalizeColumnName(value, path) {
  const text = String(value ?? '');
  if (!text || text.length > 512 || /[\u0000-\u001f\u007f]/u.test(text)) {
    throw new NativeFlowPlanError(
      `${path} must contain 1 to 512 printable characters.`,
      'native_flow_column_invalid',
    );
  }
  return text;
}

function normalizeTextArgument(value, path) {
  const text = String(value ?? '');
  if (text.length > MAX_NATIVE_FLOW_TEXT_ARGUMENT || text.includes('\0')) {
    throw new NativeFlowPlanError(
      `${path} exceeds the accepted text boundary.`,
      'native_flow_text_argument_invalid',
    );
  }
  return text;
}

function normalizeStableId(value, path) {
  const text = String(value ?? '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(text)) {
    throw new NativeFlowPlanError(`${path} is unsafe.`, 'native_flow_stable_id_invalid');
  }
  return text;
}

function normalizeFingerprint(value) {
  const text = String(value ?? '').toLowerCase();
  if (!SAFE_FINGERPRINT.test(text)) {
    throw new NativeFlowPlanError(
      'Native Flow fingerprint must contain 16 to 128 hexadecimal characters.',
      'native_flow_fingerprint_invalid',
    );
  }
  return text;
}

function normalizeInteger(value, minimum, maximum, path) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new NativeFlowPlanError(
      `${path} must be an integer from ${minimum} to ${maximum}.`,
      'native_flow_integer_invalid',
    );
  }
  return number;
}

function requireColumn(column, columns, stepIndex) {
  normalizeColumnName(column, `steps[${stepIndex}].column`);
  if (!columns.includes(column)) {
    throw new NativeFlowPlanError(
      `Native Flow step ${stepIndex} references an unavailable column.`,
      'native_flow_column_missing',
    );
  }
}

function flattenColumns(args) {
  return args
    .flatMap((value) => Array.isArray(value) ? value : [value])
    .filter((value) => value !== null && value !== undefined && String(value) !== '')
    .map(String);
}

function sameNames(descriptors, expected) {
  return descriptors.length === expected.length
    && descriptors.every((column, index) => column.name === expected[index]);
}

function sameStrings(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameValidations(actual, expected) {
  return actual.length === expected.length && actual.every((item, index) => {
    const target = expected[index];
    return item.stepIndex === target.stepIndex
      && item.validationType === target.validationType
      && sameStrings(item.columns, target.columns);
  });
}

function assertNoDisclosedFields(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replaceAll('_', '').replaceAll('-', '');
    if (DISCLOSED_FIELD_NAMES.has(normalized)) {
      throw new NativeFlowPlanError(
        `Native Flow response exposed forbidden field ${JSON.stringify(key)}.`,
        'native_flow_path_or_sql_disclosure',
      );
    }
    assertNoDisclosedFields(child, seen);
  }
}

function ineligible(reason, code, stepIndex, operation) {
  return {
    eligible: false,
    code: String(code ?? 'native_flow_plan_ineligible'),
    reason: String(reason ?? 'The Flow plan is not eligible for native execution.'),
    unsupportedStepIndex: stepIndex,
    unsupportedOperation: operation,
    sourceRef: null,
    plan: null,
    outputColumns: [],
    keyColumns: [],
    validations: [],
    encodedBytes: 0,
  };
}

function errorMessage(error) {
  if (typeof error?.message === 'string' && error.message) return error.message;
  return String(error);
}
