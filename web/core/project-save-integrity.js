import { projectContentSignature } from './project-format.js';

export const PROJECT_SAVE_INTEGRITY_VERSION = 2;

export class ProjectSaveIntegrityError extends Error {
  constructor(message, code = 'project_save_integrity_error', details = null) {
    super(message);
    this.name = 'ProjectSaveIntegrityError';
    this.code = code;
    this.details = details;
  }
}

export async function persistProjectWithIntegrity(options = {}) {
  const originalProject = options.originalProject;
  const publishedProject = options.publishedProject;
  const loadProject = options.loadProject;
  const saveProject = options.saveProject;

  validateProjectPair(originalProject, publishedProject);
  if (typeof loadProject !== 'function') {
    throw new ProjectSaveIntegrityError(
      'A project reload function is required to verify publication integrity.',
      'project_save_integrity_load_missing',
    );
  }
  if (typeof saveProject !== 'function') {
    throw new ProjectSaveIntegrityError(
      'A project persistence function is required.',
      'project_save_integrity_save_missing',
    );
  }

  const expectedSignature = projectContentSignature(originalProject);
  const publishedSignature = projectContentSignature(publishedProject);
  const current = await reloadProject(loadProject, originalProject.id);
  if (!current) {
    throw new ProjectSaveIntegrityError(
      'The authoritative project disappeared before publication.',
      'project_save_integrity_current_missing',
      { projectId: originalProject.id },
    );
  }
  const currentSignature = projectContentSignature(current);
  if (currentSignature !== expectedSignature) {
    throw new ProjectSaveIntegrityError(
      'The project changed while refresh was running. The refresh result was not saved.',
      'project_save_integrity_stale_project',
      { projectId: originalProject.id },
    );
  }

  let saveResult;
  try {
    saveResult = await saveProject(publishedProject);
  } catch {
    throw new ProjectSaveIntegrityError(
      'The refresh result could not be saved. Machine-local refresh metadata was not advanced.',
      'project_save_integrity_save_failed',
    );
  }
  if (saveResult?.pendingRecovery === true) {
    throw new ProjectSaveIntegrityError(
      'Accept or discard the staged startup recovery before publishing this refresh.',
      'project_save_integrity_recovery_pending',
      { projectId: originalProject.id },
    );
  }

  if (saveResult?.storage === 'session-memory') {
    throw new ProjectSaveIntegrityError(
      'The refresh result is available only in this session. Publication could not be verified. Export a portable project before closing.',
      'project_save_integrity_session_only',
    );
  }
  if (saveResult?.persisted !== true) {
    throw new ProjectSaveIntegrityError(
      'The project save did not confirm persistent local storage. Machine-local refresh metadata was not advanced.',
      'project_save_integrity_unverified',
    );
  }

  const stored = await reloadProject(loadProject, publishedProject.id, { requirePersisted: true });
  if (!stored) {
    throw new ProjectSaveIntegrityError(
      'The project save could not be verified from local application storage.',
      'project_save_integrity_unverified',
      { projectId: publishedProject.id },
    );
  }
  const storedSignature = projectContentSignature(stored);
  if (storedSignature !== publishedSignature) {
    throw new ProjectSaveIntegrityError(
      'The project save did not match the refresh result, so machine-local refresh metadata was not advanced.',
      'project_save_integrity_unverified',
      { projectId: publishedProject.id },
    );
  }

  return {
    version: PROJECT_SAVE_INTEGRITY_VERSION,
    projectId: publishedProject.id,
    expectedSignature,
    publishedSignature,
    saveResult: saveResult ?? null,
    verified: true,
  };
}

async function reloadProject(loadProject, projectId, options) {
  try {
    return await loadProject(projectId, options);
  } catch {
    throw new ProjectSaveIntegrityError(
      'The authoritative project could not be reloaded to verify refresh publication.',
      'project_save_integrity_load_failed',
    );
  }
}

function validateProjectPair(originalProject, publishedProject) {
  if (!originalProject?.id || !publishedProject?.id) {
    throw new ProjectSaveIntegrityError(
      'Original and published projects require stable project IDs.',
      'project_save_integrity_project_missing',
    );
  }
  if (originalProject.id !== publishedProject.id) {
    throw new ProjectSaveIntegrityError(
      'The published refresh result belongs to a different project.',
      'project_save_integrity_project_mismatch',
      { originalProjectId: originalProject.id, publishedProjectId: publishedProject.id },
    );
  }
}
