import {
  EXECUTION_PROTOCOL_VERSION,
  MAX_EXECUTION_FLOW_PLAN_BYTES,
  MAX_EXECUTION_FLOW_STEPS,
  discoverExecutionCapabilities,
} from './execution-engine.js';
import {
  NATIVE_FLOW_PLAN_VERSION,
  analyzeNativeFlowPlan,
  createNativeFlowExecutionAdapter,
} from './native-flow-plan.js';

export const NATIVE_FLOW_PUBLICATION_VERIFICATION_VERSION = 1;
export const NATIVE_FLOW_VERIFICATION_PAGE_SIZE = 1_000;
export const MAX_NATIVE_FLOW_VERIFICATION_QUERIES = 8;
export const MAX_NATIVE_FLOW_VERIFICATION_CELLS = 10_000_000;

export class NativeFlowPublicationError extends Error {
  constructor(message, code = 'native_flow_publication_error', details = null) {
    super(message);
    this.name = 'NativeFlowPublicationError';
    this.code = code;
    this.details = details;
  }
}

export function createNativeFlowPublicationVerifier(options = {}) {
  const flowAdapter = options.flowAdapter ?? createNativeFlowExecutionAdapter({
    invoke: options.invoke,
    scope: options.scope,
  });
  const executeFlow = options.executeFlow ?? ((input) => flowAdapter.execute(input));
  const discoverCapabilities = options.discoverCapabilities ?? (() => discoverExecutionCapabilities({
    invoke: options.invoke,
    scope: options.scope,
  }));

  return async (input) => {
    const capabilities = await discoverCapabilities();
    const readiness = nativeFlowVerificationReadiness(capabilities);
    if (!readiness.ready) {
      return browserOnlyCapabilityResult(input, readiness.code, readiness.reason);
    }
    return verifyNativeFlowPublication({ ...input, executeFlow });
  };
}

export async function verifyNativeFlowPublication(options = {}) {
  const originalProject = options.originalProject;
  const result = options.result;
  const sourceId = String(options.sourceId ?? '');
  const executeFlow = options.executeFlow;
  const pageSize = normalizeLimit(
    options.pageSize,
    NATIVE_FLOW_VERIFICATION_PAGE_SIZE,
    NATIVE_FLOW_VERIFICATION_PAGE_SIZE,
    'pageSize',
  );
  const maxQueries = normalizeLimit(
    options.maxQueries,
    MAX_NATIVE_FLOW_VERIFICATION_QUERIES,
    MAX_NATIVE_FLOW_VERIFICATION_QUERIES,
    'maxQueries',
  );
  const maxCells = normalizeLimit(
    options.maxCells,
    MAX_NATIVE_FLOW_VERIFICATION_CELLS,
    MAX_NATIVE_FLOW_VERIFICATION_CELLS,
    'maxCells',
  );

  validateVerificationInput(originalProject, sourceId);
  if (!result?.ok || !result.project || !result.snapshot) {
    throw new NativeFlowPublicationError(
      'A successful unpublished native refresh result is required.',
      'native_flow_publication_result_missing',
    );
  }
  if (typeof executeFlow !== 'function') {
    throw new NativeFlowPublicationError(
      'A native Flow execution function is required.',
      'native_flow_publication_executor_missing',
    );
  }

  const source = result.project.sources?.find((item) => item.id === sourceId) ?? null;
  if (!source || !Array.isArray(source.columns) || !Array.isArray(source.rows)) {
    throw new NativeFlowPublicationError(
      'The unpublished browser source candidate is unavailable.',
      'native_flow_publication_source_candidate_missing',
      { sourceId },
    );
  }

  const textSafe = sourceUsesPublicationSafeTextOrNull(source);
  const dependentQueries = originalProject.queries.filter((query) => query.sourceId === sourceId);
  const outcomes = [];
  let verifiedQueryCount = 0;
  let browserOnlyQueryCount = 0;
  let verifiedCells = 0;

  for (const query of dependentQueries) {
    const analysis = analyzeNativeFlowPlan(query.flowText, source.columns);
    const skip = publicationSkipReason({
      query,
      analysis,
      textSafe,
      planTextSafe: planUsesPublicationSafeText(analysis.plan ?? null),
      verifiedQueryCount,
      maxQueries,
      verifiedCells,
      maxCells,
      sourceRowCount: source.rows.length,
    });
    if (skip) {
      browserOnlyQueryCount += 1;
      outcomes.push({
        queryId: query.id,
        mode: 'browser',
        code: skip.code,
        reason: skip.reason,
      });
      continue;
    }

    const publishedQuery = result.project.queries?.find((item) => item.id === query.id) ?? null;
    const browserSnapshot = publishedQuery?.snapshots?.find(
      (item) => item.id === publishedQuery.currentSnapshotId,
    ) ?? null;
    if (!publishedQuery || !browserSnapshot || !Array.isArray(browserSnapshot.rows) || !Array.isArray(browserSnapshot.columns)) {
      throw mismatch(query.id, 'published_snapshot_missing');
    }

    const native = await collectNativeFlowResult({
      executeFlow,
      snapshot: result.snapshot,
      flow: query.flowText,
      inputColumns: source.columns,
      pageSize,
      maxCells: Math.max(1, maxCells - verifiedCells),
    });
    compareNativeToBrowser({
      query,
      publishedQuery,
      analysis,
      native,
      browserSnapshot,
    });

    const cells = native.outputRowCount * native.columns.length;
    verifiedCells += cells;
    verifiedQueryCount += 1;
    outcomes.push({
      queryId: query.id,
      mode: 'native-shadow-verified',
      code: null,
      outputRowCount: native.outputRowCount,
      outputColumnCount: native.columns.length,
      pageCount: native.pageCount,
      planFingerprint: native.planFingerprint,
      keyColumnCount: native.keyColumns.length,
      validationCount: native.validations.length,
    });
  }

  return {
    version: NATIVE_FLOW_PUBLICATION_VERIFICATION_VERSION,
    mode: 'shadow-verification',
    verifiedQueryCount,
    browserOnlyQueryCount,
    dependentQueryCount: dependentQueries.length,
    verifiedCells,
    outcomes,
    passed: true,
  };
}

export async function collectNativeFlowResult(options = {}) {
  const executeFlow = options.executeFlow;
  if (typeof executeFlow !== 'function') {
    throw new NativeFlowPublicationError(
      'A native Flow execution function is required.',
      'native_flow_publication_executor_missing',
    );
  }
  const pageSize = normalizeLimit(
    options.pageSize,
    NATIVE_FLOW_VERIFICATION_PAGE_SIZE,
    NATIVE_FLOW_VERIFICATION_PAGE_SIZE,
    'pageSize',
  );
  const maxCells = normalizeLimit(
    options.maxCells,
    MAX_NATIVE_FLOW_VERIFICATION_CELLS,
    MAX_NATIVE_FLOW_VERIFICATION_CELLS,
    'maxCells',
  );

  let offset = 0;
  let first = null;
  let planFingerprint = null;
  const rows = [];
  let pageCount = 0;

  do {
    const page = await executeFlow({
      snapshot: options.snapshot,
      flow: options.flow,
      inputColumns: options.inputColumns,
      offset,
      limit: pageSize,
    });
    validatePageContinuity(first, page, offset, pageSize, planFingerprint);
    first ??= page;
    planFingerprint ??= page.planFingerprint;

    const cells = page.outputRowCount * page.columns.length;
    if (cells > maxCells) {
      throw new NativeFlowPublicationError(
        'Native Flow shadow verification exceeds the accepted cell boundary.',
        'native_flow_publication_cell_limit',
        { outputRowCount: page.outputRowCount, outputColumnCount: page.columns.length, maxCells },
      );
    }
    if (!page.rows.length && offset < page.outputRowCount) {
      throw new NativeFlowPublicationError(
        'Native Flow shadow verification ended before the declared output row count.',
        'native_flow_publication_incomplete_page',
      );
    }
    rows.push(...page.rows);
    offset += page.rows.length;
    pageCount += 1;
  } while (offset < first.outputRowCount);

  if (rows.length !== first.outputRowCount) {
    throw new NativeFlowPublicationError(
      'Native Flow shadow verification returned an inconsistent row count.',
      'native_flow_publication_row_count_mismatch',
      { expected: first.outputRowCount, actual: rows.length },
    );
  }

  return {
    columns: first.columns.map((column) => ({ ...column })),
    rows,
    outputRowCount: first.outputRowCount,
    keyColumns: [...first.keyColumns],
    validations: first.validations.map((item) => ({
      ...item,
      columns: [...item.columns],
    })),
    planFingerprint,
    pageCount,
  };
}

function nativeFlowVerificationReadiness(capabilities) {
  const native = capabilities?.native;
  const limits = native?.limits ?? {};
  const features = native?.features ?? {};
  const ready = Boolean(
    native?.available
    && native.protocolVersion === EXECUTION_PROTOCOL_VERSION
    && features.flowExecution
    && features.durableSnapshots
    && limits.nativeFlowPlanVersion === NATIVE_FLOW_PLAN_VERSION
    && limits.maxFlowSteps === MAX_EXECUTION_FLOW_STEPS
    && limits.maxFlowPlanBytes === MAX_EXECUTION_FLOW_PLAN_BYTES
    && Number(limits.maxPageSize) >= NATIVE_FLOW_VERIFICATION_PAGE_SIZE
  );
  return ready
    ? { ready: true, code: null, reason: null }
    : {
        ready: false,
        code: 'native_flow_publication_capability_unavailable',
        reason: 'The compatible native Flow verification capability is unavailable; browser Flow remains authoritative.',
      };
}

function browserOnlyCapabilityResult(input, code, reason) {
  const originalProject = input?.originalProject;
  const sourceId = String(input?.sourceId ?? '');
  validateVerificationInput(originalProject, sourceId);
  const dependentQueries = originalProject.queries.filter((query) => query.sourceId === sourceId);
  return {
    version: NATIVE_FLOW_PUBLICATION_VERIFICATION_VERSION,
    mode: 'browser-only',
    verifiedQueryCount: 0,
    browserOnlyQueryCount: dependentQueries.length,
    dependentQueryCount: dependentQueries.length,
    verifiedCells: 0,
    outcomes: dependentQueries.map((query) => ({
      queryId: query.id,
      mode: 'browser',
      code,
      reason,
    })),
    passed: true,
  };
}

function validateVerificationInput(originalProject, sourceId) {
  if (!originalProject || !Array.isArray(originalProject.queries)) {
    throw new NativeFlowPublicationError(
      'The pre-refresh project is required for native Flow verification.',
      'native_flow_publication_project_missing',
    );
  }
  if (!sourceId) {
    throw new NativeFlowPublicationError(
      'A source identity is required for native Flow verification.',
      'native_flow_publication_source_missing',
    );
  }
}

function publicationSkipReason({
  query,
  analysis,
  textSafe,
  planTextSafe,
  verifiedQueryCount,
  maxQueries,
  verifiedCells,
  maxCells,
  sourceRowCount,
}) {
  if (!analysis.eligible) {
    return {
      code: analysis.code ?? 'native_flow_publication_plan_ineligible',
      reason: analysis.reason ?? 'The Flow query remains browser-authoritative.',
    };
  }
  if (!textSafe || !planTextSafe) {
    return {
      code: 'native_flow_publication_text_domain_unsupported',
      reason: 'Native Flow publication verification is limited to printable ASCII text/null values without control characters.',
    };
  }
  const calculatedNames = new Set(
    (query.table?.calculatedColumns ?? []).map((column) => String(column?.name ?? '')),
  );
  if (analysis.outputColumns.some((column) => calculatedNames.has(column))) {
    return {
      code: 'native_flow_publication_calculated_override',
      reason: 'A calculated column replaces a Flow output column, so browser execution remains authoritative.',
    };
  }
  if (verifiedQueryCount >= maxQueries) {
    return {
      code: 'native_flow_publication_query_limit',
      reason: `At most ${maxQueries} dependent queries are shadow-verified per refresh.`,
    };
  }
  const estimatedCells = sourceRowCount * analysis.outputColumns.length;
  if (estimatedCells > maxCells - verifiedCells) {
    return {
      code: 'native_flow_publication_cell_limit',
      reason: 'The query exceeds the bounded native Flow shadow-verification cell budget.',
    };
  }
  return null;
}

function compareNativeToBrowser({ query, publishedQuery, analysis, native, browserSnapshot }) {
  const nativeColumns = native.columns.map((column) => column.name);
  if (!sameStrings(nativeColumns, analysis.outputColumns)) {
    throw mismatch(query.id, 'native_output_schema');
  }
  if (!sameStrings(nativeColumns, browserSnapshot.columns.slice(0, nativeColumns.length))) {
    throw mismatch(query.id, 'browser_output_schema');
  }
  if (browserSnapshot.rows.length !== native.outputRowCount) {
    throw mismatch(query.id, 'output_row_count', {
      native: native.outputRowCount,
      browser: browserSnapshot.rows.length,
    });
  }

  const browserRows = browserSnapshot.rows.map((row) => (
    nativeColumns.map((column) => normalizeCell(row?.[column]))
  ));
  if (!sameRows(native.rows, browserRows)) {
    throw mismatch(query.id, 'row_values_or_order');
  }

  if (
    analysis.keyColumns.length
    && !sameStrings(native.keyColumns, publishedQuery.table?.keyColumns ?? [])
  ) {
    throw mismatch(query.id, 'key_metadata');
  }

  const browserValidations = (browserSnapshot.validations ?? []).map((item) => ({
    validationType: String(item?.type ?? ''),
    columns: [...(item?.columns ?? [])],
    failures: Number(item?.failures ?? 0),
  }));
  const nativeValidations = native.validations.map((item) => ({
    validationType: item.validationType,
    columns: [...item.columns],
    failures: item.failures,
  }));
  if (!sameValidationResults(nativeValidations, browserValidations)) {
    throw mismatch(query.id, 'validation_metadata');
  }
}

function validatePageContinuity(first, page, offset, limit, planFingerprint) {
  if (!page || !Array.isArray(page.rows) || !Array.isArray(page.columns)) {
    throw new NativeFlowPublicationError(
      'Native Flow shadow verification returned an invalid page.',
      'native_flow_publication_page_invalid',
    );
  }
  if (page.offset !== offset || page.limit !== limit) {
    throw new NativeFlowPublicationError(
      'Native Flow shadow verification returned a different page window.',
      'native_flow_publication_page_window_mismatch',
    );
  }
  if (first) {
    if (
      page.outputRowCount !== first.outputRowCount
      || !sameColumnDescriptors(page.columns, first.columns)
      || !sameStrings(page.keyColumns, first.keyColumns)
      || !sameValidationResults(page.validations, first.validations)
    ) {
      throw new NativeFlowPublicationError(
        'Native Flow shadow verification metadata changed between pages.',
        'native_flow_publication_page_metadata_drift',
      );
    }
  }
  if (planFingerprint && page.planFingerprint !== planFingerprint) {
    throw new NativeFlowPublicationError(
      'Native Flow plan fingerprint changed between pages.',
      'native_flow_publication_plan_drift',
    );
  }
}

function isPublicationSafeText(value) {
  return /^[\x20-\x7e]*$/u.test(String(value ?? ''));
}

function planUsesPublicationSafeText(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return isPublicationSafeText(value);
  if (Array.isArray(value)) return value.every(planUsesPublicationSafeText);
  if (typeof value === 'object') {
    return Object.entries(value).every(([key, item]) => (
      isPublicationSafeText(key) && planUsesPublicationSafeText(item)
    ));
  }
  return true;
}

function sourceUsesPublicationSafeTextOrNull(source) {
  if (!source.columns.every(isPublicationSafeText)) return false;
  for (const row of source.rows) {
    for (const column of source.columns) {
      const value = row?.[column];
      if (value === null || value === undefined) continue;
      if (typeof value !== 'string' || !isPublicationSafeText(value)) return false;
    }
  }
  return true;
}

function sameRows(left, right) {
  if (left.length !== right.length) return false;
  for (let row = 0; row < left.length; row += 1) {
    if (left[row].length !== right[row].length) return false;
    for (let column = 0; column < left[row].length; column += 1) {
      if (normalizeCell(left[row][column]) !== normalizeCell(right[row][column])) return false;
    }
  }
  return true;
}

function normalizeCell(value) {
  return value === undefined ? null : value;
}

function sameStrings(left = [], right = []) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameColumnDescriptors(left = [], right = []) {
  return left.length === right.length && left.every((column, index) => (
    column?.name === right[index]?.name && column?.dataType === right[index]?.dataType
  ));
}

function sameValidationResults(left = [], right = []) {
  return left.length === right.length && left.every((item, index) => (
    item?.validationType === right[index]?.validationType
    && item?.failures === right[index]?.failures
    && sameStrings(item?.columns ?? [], right[index]?.columns ?? [])
  ));
}

function normalizeLimit(value, fallback, maximum, field) {
  const number = value === null || value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > maximum) {
    throw new NativeFlowPublicationError(
      `${field} must be an integer from 1 to ${maximum}.`,
      'native_flow_publication_limit_invalid',
      { field, maximum },
    );
  }
  return number;
}

function mismatch(queryId, category, details = null) {
  return new NativeFlowPublicationError(
    `Native Flow shadow verification did not match the browser result for query ${queryId}.`,
    'native_flow_publication_mismatch',
    { queryId, category, ...details },
  );
}
