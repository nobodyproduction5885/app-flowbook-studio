import { normalizeProject, PROJECT_FORMAT_VERSION } from './project-format.js';
import { stableStringify } from './utils.js';

// Experimental, pure, non-authoritative contract. No application load/save path
// uses this module until a separately accepted migration qualifies its storage.
export const LOCAL_ARTIFACT_MANIFEST_VERSION = 1;
export const LOCAL_ARTIFACT_MANIFEST_KIND = 'flowbook-local-artifact-manifest';
export const LOCAL_ARTIFACT_DEFAULT_CHUNK_ROWS = 256;
export const LOCAL_ARTIFACT_MAX_CHUNK_ROWS = 1000;
export const LOCAL_ARTIFACT_MAX_CHUNK_BYTES = 8 * 1024 * 1024;

const SHA256_HEX = /^[a-f0-9]{64}$/;

export class ProjectArtifactContractError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProjectArtifactContractError';
    this.code = code;
  }
}

/**
 * Creates an internal manifest plus detached immutable row chunks.
 *
 * `manifest.project` contains complete definitions, overlay/orphan values,
 * history, source/snapshot metadata and empty row arrays. Row chunks remain
 * separately addressed by SHA-256. Do not publish this manifest as v2 JSON.
 */
export async function partitionProjectArtifacts(project, options = {}) {
  const chunkRows = options.chunkRows ?? LOCAL_ARTIFACT_DEFAULT_CHUNK_ROWS;
  if (!Number.isSafeInteger(chunkRows) || chunkRows < 1 || chunkRows > LOCAL_ARTIFACT_MAX_CHUNK_ROWS) {
    fail('artifact_chunk_rows_invalid', 'The requested artifact chunk size is unsupported.');
  }
  ensureDigestAvailable();
  const detached = normalizeProject(project);
  if (detached.formatVersion !== PROJECT_FORMAT_VERSION) {
    fail('artifact_project_version_invalid', 'The project format is not compatible with this local artifact contract.');
  }
  const artifacts = new Map();
  const parts = [];

  async function detachRows(owner, rowCount, rows) {
    if (!Array.isArray(rows) || !Number.isSafeInteger(rowCount) || rowCount !== rows.length) {
      fail('artifact_row_count_mismatch', 'Source or snapshot row metadata does not match its actual rows.');
    }
    const chunks = [];
    for (let index = 0; index < rows.length; index += chunkRows) {
      const payload = stableStringify(rows.slice(index, index + chunkRows));
      const bytes = new TextEncoder().encode(payload).byteLength;
      if (bytes > LOCAL_ARTIFACT_MAX_CHUNK_BYTES) {
        fail('artifact_chunk_bytes_exceeded', 'A row chunk exceeds the bounded artifact payload size.');
      }
      const digest = await digestText(payload);
      const existing = artifacts.get(digest);
      if (existing && existing.payload !== payload) {
        fail('artifact_digest_collision', 'Two different chunks resolved to the same immutable artifact identity.');
      }
      if (!existing) artifacts.set(digest, { version: 1, digest, bytes, rowCount: Math.min(chunkRows, rows.length - index), payload });
      chunks.push({ digest, rowCount: Math.min(chunkRows, rows.length - index) });
    }
    parts.push({ ...owner, rowCount, chunks });
  }

  for (const source of detached.sources) {
    await detachRows({ owner: 'source', sourceId: source.id }, source.rowCount, source.rows);
    source.rows = [];
  }
  for (const query of detached.queries) {
    for (const snapshot of query.snapshots) {
      await detachRows(
        { owner: 'snapshot', queryId: query.id, snapshotId: snapshot.id },
        snapshot.rowCount,
        snapshot.rows,
      );
      snapshot.rows = [];
    }
  }

  const manifestData = {
    kind: LOCAL_ARTIFACT_MANIFEST_KIND,
    version: LOCAL_ARTIFACT_MANIFEST_VERSION,
    projectId: detached.id,
    formatVersion: detached.formatVersion,
    project: detached,
    parts,
  };
  return {
    manifest: {
      ...manifestData,
      digest: await digestText(stableStringify(manifestData)),
    },
    artifacts,
  };
}

/**
 * Reconstructs the complete authoritative v2 project in memory only after all
 * references, hashes, row counts and owners have passed validation.
 */
export async function rehydrateProjectArtifacts({ manifest, artifacts } = {}) {
  ensureDigestAvailable();
  if (!isRecord(manifest) || manifest.kind !== LOCAL_ARTIFACT_MANIFEST_KIND
    || manifest.version !== LOCAL_ARTIFACT_MANIFEST_VERSION) {
    fail('artifact_manifest_version_invalid', 'The local artifact manifest kind or version is unsupported.');
  }
  if (!isRecord(manifest.project) || typeof manifest.projectId !== 'string'
    || manifest.project.id !== manifest.projectId
    || manifest.project.formatVersion !== PROJECT_FORMAT_VERSION
    || manifest.formatVersion !== PROJECT_FORMAT_VERSION) {
    fail('artifact_project_identity_invalid', 'The manifest project identity or portable format is inconsistent.');
  }
  if (!Array.isArray(manifest.parts) || !(artifacts instanceof Map)) {
    fail('artifact_manifest_shape_invalid', 'The manifest parts or artifact store are invalid.');
  }

  const project = structuredClone(manifest.project);
  const expected = new Map();
  for (const source of project.sources ?? []) {
    if (!Array.isArray(source?.rows) || source.rows.length !== 0) {
      fail('artifact_manifest_embedded_rows', 'A source manifest must not contain embedded row payloads.');
    }
    expected.set(ownerKey('source', source.id), { target: source, count: source.rowCount });
  }
  for (const query of project.queries ?? []) {
    for (const snapshot of query.snapshots ?? []) {
      if (!Array.isArray(snapshot?.rows) || snapshot.rows.length !== 0) {
        fail('artifact_manifest_embedded_rows', 'A snapshot manifest must not contain embedded row payloads.');
      }
      const key = ownerKey('snapshot', query.id, snapshot.id);
      if (expected.has(key)) fail('artifact_owner_duplicate', 'Duplicate snapshot ownership is not allowed.');
      expected.set(key, { target: snapshot, count: snapshot.rowCount });
    }
  }

  const seenOwners = new Set();
  const usedDigests = new Set();
  for (const part of manifest.parts) {
    if (!isRecord(part) || !['source', 'snapshot'].includes(part.owner)
      || !Array.isArray(part.chunks)) {
      fail('artifact_part_invalid', 'A manifest row-part has an invalid shape.');
    }
    const key = part.owner === 'source'
      ? ownerKey('source', part.sourceId)
      : ownerKey('snapshot', part.queryId, part.snapshotId);
    const expectedPart = expected.get(key);
    if (!expectedPart || seenOwners.has(key)) {
      fail('artifact_owner_invalid', 'A manifest row-part is missing ownership or has duplicate ownership.');
    }
    seenOwners.add(key);
    if (!Number.isSafeInteger(part.rowCount) || part.rowCount < 0
      || part.rowCount !== expectedPart.count) {
      fail('artifact_row_count_mismatch', 'The manifest row-part disagrees with its source or snapshot count.');
    }
    const rows = [];
    for (const chunk of part.chunks) {
      if (!isRecord(chunk) || typeof chunk.digest !== 'string'
        || !SHA256_HEX.test(chunk.digest)
        || !Number.isSafeInteger(chunk.rowCount)
        || chunk.rowCount < 1 || chunk.rowCount > LOCAL_ARTIFACT_MAX_CHUNK_ROWS) {
        fail('artifact_chunk_reference_invalid', 'A manifest artifact reference is invalid.');
      }
      const artifact = artifacts.get(chunk.digest);
      if (!isRecord(artifact) || artifact.version !== 1 || artifact.digest !== chunk.digest
        || typeof artifact.payload !== 'string'
        || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 2
        || artifact.bytes > LOCAL_ARTIFACT_MAX_CHUNK_BYTES
        || artifact.rowCount !== chunk.rowCount) {
        fail('artifact_missing_or_invalid', 'An immutable row artifact is missing or does not match the manifest.');
      }
      const actualBytes = new TextEncoder().encode(artifact.payload).byteLength;
      if (actualBytes !== artifact.bytes || await digestText(artifact.payload) !== chunk.digest) {
        fail('artifact_integrity_mismatch', 'An immutable row artifact failed content verification.');
      }
      let parsed;
      try { parsed = JSON.parse(artifact.payload); }
      catch { fail('artifact_payload_invalid', 'An immutable row artifact is not valid JSON.'); }
      if (!Array.isArray(parsed) || parsed.length !== chunk.rowCount
        || !parsed.every(isRecord)) {
        fail('artifact_chunk_row_mismatch', 'An immutable row artifact contains unexpected rows.');
      }
      rows.push(...parsed);
      if (rows.length > part.rowCount) {
        fail('artifact_row_count_mismatch', 'Artifact chunks exceed the declared owner row count.');
      }
      usedDigests.add(chunk.digest);
    }
    if (rows.length !== part.rowCount) {
      fail('artifact_row_count_mismatch', 'Artifact chunks do not satisfy the declared row count.');
    }
    expectedPart.target.rows = rows;
  }
  if (seenOwners.size !== expected.size || artifacts.size !== usedDigests.size) {
    fail('artifact_manifest_incomplete', 'The manifest has missing owners or unreferenced artifacts.');
  }
  // The checksum detects accidental manifest/reference drift. This is not a
  // signature or authentication: durable storage must pin a trusted digest.
  const { digest: manifestDigest, ...manifestData } = manifest;
  if (!SHA256_HEX.test(manifestDigest)
    || await digestText(stableStringify(manifestData)) !== manifestDigest) {
    fail('artifact_manifest_integrity_mismatch', 'The local artifact manifest failed integrity verification.');
  }
  return normalizeProject(project);
}

function ownerKey(...ids) {
  return JSON.stringify(ids);
}

async function digestText(payload) {
  const bytes = new TextEncoder().encode(payload);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function ensureDigestAvailable() {
  if (!globalThis.crypto?.subtle?.digest) {
    fail('artifact_digest_unavailable', 'Cryptographic SHA-256 support is required for local artifact integrity.');
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function fail(code, message) {
  throw new ProjectArtifactContractError(code, message);
}
