// Configurable Dispatch Rules, Preferences, Backups, Legacy Import & Updater view.

import { icon } from '../icons';
import {
  doCheckUpdates,
  doImportLegacyV05,
  doInstallUpdate,
  doLoadBackups,
  doRestoreBackup,
  doTestNtfy,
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
  const ntfyPriority = [3, 4, 5].includes(Number(s.ntfy_priority)) ? Number(s.ntfy_priority) : 5;
  const ntfyTimezone = (s.ntfy_timezone ?? '').trim() || 'America/Chicago';
  const isAndroid = typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);

  container.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;">
      <div>
        <h1 style="margin:0;font-size:24px;font-weight:700;letter-spacing:-0.02em;">Rules &amp; settings</h1>
        <p style="margin:4px 0 0;font-size:13px;color:var(--text-muted);">
          Set your tour names, truck preferences and per-driver rules.
        </p>
      </div>
    </div>

    <form id="rules-form" style="display:flex;flex-direction:column;gap:16px;">
      <div class="cards-grid">
        <section class="card">
          <div>
            <h2 class="card-title">Tour names &amp; preferences</h2>
            <p class="card-desc">How your tours are named and which trucks they prefer.</p>
          </div>

          <div class="form-grid">
            <label class="field">
              <span class="field-label">Primary tour name</span>
              <input class="input" name="primary_tour_label" type="text" value="${escapeHtml(s.primary_tour_label)}" />
            </label>
            <label class="field">
              <span class="field-label">Priority tour name</span>
              <input class="input" name="priority_tour_label" type="text" value="${escapeHtml(s.priority_tour_label)}" />
            </label>
          </div>

          <label class="field">
            <span class="field-label">Preferred truck tag or prefix</span>
            <input class="input" name="preferred_priority_tag_or_prefix" type="text" placeholder="For example PRI-" value="${escapeHtml(s.preferred_priority_tag_or_prefix)}" />
            <span class="field-hint">Priority tours try trucks with this tag or starting letters first.</span>
          </label>

          <label class="field">
            <span class="field-label">Issue flag label</span>
            <input class="input" name="issue_flag_label" type="text" placeholder="For example Geotab issues" value="${escapeHtml(s.issue_flag_label)}" />
            <span class="field-hint">Shown on trucks flagged with a problem.</span>
          </label>

          <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
            <input type="checkbox" name="priority_requires_sleeper"${s.priority_requires_sleeper ? ' checked' : ''} />
            <span>Priority tours require a sleeper cab</span>
          </label>
        </section>
      </div>

      <section class="card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
          <div>
            <h2 class="card-title">Per-driver preferences</h2>
            <p class="card-desc">Limit makes, set a preferred unit, or skip certain unit prefixes for a driver.</p>
          </div>
          <button type="button" class="btn btn-sm" id="btn-add-driver-rule">${icon('plus', 14)} Add driver rule</button>
        </div>

        <div class="table-wrap">
          <table class="data-table" id="driver-rules-table">
            <thead>
              <tr>
                <th>Driver</th>
                <th>Allowed makes</th>
                <th>Preferred unit</th>
                <th>Exclude prefixes</th>
                <th>Priority</th>
                <th>Day cab only on primary</th>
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
      <section class="card" id="ntfy-card">
        <div>
          <h2 class="card-title">Phone arrival alerts (ntfy)</h2>
          <p class="card-desc">Get a phone alert when a driver is due to arrive.</p>
        </div>
        ${isAndroid ? `<p class="field-hint">Arrival alerts run from YardShift on your desktop and push to your phone through ntfy.</p>` : ''}
        <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
          <input type="checkbox" id="ntfy-enabled"${s.ntfy_enabled ? ' checked' : ''} />
          <span>Enable arrival alerts on this desktop</span>
        </label>
        <div class="form-grid">
          <label class="field">
            <span class="field-label">ntfy topic</span>
            <input class="input" id="ntfy-topic" type="text" placeholder="Paste your ntfy topic name" value="${escapeHtml(s.ntfy_topic ?? '')}" />
          </label>
          <label class="field">
            <span class="field-label">Notify minutes before arrival</span>
            <input class="input tabular" id="ntfy-lead" type="number" min="0" max="60" value="${s.ntfy_lead_minutes ?? 0}" />
            <span class="field-hint">0 sends right at the driver's requested time, e.g. 16:15. Converted automatically to your local time</span>
          </label>
          <label class="field">
            <span class="field-label">Schedule timezone</span>
            <select class="input" id="ntfy-timezone" name="ntfy_timezone">
              <option value="America/Chicago"${ntfyTimezone === 'America/Chicago' ? ' selected' : ''}>Central Time (US — CST/CDT)</option>
              <option value="America/New_York"${ntfyTimezone === 'America/New_York' ? ' selected' : ''}>Eastern Time (US — EST/EDT)</option>
              <option value="America/Denver"${ntfyTimezone === 'America/Denver' ? ' selected' : ''}>Mountain Time (US — MST/MDT)</option>
              <option value="America/Los_Angeles"${ntfyTimezone === 'America/Los_Angeles' ? ' selected' : ''}>Pacific Time (US — PST/PDT)</option>
              <option value="local"${ntfyTimezone === 'local' ? ' selected' : ''}>My computer's local time</option>
            </select>
          </label>
          <label class="field">
            <span class="field-label">Alert priority</span>
            <select class="input" id="ntfy-priority">
              <option value="3"${ntfyPriority === 3 ? ' selected' : ''}>Normal</option>
              <option value="4"${ntfyPriority === 4 ? ' selected' : ''}>High</option>
              <option value="5"${ntfyPriority === 5 ? ' selected' : ''}>Urgent (rings loudly)</option>
            </select>
          </label>
          <label class="field">
            <span class="field-label">ntfy server</span>
            <input class="input" id="ntfy-server" type="text" value="${escapeHtml(s.ntfy_server_url || 'https://ntfy.sh')}" />
          </label>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn" id="btn-ntfy-test">Send test alert</button>
          <button type="button" class="btn btn-primary" id="btn-ntfy-save">Save alert settings</button>
        </div>
      </section>
    </div>

    <div class="cards-grid" style="margin-top:16px;">
      <section class="card">
        <div>
          <h2 class="card-title">Motion &amp; accessibility</h2>
          <p class="card-desc">Turn off decorative movement.</p>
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
          <h2 class="card-title">Import v0.5 data</h2>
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

  const readNtfy = () => {
    const q = (id: string) => container.querySelector(id) as HTMLInputElement | HTMLSelectElement;
    const enabled = container.querySelector('#ntfy-enabled') as HTMLInputElement;
    const lead = Math.min(60, Math.max(0, Math.round(Number(q('#ntfy-lead').value) || 0)));
    return {
      ntfy_enabled: enabled.checked,
      ntfy_topic: q('#ntfy-topic').value.trim(),
      ntfy_lead_minutes: lead,
      ntfy_priority: Number(q('#ntfy-priority').value) || 5,
      ntfy_server_url: q('#ntfy-server').value.trim() || 'https://ntfy.sh',
      ntfy_timezone: q('#ntfy-timezone').value.trim() || 'America/Chicago',
    };
  };
  container.querySelector('#btn-ntfy-test')?.addEventListener('click', () => {
    const n = readNtfy();
    void doTestNtfy(n.ntfy_server_url, n.ntfy_topic, n.ntfy_priority);
  });
  container.querySelector('#btn-ntfy-save')?.addEventListener('click', () => {
    void doUpdateSettings({ ...s, ...readNtfy() });
  });

  // Save dispatch rules
  const form = container.querySelector('#rules-form') as HTMLFormElement;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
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
      priority_tour_match_regex: s.priority_tour_match_regex,
      priority_requires_sleeper: (
        form.querySelector('input[name="priority_requires_sleeper"]') as HTMLInputElement
      ).checked,
      preferred_priority_tag_or_prefix: String(fd.get('preferred_priority_tag_or_prefix') ?? '').trim(),
      sleeper_reserve_count: s.sleeper_reserve_count,
      issue_flag_label: String(fd.get('issue_flag_label') ?? '').trim() || s.issue_flag_label || 'Telematics / ELD',
      reuse_hour_pairs: s.reuse_hour_pairs,
      retention_days: s.retention_days,
      driver_rules,
      ntfy_enabled: s.ntfy_enabled,
      ntfy_server_url: s.ntfy_server_url,
      ntfy_topic: s.ntfy_topic,
      ntfy_priority: s.ntfy_priority,
      ntfy_lead_minutes: s.ntfy_lead_minutes,
      ntfy_timezone: s.ntfy_timezone,
    };
    Object.assign(nextSettings, readNtfy());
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
