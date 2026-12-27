import './damaged-records-ui.js';
import {
  acceptRecoveredProject,
  isRecoveredProjectPending,
  loadRecentProject,
} from './core/storage.js';
import { escapeHtml } from './core/utils.js';

let scheduled = false;

new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
document.addEventListener('click', handleClick);
schedule();

function schedule() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(async () => {
    scheduled = false;
    await enhanceRecoveryBanner();
  });
}

async function enhanceRecoveryBanner() {
  const banner = document.querySelector('#reliability-storage-notice');
  if (!banner || banner.querySelector('[data-recovery-action="accept"]')) return;
  const project = await loadRecentProject();
  if (!project || !isRecoveredProjectPending(project.id)) return;
  const actions = banner.querySelector('.button-group') ?? banner;
  actions.insertAdjacentHTML(
    'afterbegin',
    '<button class="button small primary" data-recovery-action="accept" type="button">Use recovered project</button>',
  );
  banner.dataset.recoveryPending = 'true';
}

async function handleClick(event) {
  const button = event.target.closest('[data-recovery-action="accept"]');
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  button.disabled = true;
  try {
    const project = await loadRecentProject();
    if (!project || !isRecoveredProjectPending(project.id)) throw new Error('No recovered project is awaiting acceptance.');
    await acceptRecoveredProject(project);
    document.querySelector('#reliability-storage-notice')?.remove();
    showToast('Recovered project accepted', 'The reviewed recovery point is now the authoritative local project.', 'success');
  } catch (error) {
    button.disabled = false;
    showToast('Unable to accept recovered project', error instanceof Error ? error.message : String(error), 'error');
  }
}

function showToast(title, message, severity) {
  const root = document.querySelector('#toast-root') ?? document.body;
  const toast = document.createElement('div');
  toast.className = `reliability-toast ${severity}`;
  toast.innerHTML = `<strong>${escapeHtml(title)}</strong><span>${escapeHtml(message)}</span>`;
  root.append(toast);
  setTimeout(() => toast.remove(), 6500);
}
