// Disposable browser experiment only. No application import, database upgrade or live migration.
import { partitionProjectArtifacts, rehydrateProjectArtifacts } from '../web/core/local-project-artifacts.js';
import { serializeProject } from '../web/core/workbook.js';

function request(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

export async function openExperiment(run) {
  if (!/^[a-f0-9]{32}$/.test(run) || location.origin !== 'https://flowbook-test.invalid') {
    throw new Error('Disposable experiment origin and run required');
  }
  const operation = indexedDB.open('flowbook-experiment-' + run, 1);
  operation.onupgradeneeded = () => {
    for (const name of ['state', 'rows']) operation.result.createObjectStore(name);
  };
  return request(operation);
}

async function transaction(db, mode, work) {
  const tx = db.transaction(['state', 'rows'], mode, { durability: 'strict' });
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });
  try {
    // Only await IndexedDB requests here. Hashing happens outside the transaction.
    const result = await work(tx.objectStore('state'), tx.objectStore('rows'));
    await done;
    return result;
  } catch (error) {
    try { tx.abort(); } catch { /* already finished */ }
    await done.catch(() => {});
    throw error;
  }
}

function digests(manifest) {
  return new Set(manifest.parts.flatMap(part => part.chunks.map(chunk => chunk.digest)));
}

async function readGeneration(state, rows, pointer) {
  const manifest = await request(state.get(pointer.id));
  if (!manifest || pointer.digest !== manifest.digest) throw new Error('Manifest pin mismatch');
  const entries = await Promise.all([...digests(manifest)].map(async key => [key, await request(rows.get(key))]));
  return { manifest, artifacts: new Map(entries) };
}

export async function read(db, previous = false) {
  const snapshot = await transaction(db, 'readonly', async (state, rows) => {
    const head = await request(state.get('head'));
    const pointer = previous ? head?.previous : head?.current;
    if (!pointer) throw new Error('No such generation');
    return { revision: head.revision, payload: await readGeneration(state, rows, pointer) };
  });
  return { revision: snapshot.revision, project: await rehydrateProjectArtifacts(snapshot.payload) };
}

export async function publish(db, project, expectedRevision, interrupt = false) {
  const { manifest, artifacts } = await partitionProjectArtifacts(project);
  const pointer = { id: crypto.randomUUID(), digest: manifest.digest };
  // Interrupted staging is unreachable from the head. Never overwrite shared rows.
  await transaction(db, 'readwrite', async (state, rows) => {
    await request(state.add(manifest, pointer.id));
    for (const [key, artifact] of artifacts) {
      if (await request(rows.getKey(key)) === undefined) await request(rows.add(artifact, key));
    }
  });
  const staged = await transaction(db, 'readonly', (state, rows) => readGeneration(state, rows, pointer));
  const restored = await rehydrateProjectArtifacts(staged);
  if (serializeProject(restored) !== serializeProject(project)) throw new Error('Portable mismatch');

  return transaction(db, 'readwrite', async (state, rows) => {
    const head = await request(state.get('head'));
    if ((head?.revision ?? 0) !== expectedRevision) throw new Error('Stale revision');
    if (head && head.projectId !== project.id) throw new Error('Wrong project');
    const stored = await readGeneration(state, rows, pointer);
    if (JSON.stringify(stored.manifest) !== JSON.stringify(staged.manifest) ||
        [...staged.artifacts].some(([key, value]) => JSON.stringify(value) !== JSON.stringify(stored.artifacts.get(key)))) {
      throw new Error('Staged data changed');
    }
    const revision = expectedRevision + 1;
    await request(state.put({ projectId: project.id, revision, current: pointer, previous: head?.current }, 'head'));
    if (interrupt) throw new Error('Injected interruption');
    return revision;
  });
}
