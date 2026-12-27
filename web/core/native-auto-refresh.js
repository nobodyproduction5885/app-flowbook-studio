import { clone } from './utils.js';
import { createNativeFlowPublicationVerifier } from './native-flow-publication.js';
import { reconcileNativeSourceLink } from './native-source-links.js';
import {
  evaluateNativeRefreshEligibility,
  formatNativeRefreshError,
  persistPublishedNativeRefresh,
  runTransactionalNativeRefresh,
} from './native-refresh-bridge.js';

export const NATIVE_AUTO_REFRESH_VERSION = 1;

export function createNativeAutoRefreshController(options = {}) {
  const adapter = options.adapter;
  const links = options.links;
  const publishCandidate = options.publishCandidate;
  const saveProject = options.saveProject;
  const loadProject = options.loadProject;
  const runNativeRefresh = options.runNativeRefresh ?? runTransactionalNativeRefresh;
  const persistRefresh = options.persistRefresh ?? persistPublishedNativeRefresh;
  const verifyNativeFlowPublication = options.verifyNativeFlowPublication
    ?? createNativeFlowPublicationVerifier({
      invoke: options.invoke,
      scope: options.scope,
    });

  validateDependencies({
    adapter,
    links,
    publishCandidate,
    saveProject,
    loadProject,
    runNativeRefresh,
    persistRefresh,
    verifyNativeFlowPublication,
  });

  async function route(input = {}) {
    const project = clone(input.project);
    if (!project || !Array.isArray(project.sources) || !Array.isArray(project.queries)) {
      return browserFallback(
        'The current project is unavailable; browser refresh will be used.',
        'native_auto_refresh_project_unavailable',
      );
    }

    const query = resolveQuery(project, input);
    if (!query) return browserRoute();
    const source = project.sources.find((item) => item.id === query.sourceId) ?? null;
    if (!source) return browserRoute();

    let link;
    try {
      link = links.get(project.id, source.id);
    } catch (error) {
      return browserFallback(
        'Machine-local native link state is unavailable; browser refresh will be used.',
        error?.code ?? 'native_auto_refresh_link_state_unavailable',
      );
    }
    if (!link) return browserRoute();

    const eligibility = evaluateNativeRefreshEligibility(source);
    if (!eligibility.eligible) {
      return browserFallback(
        `${eligibility.reason} Browser refresh will be used.`,
        eligibility.code ?? 'native_auto_refresh_source_ineligible',
      );
    }

    let status;
    try {
      status = await adapter.status();
    } catch (error) {
      return browserFallback(
        'The native catalog is unavailable; browser refresh will be used.',
        error?.code ?? 'native_auto_refresh_catalog_unavailable',
      );
    }
    if (status?.unavailable === true) {
      return browserFallback(
        'The native catalog is unavailable in this runtime; browser refresh will be used.',
        'native_auto_refresh_catalog_unavailable',
      );
    }

    let reconciliation;
    try {
      reconciliation = reconcileNativeSourceLink(link, status);
    } catch (error) {
      return browserFallback(
        'The machine-local native binding could not be verified; browser refresh will be used.',
        error?.code ?? 'native_auto_refresh_binding_unverified',
      );
    }

    if (reconciliation.state !== 'ready') {
      return browserFallback(
        fallbackReason(reconciliation.state),
        `native_auto_refresh_${String(reconciliation.state ?? 'unavailable').replaceAll('-', '_')}`,
      );
    }

    try {
      const result = await runNativeRefresh({
        project,
        sourceId: source.id,
        bindingId: link.bindingId,
        adapter,
        publishCandidate,
      });
      if (!result?.ok) {
        const diagnostic = result?.diagnostics?.find((item) => item.severity === 'error')?.message;
        return nativeBlocked(
          diagnostic || result?.error || 'The native refresh candidate failed publication.',
          'native_auto_refresh_publication_blocked',
          source.id,
        );
      }

      const nativeFlowVerification = await verifyNativeFlowPublication({
        originalProject: project,
        sourceId: source.id,
        result,
      });

      const persistence = await persistRefresh({
        originalProject: project,
        project: result.project,
        loadProject,
        saveProject,
        updateLink: () => links.set({
          ...link,
          fileName: result.snapshot.fileName,
          linkedAt: link.linkedAt,
          lastRefresh: result.linkRefresh,
        }),
      });

      return {
        route: 'native',
        handled: true,
        ok: true,
        sourceId: source.id,
        project: result.project,
        rowsRead: result.rowsRead,
        columnsRead: result.columnsRead,
        dependentQueryCount: Array.isArray(result.publication?.results)
          ? result.publication.results.length
          : project.queries.filter((item) => item.sourceId === source.id).length,
        snapshotHandle: result.snapshot.snapshotHandle,
        generation: result.snapshot.generation,
        nativeFlowVerification,
        linkSummarySaved: persistence.linkSummarySaved,
        warning: persistence.warning,
      };
    } catch (error) {
      return nativeBlocked(
        formatNativeRefreshError(error),
        error?.code ?? 'native_auto_refresh_failed',
        source.id,
      );
    }
  }

  return Object.freeze({ route });
}

function resolveQuery(project, input) {
  const sourceId = String(input.sourceId ?? '');
  if (sourceId) {
    return project.queries.find((item) => item.sourceId === sourceId) ?? null;
  }
  const queryId = String(input.queryId ?? '');
  if (!queryId) return null;
  return project.queries.find((item) => item.id === queryId) ?? null;
}

function browserRoute() {
  return {
    route: 'browser',
    handled: false,
    ok: null,
    fallbackReason: null,
    code: null,
  };
}

function browserFallback(reason, code) {
  return {
    route: 'browser',
    handled: false,
    ok: null,
    fallbackReason: String(reason ?? ''),
    code: String(code ?? 'native_auto_refresh_browser_fallback'),
  };
}

function nativeBlocked(error, code, sourceId) {
  return {
    route: 'blocked',
    handled: true,
    ok: false,
    sourceId,
    error: String(error || 'Native refresh was blocked.'),
    code: String(code ?? 'native_auto_refresh_blocked'),
  };
}

function fallbackReason(state) {
  if (state === 'offline') {
    return 'The bound CSV source is offline; browser refresh will use the currently stored source instead.';
  }
  if (state === 'missing-binding') {
    return 'The machine-local native binding is missing; browser refresh will use the currently stored source instead.';
  }
  return 'The machine-local native binding is not ready; browser refresh will be used.';
}

function validateDependencies({
  adapter,
  links,
  publishCandidate,
  saveProject,
  loadProject,
  runNativeRefresh,
  persistRefresh,
  verifyNativeFlowPublication,
}) {
  if (
    !adapter
    || typeof adapter.status !== 'function'
    || typeof adapter.refresh !== 'function'
    || typeof adapter.page !== 'function'
  ) {
    throw new TypeError('A durable native catalog adapter is required.');
  }
  if (!links || typeof links.get !== 'function' || typeof links.set !== 'function') {
    throw new TypeError('A machine-local native source-link store is required.');
  }
  if (
    typeof publishCandidate !== 'function'
    || typeof saveProject !== 'function'
    || typeof loadProject !== 'function'
    || typeof runNativeRefresh !== 'function'
    || typeof persistRefresh !== 'function'
    || typeof verifyNativeFlowPublication !== 'function'
  ) {
    throw new TypeError('Native auto-refresh publication, verification, and persistence functions are required.');
  }
}
