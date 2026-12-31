// Empty-state onboarding view ("Set up your yard").

import { isTauriRuntime } from '../api';
import { isTeamWeb } from '../team-web-api';
import { openBulkPasteTrucksModal, openTruckModal } from '../components/modals';
import { icon } from '../icons';
import { loadFictionalPreview, setView } from '../state/store';

export function renderOnboarding(container: HTMLElement): void {
  const showPreviewLink = !isTauriRuntime() && !isTeamWeb();

  container.innerHTML = `
    <section class="panel" style="max-width:780px;margin:24px auto;">
      <div class="empty-state" style="padding:20px 28px;">
        <div class="empty-icon" style="width:52px;height:52px;color:var(--accent);">
          ${icon('logo', 28)}
        </div>
        <h1 class="empty-title" style="font-size:22px;letter-spacing:-0.02em;">Set up your yard</h1>
        <p class="empty-desc" style="max-width:460px;">
          ${isTeamWeb() ? 'This shared workspace starts empty. Add your trucks or paste a schedule to get started.' : 'YardShift starts completely empty and stores your fleet locally. Add your trucks, paste a schedule, or import an existing v0.5 backup.'}
        </p>

        <div class="cards-grid" style="width:100%;margin-top:16px;text-align:left;">
          <button type="button" class="card" id="ob-add-truck" style="cursor:pointer;text-align:left;">
            <div style="display:flex;align-items:center;gap:12px;">
              <span class="empty-icon" style="width:36px;height:36px;color:var(--accent);">${icon('plus', 18)}</span>
              <div>
                <h2 class="card-title">Add first truck</h2>
                <p class="card-desc">Create a unit with make, cab type, and status.</p>
              </div>
            </div>
          </button>

          <button type="button" class="card" id="ob-paste-fleet" style="cursor:pointer;text-align:left;">
            <div style="display:flex;align-items:center;gap:12px;">
              <span class="empty-icon" style="width:36px;height:36px;color:var(--mint);">${icon('paste', 18)}</span>
              <div>
                <h2 class="card-title">Paste fleet</h2>
                <p class="card-desc">Import a list of unit IDs from a spreadsheet.</p>
              </div>
            </div>
          </button>

          <button type="button" class="card" id="ob-rules" style="cursor:pointer;text-align:left;">
            <div style="display:flex;align-items:center;gap:12px;">
              <span class="empty-icon" style="width:36px;height:36px;color:var(--violet);">${icon('rules', 18)}</span>
              <div>
                <h2 class="card-title">Configure rules</h2>
                <p class="card-desc">Set tour labels, sleeper reserve, and reuse windows.</p>
              </div>
            </div>
          </button>

          <button type="button" class="card" id="ob-import-v05" style="cursor:pointer;text-align:left;">
            <div style="display:flex;align-items:center;gap:12px;">
              <span class="empty-icon" style="width:36px;height:36px;color:var(--amber-warn);">${icon('upload', 18)}</span>
              <div>
                <h2 class="card-title">Import v0.5 fleet.json</h2>
                <p class="card-desc">Bring over trucks and schedules from legacy YardShift.</p>
              </div>
            </div>
          </button>
        </div>

        ${
          showPreviewLink
            ? `<div style="margin-top:20px;">
                <button type="button" class="btn btn-secondary btn-sm" id="ob-load-preview">
                  Load fictional preview
                </button>
              </div>`
            : ''
        }
      </div>
    </section>
  `;

  container.querySelector('#ob-add-truck')?.addEventListener('click', () => {
    openTruckModal();
  });
  container.querySelector('#ob-paste-fleet')?.addEventListener('click', () => {
    openBulkPasteTrucksModal();
  });
  container.querySelector('#ob-rules')?.addEventListener('click', () => {
    setView('rules');
  });
  container.querySelector('#ob-import-v05')?.addEventListener('click', () => {
    setView('rules');
    setTimeout(() => {
      document.querySelector<HTMLButtonElement>('[data-rules-tab=system]')?.click();
      document.getElementById('legacy-import-card')?.scrollIntoView({ behavior: 'smooth' });
    }, 60);
  });
  container.querySelector('#ob-load-preview')?.addEventListener('click', () => {
    loadFictionalPreview();
  });
}
