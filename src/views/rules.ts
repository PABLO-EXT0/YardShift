// Configurable Dispatch Rules, Preferences, Backups, Legacy Import & Updater view.

import { icon } from '../icons';
import {
  doCheckUpdates,
  doImportLegacyV05,
  doInstallUpdate,
  doLoadBackups,
  doRestoreBackup,
  doUpdateSettings,
  escapeHtml,
  showToast,
  state,
  toggleReduceMotion,
} from '../state/store';
import type { DispatchSettings, DriverRule } from '../types';

export function renderRulesView(container: HTMLElement): void {
  const snap = state.snapshot;
  if (!snap) {
    container.innerHTML = `<div class="panel"><div class="empty-state"><p class="empty-desc">Loading rules...</p></div></div>`;
    return;
  }

  const s = snap.data.settings;
  const upd = state.updateInfo;

  container.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;">
      <div>
        <h1 style="margin:0;font-size:24px;font-weight:700;letter-spacing:-0.02em;">Rules &amp; settings</h1>
        <p style="margin:4px 0 0;font-size:13px;color:var(--text-muted);">
          Every tour label, reserve count, reuse window, and driver restriction is configurable.
        </p>
      </div>
    </div>

    <form id="rules-form" style="display:flex;flex-direction:column;gap:16px;">
      <div class="cards-grid">
        <section class="card">
          <div>
            <h2 class="card-title">Tour labels &amp; matching</h2>
            <p class="card-desc">Define how YardShift detects priority or sleeper tours.</p>
          </div>

          <div class="form-grid">
            <label class="field">
              <span class="field-label">Primary tour label</span>
              <input class="input" name="primary_tour_label" type="text" value="${escapeHtml(s.primary_tour_label)}" />
            </label>
            <label class="field">
              <span class="field-label">Priority tour label</span>
              <input class="input" name="priority_tour_label" type="text" value="${escapeHtml(s.priority_tour_label)}" />
            </label>
          </div>

          <label class="field">
            <span class="field-label">Priority tour match regex</span>
            <input class="input mono" name="priority_tour_match_regex" type="text" value="${escapeHtml(s.priority_tour_match_regex)}" />
            <span class="field-hint">Routes matching this pattern are auto-marked as priority.</span>
          </label>

          <label class="field">
            <span class="field-label">Preferred priority tag or prefix</span>
            <input class="input mono" name="preferred_priority_tag_or_prefix" type="text" placeholder="e.g. PRI-" value="${escapeHtml(s.preferred_priority_tag_or_prefix)}" />
          </label>

          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
            <input type="checkbox" name="priority_requires_sleeper"${s.priority_requires_sleeper ? ' checked' : ''} />
            <span>Priority tours require a sleeper cab</span>
          </label>
        </section>

        <section class="card">
          <div>
            <h2 class="card-title">Reserves &amp; retention</h2>
            <p class="card-desc">Protect sleeper reserves and control issue labels.</p>
          </div>

          <div class="form-grid">
            <label class="field">
              <span class="field-label">Sleeper reserve count</span>
              <input class="input tabular" name="sleeper_reserve_count" type="number" min="0" max="50" value="${s.sleeper_reserve_count}" />
            </label>
            <label class="field">
              <span class="field-label">Retention days</span>
              <input class="input tabular" name="retention_days" type="number" min="1" max="365" value="${s.retention_days}" />
            </label>
          </div>

          <label class="field">
            <span class="field-label">Issue flag label</span>
            <input class="input" name="issue_flag_label" type="text" value="${escapeHtml(s.issue_flag_label)}" />
          </label>

          <div class="field">
            <div style="display:flex;align-items:center;justify-content:space-between;">
              <span class="field-label">Reuse hour pairs (allowed back-to-back)</span>
              <button type="button" class="btn btn-ghost btn-sm" id="btn-add-pair">${icon('plus', 13)} Add pair</button>
            </div>
            <div id="reuse-pairs-list" style="display:flex;flex-direction:column;gap:8px;">
              ${s.reuse_hour_pairs
                .map(
                  ([a, b], idx) => `
                <div class="reuse-pair-row" style="display:flex;align-items:center;gap:8px;">
                  <input class="input tabular" type="number" min="0" max="23" data-pair-a value="${a}" aria-label="Start hour" style="width:84px;" />
                  <span style="color:var(--text-muted);font-size:12px;">and</span>
                  <input class="input tabular" type="number" min="0" max="23" data-pair-b value="${b}" aria-label="End hour" style="width:84px;" />
                  <button type="button" class="btn btn-ghost btn-icon btn-sm" data-remove-pair="${idx}" aria-label="Remove hour pair">${icon('trash', 14)}</button>
                </div>`
                )
                .join('')}
            </div>
          </div>
        </section>
      </div>

      <section class="card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
          <div>
            <h2 class="card-title">Per-driver custom rules</h2>
            <p class="card-desc">Restrict allowed makes, preferred units, or excluded prefixes per driver.</p>
          </div>
          <button type="button" class="btn btn-sm" id="btn-add-driver-rule">${icon('plus', 14)} Add driver rule</button>
        </div>

        <div class="table-wrap">
          <table class="data-table" id="driver-rules-table">
            <thead>
              <tr>
                <th>Driver name</th>
                <th>Allowed makes</th>
                <th>Preferred unit</th>
                <th>Exclude prefixes</th>
                <th>Rank</th>
                <th>No sleeper (primary)</th>
                <th style="width:44px;"></th>
              </tr>
            </thead>
            <tbody id="driver-rules-body">
              ${
                s.driver_rules.length === 0
                  ? `<tr class="empty-rule-row"><td colspan="7" style="color:var(--text-muted);text-align:center;padding:20px;">No custom driver rules configured.</td></tr>`
                  : s.driver_rules.map((r) => driverRuleRowHtml(r)).join('')
              }
            </tbody>
          </table>
        </div>

        <div style="display:flex;justify-content:flex-end;">
          <button type="submit" class="btn btn-primary">${icon('check', 15)} Save dispatch rules</button>
        </div>
      </section>
    </form>

    <div class="cards-grid" style="margin-top:16px;">
      <section class="card">
        <div>
          <h2 class="card-title">Motion &amp; accessibility</h2>
          <p class="card-desc">Reduce canyon parallax, sparks, and 3D card tilt effects.</p>
        </div>
        <label style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px;border-radius:var(--r-card);background:var(--bg);border:1px solid var(--border);cursor:pointer;">
          <span style="font-size:13px;font-weight:500;">Reduce motion</span>
          <input type="checkbox" id="toggle-reduce-motion"${state.reduceMotion ? ' checked' : ''} />
        </label>
      </section>

      <section class="card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <div>
            <h2 class="card-title">Updates</h2>
            <p class="card-desc">Current version <span class="mono">${escapeHtml(upd?.current_version ?? state.appVersion)}</span></p>
          </div>
          <span class="badge ${upd?.available ? 'badge-amber' : 'badge-neutral'}">
            ${upd?.available ? `v${escapeHtml(upd.latest_version ?? '')} ready` : 'Up to date'}
          </span>
        </div>
        ${upd?.notes ? `<p style="margin:0;font-size:12px;color:var(--text-secondary);">${escapeHtml(upd.notes)}</p>` : ''}
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm" id="btn-check-updates"${state.updateBusy ? ' disabled' : ''}>
            ${icon('refresh', 14)} ${state.updateBusy ? 'Checking...' : 'Check for updates'}
          </button>
          ${
            upd?.available
              ? `<button type="button" class="btn btn-primary btn-sm" id="btn-install-update"${state.updateBusy ? ' disabled' : ''}>${icon('download', 14)} Install update</button>`
              : ''
          }
        </div>
      </section>

      <section class="card">
        <div style="display:flex;align-items:center;justify-content:space-between;">
          <div>
            <h2 class="card-title">Backups</h2>
            <p class="card-desc">Local snapshots created before sync merges and restores.</p>
          </div>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" id="btn-refresh-backups" aria-label="Refresh backups">${icon('refresh', 14)}</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;max-height:200px;overflow-y:auto;">
          ${
            state.backupsLoading
              ? `<p class="field-hint" style="margin:0;">Loading backups...</p>`
              : state.backups.length === 0
                ? `<p class="field-hint" style="margin:0;">No backups recorded yet.</p>`
                : state.backups
                    .map(
                      (name) => `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:var(--r-control);background:var(--bg);border:1px solid var(--border);">
                    <span class="mono" style="font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(name)}</span>
                    <button type="button" class="btn btn-sm" data-restore-backup="${escapeHtml(name)}">Restore</button>
                  </div>`
                    )
                    .join('')
          }
        </div>
      </section>

      <section class="card" id="legacy-import-card">
        <div>
          <h2 class="card-title">Import legacy v0.5 fleet.json</h2>
          <p class="card-desc">Paste the contents of a v0.5 <span class="mono">fleet.json</span> or choose a file.</p>
        </div>
        <textarea class="textarea" id="legacy-json-input" rows="4" placeholder='{"fleet": {}, "days": {}}'></textarea>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <label class="btn btn-sm" style="cursor:pointer;">
            ${icon('upload', 14)} Choose file
            <input type="file" accept=".json,application/json" id="legacy-json-file" class="sr-only" />
          </label>
          <button type="button" class="btn btn-primary btn-sm" id="btn-import-legacy">
            ${icon('check', 14)} Import v0.5 data
          </button>
        </div>
      </section>
    </div>
  `;

  // Reuse pairs add/remove
  const pairsList = container.querySelector('#reuse-pairs-list') as HTMLElement;
  container.querySelector('#btn-add-pair')?.addEventListener('click', () => {
    const row = document.createElement('div');
    row.className = 'reuse-pair-row';
    row.style.cssText = 'display:flex;align-items:center;gap:8px;';
    row.innerHTML = `
      <input class="input tabular" type="number" min="0" max="23" data-pair-a value="4" aria-label="Start hour" style="width:84px;" />
      <span style="color:var(--text-muted);font-size:12px;">and</span>
      <input class="input tabular" type="number" min="0" max="23" data-pair-b value="20" aria-label="End hour" style="width:84px;" />
      <button type="button" class="btn btn-ghost btn-icon btn-sm" data-remove-pair aria-label="Remove hour pair">${icon('trash', 14)}</button>
    `;
    pairsList.appendChild(row);
    row.querySelector('[data-remove-pair]')?.addEventListener('click', () => row.remove());
  });
  pairsList.querySelectorAll('[data-remove-pair]').forEach((btn) => {
    btn.addEventListener('click', () => btn.closest('.reuse-pair-row')?.remove());
  });

  // Driver rules add/remove
  const rulesBody = container.querySelector('#driver-rules-body') as HTMLElement;
  container.querySelector('#btn-add-driver-rule')?.addEventListener('click', () => {
    rulesBody.querySelector('.empty-rule-row')?.remove();
    const tr = document.createElement('tr');
    tr.innerHTML = driverRuleRowCellsHtml({
      driver_name: '',
      allowed_makes: [],
      preferred_unit: null,
      exclude_prefixes: [],
      exclude_sleeper_on_primary: false,
      priority_rank: 0,
    });
    rulesBody.appendChild(tr);
    tr.querySelector('[data-remove-rule]')?.addEventListener('click', () => tr.remove());
    (tr.querySelector('[data-rule-name]') as HTMLInputElement | null)?.focus();
  });
  rulesBody.querySelectorAll('[data-remove-rule]').forEach((btn) => {
    btn.addEventListener('click', () => btn.closest('tr')?.remove());
  });

  // Save dispatch rules
  const form = container.querySelector('#rules-form') as HTMLFormElement;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const reuse_hour_pairs: Array<[number, number]> = [];
    pairsList.querySelectorAll('.reuse-pair-row').forEach((row) => {
      const a = Number((row.querySelector('[data-pair-a]') as HTMLInputElement)?.value ?? 0);
      const b = Number((row.querySelector('[data-pair-b]') as HTMLInputElement)?.value ?? 0);
      if (!Number.isNaN(a) && !Number.isNaN(b)) reuse_hour_pairs.push([a, b]);
    });

    const driver_rules: DriverRule[] = [];
    rulesBody.querySelectorAll('tr').forEach((tr) => {
      const nameInput = tr.querySelector('[data-rule-name]') as HTMLInputElement | null;
      if (!nameInput) return;
      const driver_name = nameInput.value.trim();
      if (!driver_name) return;
      const allowed_makes = ((tr.querySelector('[data-rule-makes]') as HTMLInputElement)?.value ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      const prefRaw = ((tr.querySelector('[data-rule-pref]') as HTMLInputElement)?.value ?? '')
        .trim()
        .toUpperCase();
      const exclude_prefixes = ((tr.querySelector('[data-rule-excl]') as HTMLInputElement)?.value ?? '')
        .split(',')
        .map((x) => x.trim().toUpperCase())
        .filter(Boolean);
      const priority_rank = Number(
        (tr.querySelector('[data-rule-rank]') as HTMLInputElement)?.value ?? 0
      );
      const exclude_sleeper_on_primary = Boolean(
        (tr.querySelector('[data-rule-nosleep]') as HTMLInputElement)?.checked
      );
      driver_rules.push({
        driver_name,
        allowed_makes,
        preferred_unit: prefRaw || null,
        exclude_prefixes,
        exclude_sleeper_on_primary,
        priority_rank: Number.isNaN(priority_rank) ? 0 : priority_rank,
      });
    });

    const nextSettings: DispatchSettings = {
      primary_tour_label: String(fd.get('primary_tour_label') ?? '').trim() || 'Standard',
      priority_tour_label: String(fd.get('priority_tour_label') ?? '').trim() || 'Priority',
      priority_tour_match_regex: String(fd.get('priority_tour_match_regex') ?? '').trim(),
      priority_requires_sleeper: (
        form.querySelector('input[name="priority_requires_sleeper"]') as HTMLInputElement
      ).checked,
      preferred_priority_tag_or_prefix: String(fd.get('preferred_priority_tag_or_prefix') ?? '').trim(),
      sleeper_reserve_count: Math.max(0, Number(fd.get('sleeper_reserve_count') ?? 0)),
      issue_flag_label: String(fd.get('issue_flag_label') ?? '').trim() || 'Telematics / ELD',
      reuse_hour_pairs,
      retention_days: Math.max(1, Number(fd.get('retention_days') ?? 14)),
      driver_rules,
    };
    await doUpdateSettings(nextSettings);
  });

  // Reduce motion toggle
  container.querySelector('#toggle-reduce-motion')?.addEventListener('change', (e) => {
    toggleReduceMotion((e.target as HTMLInputElement).checked);
  });

  // Updates
  container.querySelector('#btn-check-updates')?.addEventListener('click', () => void doCheckUpdates());
  container.querySelector('#btn-install-update')?.addEventListener('click', () => void doInstallUpdate());

  // Backups
  container.querySelector('#btn-refresh-backups')?.addEventListener('click', () => void doLoadBackups());
  container.querySelectorAll('[data-restore-backup]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = (btn as HTMLElement).dataset.restoreBackup!;
      void doRestoreBackup(name);
    });
  });

  // Legacy import
  const legacyTextarea = container.querySelector('#legacy-json-input') as HTMLTextAreaElement;
  container.querySelector('#legacy-json-file')?.addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    legacyTextarea.value = await file.text();
    showToast(`Loaded ${file.name}`, 'default');
  });
  container.querySelector('#btn-import-legacy')?.addEventListener('click', async () => {
    if (!legacyTextarea.value.trim()) {
      legacyTextarea.focus();
      return;
    }
    const ok = await doImportLegacyV05(legacyTextarea.value);
    if (ok) legacyTextarea.value = '';
  });
}

function driverRuleRowCellsHtml(r: DriverRule): string {
  return `
    <td><input class="input" data-rule-name value="${escapeHtml(r.driver_name)}" placeholder="Driver name" /></td>
    <td><input class="input" data-rule-makes value="${escapeHtml(r.allowed_makes.join(', '))}" placeholder="Any" /></td>
    <td><input class="input mono" data-rule-pref value="${escapeHtml(r.preferred_unit ?? '')}" placeholder="Unit ID" style="width:108px;" /></td>
    <td><input class="input mono" data-rule-excl value="${escapeHtml(r.exclude_prefixes.join(', '))}" placeholder="Prefix" style="width:108px;" /></td>
    <td><input class="input tabular" type="number" data-rule-rank value="${r.priority_rank}" style="width:68px;" /></td>
    <td style="text-align:center;"><input type="checkbox" data-rule-nosleep${r.exclude_sleeper_on_primary ? ' checked' : ''} aria-label="Exclude sleeper on primary" /></td>
    <td style="text-align:right;"><button type="button" class="btn btn-ghost btn-icon btn-sm" data-remove-rule aria-label="Remove rule">${icon('trash', 14)}</button></td>
  `;
}

function driverRuleRowHtml(r: DriverRule): string {
  return `<tr>${driverRuleRowCellsHtml(r)}</tr>`;
}
