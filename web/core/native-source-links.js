export const NATIVE_SOURCE_LINK_STORE_VERSION = 1;
export const NATIVE_SOURCE_LINK_STORAGE_KEY = 'flowbook:native-source-links:v1';
export const MAX_NATIVE_SOURCE_LINKS = 256;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_FINGERPRINT = /^[A-Fa-f0-9]{16,128}$/;
const memoryStores = new Map();

export class NativeSourceLinkError extends Error {
  constructor(message, code = 'native_source_link_error') {
    super(message);
    this.name = 'NativeSourceLinkError';
    this.code = code;
  }
}

export function createNativeSourceLinkStore(options = {}) {
  const key = String(options.key ?? NATIVE_SOURCE_LINK_STORAGE_KEY);
  const storage = options.storage === undefined ? resolveStorage(options.scope ?? globalThis) : options.storage;

  function list(projectId = null) {
    const state = readState(storage, key);
    return state.links
      .filter((link) => projectId === null || link.projectId === normalizeId(projectId, 'projectId'))
      .map(cloneLink)
      .sort(compareLinks);
  }

  function get(projectId, sourceId) {
    const project = normalizeId(projectId, 'projectId');
    const source = normalizeId(sourceId, 'sourceId');
    const link = readState(storage, key).links.find((item) => item.projectId === project && item.sourceId === source);
    return link ? cloneLink(link) : null;
  }

  function set(input) {
    const next = normalizeLink(input);
    const state = readState(storage, key);
    const links = state.links.filter((item) => !(item.projectId === next.projectId && item.sourceId === next.sourceId));
    links.push(next);
    if (links.length > MAX_NATIVE_SOURCE_LINKS) {
      throw new NativeSourceLinkError(
        `At most ${MAX_NATIVE_SOURCE_LINKS} machine-local source links may be stored.`,
        'native_source_link_limit',
      );
    }
    writeState(storage, key, { version: NATIVE_SOURCE_LINK_STORE_VERSION, links: links.sort(compareLinks) });
    return cloneLink(next);
  }

  function remove(projectId, sourceId) {
    const project = normalizeId(projectId, 'projectId');
    const source = normalizeId(sourceId, 'sourceId');
    const state = readState(storage, key);
    const next = state.links.filter((item) => !(item.projectId === project && item.sourceId === source));
    if (next.length === state.links.length) return false;
    writeState(storage, key, { version: NATIVE_SOURCE_LINK_STORE_VERSION, links: next });
    return true;
  }

  function pruneProject(projectId, sourceIds = []) {
    const project = normalizeId(projectId, 'projectId');
    const allowed = new Set(sourceIds.map((sourceId) => normalizeId(sourceId, 'sourceId')));
    const state = readState(storage, key);
    const removed = state.links.filter((item) => item.projectId === project && !allowed.has(item.sourceId)).length;
    if (!removed) return 0;
    const links = state.links.filter((item) => item.projectId !== project || allowed.has(item.sourceId));
    writeState(storage, key, { version: NATIVE_SOURCE_LINK_STORE_VERSION, links });
    return removed;
  }

  function clearProject(projectId) {
    const project = normalizeId(projectId, 'projectId');
    const state = readState(storage, key);
    const links = state.links.filter((item) => item.projectId !== project);
    const removed = state.links.length - links.length;
    if (removed) writeState(storage, key, { version: NATIVE_SOURCE_LINK_STORE_VERSION, links });
    return removed;
  }

  function inspect() {
    return readState(storage, key);
  }

  return Object.freeze({ list, get, set, remove, pruneProject, clearProject, inspect });
}

export function reconcileNativeSourceLink(link, catalogStatus) {
  if (!link) return { state: 'unbound', link: null, binding: null };
  const normalized = normalizeLink(link);
  const binding = catalogStatus?.bindings?.find((item) => item.bindingId === normalized.bindingId) ?? null;
  if (!binding) return { state: 'missing-binding', link: normalized, binding: null };
  return {
    state: binding.sourceAvailable ? 'ready' : 'offline',
    link: normalized,
    binding: cloneBinding(binding),
  };
}

function normalizeLink(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new NativeSourceLinkError('A machine-local source link must be an object.', 'invalid_native_source_link');
  }
  const lastRefresh = input.lastRefresh === null || input.lastRefresh === undefined
    ? null
    : normalizeLastRefresh(input.lastRefresh);
  return {
    projectId: normalizeId(input.projectId, 'projectId'),
    sourceId: normalizeId(input.sourceId, 'sourceId'),
    bindingId: normalizeId(input.bindingId, 'bindingId'),
    fileName: normalizeFileName(input.fileName),
    linkedAt: normalizeIsoDate(input.linkedAt ?? new Date().toISOString(), 'linkedAt'),
    lastRefresh,
  };
}

function normalizeLastRefresh(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new NativeSourceLinkError('lastRefresh must be an object or null.', 'invalid_native_source_link_refresh');
  }
  return {
    snapshotHandle: normalizeId(input.snapshotHandle, 'snapshotHandle'),
    sourceFingerprint: normalizeFingerprint(input.sourceFingerprint, 'sourceFingerprint'),
    artifactFingerprint: normalizeFingerprint(input.artifactFingerprint, 'artifactFingerprint'),
    generation: normalizeInteger(input.generation, 1, Number.MAX_SAFE_INTEGER, 'generation'),
    rowCount: normalizeInteger(input.rowCount, 0, 250_000, 'rowCount'),
    columnCount: normalizeInteger(input.columnCount, 1, 256, 'columnCount'),
    publishedAt: normalizeIsoDate(input.publishedAt ?? new Date().toISOString(), 'publishedAt'),
  };
}

function readState(storage, key) {
  const raw = safeGet(storage, key);
  if (raw === null) return { version: NATIVE_SOURCE_LINK_STORE_VERSION, links: [] };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new NativeSourceLinkError(
      'The machine-local native source-link store is not valid JSON.',
      'native_source_link_store_invalid',
    );
  }
  if (!parsed || parsed.version !== NATIVE_SOURCE_LINK_STORE_VERSION || !Array.isArray(parsed.links)) {
    throw new NativeSourceLinkError(
      'The machine-local native source-link store uses an unsupported format.',
      'native_source_link_store_invalid',
    );
  }
  if (parsed.links.length > MAX_NATIVE_SOURCE_LINKS) {
    throw new NativeSourceLinkError('The machine-local source-link store exceeds its limit.', 'native_source_link_limit');
  }
  const seen = new Set();
  const links = parsed.links.map(normalizeLink);
  for (const link of links) {
    const identity = `${link.projectId}\u0000${link.sourceId}`;
    if (seen.has(identity)) {
      throw new NativeSourceLinkError('The machine-local source-link store contains duplicate links.', 'duplicate_native_source_link');
    }
    seen.add(identity);
  }
  return { version: NATIVE_SOURCE_LINK_STORE_VERSION, links: links.sort(compareLinks) };
}

function writeState(storage, key, state) {
  const normalized = {
    version: NATIVE_SOURCE_LINK_STORE_VERSION,
    links: state.links.map(normalizeLink).sort(compareLinks),
  };
  safeSet(storage, key, JSON.stringify(normalized));
}

function resolveStorage(scope) {
  try {
    const storage = scope?.localStorage;
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') return storage;
  } catch {
    // Fall through to a process-local memory store.
  }
  return null;
}

function safeGet(storage, key) {
  if (storage) {
    try { return storage.getItem(key); } catch { /* fall through */ }
  }
  return memoryStores.get(key) ?? null;
}

function safeSet(storage, key, value) {
  if (storage) {
    try {
      storage.setItem(key, value);
      return;
    } catch {
      // Keep the same value available in memory for the current session.
    }
  }
  memoryStores.set(key, value);
}

function normalizeId(value, field) {
  const text = String(value ?? '');
  if (!SAFE_ID.test(text)) {
    throw new NativeSourceLinkError(`${field} must be a safe stable identifier.`, 'invalid_native_source_link_id');
  }
  return text;
}

function normalizeFingerprint(value, field) {
  const text = String(value ?? '').toLowerCase();
  if (!SAFE_FINGERPRINT.test(text)) {
    throw new NativeSourceLinkError(`${field} must contain 16 to 128 hexadecimal characters.`, 'invalid_native_source_link_fingerprint');
  }
  return text;
}

function normalizeFileName(value) {
  const text = String(value ?? '');
  if (!text || text.length > 255 || /[\\/\u0000-\u001f\u007f]/u.test(text) || !text.toLowerCase().endsWith('.csv')) {
    throw new NativeSourceLinkError('fileName must be a safe CSV base name.', 'invalid_native_source_link_file_name');
  }
  return text;
}

function normalizeIsoDate(value, field) {
  const text = String(value ?? '');
  const time = Date.parse(text);
  if (!text || Number.isNaN(time)) {
    throw new NativeSourceLinkError(`${field} must be an ISO-compatible date.`, 'invalid_native_source_link_date');
  }
  return new Date(time).toISOString();
}

function normalizeInteger(value, minimum, maximum, field) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new NativeSourceLinkError(`${field} must be an integer from ${minimum} to ${maximum}.`, 'invalid_native_source_link_number');
  }
  return number;
}

function compareLinks(left, right) {
  return left.projectId.localeCompare(right.projectId) || left.sourceId.localeCompare(right.sourceId);
}

function cloneLink(link) {
  return {
    ...link,
    lastRefresh: link.lastRefresh ? { ...link.lastRefresh } : null,
  };
}

function cloneBinding(binding) {
  return {
    bindingId: binding.bindingId,
    fileName: binding.fileName,
    sourceAvailable: Boolean(binding.sourceAvailable),
    snapshotCount: Number(binding.snapshotCount ?? 0),
    latestSnapshotHandle: binding.latestSnapshotHandle ?? null,
  };
}
