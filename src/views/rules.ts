import { isTeamWeb } from '../team-web-api';
import { mountWebPhoneAlerts, webPhoneAlertsHtml } from '../components/web-phone-alerts';
// Configurable Dispatch Rules, Preferences, Backups, Legacy Import & Updater view.
// Persistent shell with instant auto-save and sticky Live Board Reaction preview on Alerts tab.

import { ALERT_COLOR_TOKENS, DEFAULT_ALERT_ORDER, getAlertColor } from '../api';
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
import type {
  AlertColorToken,
  DispatchSettings,
  DriverRule,
  IssueSeverity,
  RowIssue,
} from '../types';

type RulesTabId = 'alerts' | 'tours' | 'drivers' | 'ntfy' | 'system';

let activeRulesTab: RulesTabId = 'alerts';

interface AlertMeta {
  code: (typeof DEFAULT_ALERT_ORDER)[number];
  label: string;
  desc: string;
  preview: string;
  defaultSeverity: IssueSeverity;
}

interface LivePreviewRow {
  name: string;
  truck: string;
  issues: RowIssue[];
}

interface LiveAlertState {
  hidden: Set<string>;
  rankByCode: Map<string, number>;
  colorByCode: Map<string, AlertColorToken>;
  visibleCount: number;
  totalCount: number;
}

const ALERT_DEFS: Record<(typeof DEFAULT_ALERT_ORDER)[number], AlertMeta> = {
  truck_unavailable: {
    code: 'truck_unavailable',
    label: 'Truck unavailable (Down / On hold)',
    desc: 'Assigned truck is marked Down or On hold in the fleet.',
    preview: 'Down',
    defaultSeverity: 'Error',
  },
  unknown_truck: {
    code: 'unknown_truck',
    label: 'Unknown truck ID',
    desc: 'Assigned unit ID does not exist in the fleet list.',
    preview: 'Unknown',
    defaultSeverity: 'Error',
  },
  duplicate_carryover: {
    code: 'duplicate_carryover',
    label: 'Duplicate carry-over truck',
    desc: 'Truck is still out on a carry-over tour from an earlier day.',
    preview: 'Carry-over',
    defaultSeverity: 'Error',
  },
  duplicate_truck: {
    code: 'duplicate_truck',
    label: 'Duplicate assignment',
    desc: 'Same truck assigned twice outside an allowed reuse window.',
    preview: 'Duplicate',
    defaultSeverity: 'Error',
  },
  sleeper_required: {
    code: 'sleeper_required',
    label: 'Sleeper required',
    desc: 'Priority tour is assigned a day cab when a sleeper is required.',
    preview: 'Sleeper req.',
    defaultSeverity: 'Error',
  },
  rule_disallowed_make: {
    code: 'rule_disallowed_make',
    label: 'Disallowed make for driver',
    desc: 'Truck make is not in the driver’s allowed makes list.',
    preview: 'Wrong make',
    defaultSeverity: 'Error',
  },
  rule_excluded_prefix: {
    code: 'rule_excluded_prefix',
    label: 'Excluded unit prefix',
    desc: 'Truck ID matches a prefix excluded by the driver’s rule.',
    preview: 'Excluded',
    defaultSeverity: 'Error',
  },
  rule_day_cab_only: {
    code: 'rule_day_cab_only',
    label: 'Day cab only on primary tour',
    desc: 'Sleeper assigned to a driver restricted to day cabs on primary tours.',
    preview: 'Day cab only',
    defaultSeverity: 'Error',
  },
  unassigned: {
    code: 'unassigned',
    label: 'Unassigned row',
    desc: 'Active driver row does not have a truck assigned yet.',
    preview: 'Unassigned',
    defaultSeverity: 'Warning',
  },
  sleeper_reserve_low: {
    code: 'sleeper_reserve_low',
    label: 'Low sleeper reserve',
    desc: 'Standard tour uses a sleeper while spare sleepers are below reserve.',
    preview: 'Reserve low',
    defaultSeverity: 'Warning',
  },
  flagged_unit: {
    code: 'flagged_unit',
    label: 'Flagged unit reminder',
    desc: 'Show telematics / ELD reminder warnings on flagged trucks.',
    preview: 'Flagged',
    defaultSeverity: 'Warning',
  },
  preferred_unit_conflict: {
    code: 'preferred_unit_conflict',
    label: 'Preferred-unit conflict',
    desc: 'Another driver with higher priority prefers this assigned truck.',
    preview: 'Priority conflict',
    defaultSeverity: 'Warning',
  },
  duplicate_reuse_ok: {
    code: 'duplicate_reuse_ok',
    label: 'Verify back-to-back reuse',
    desc: 'Two shifts share a truck inside an allowed double-shift reuse pair.',
    preview: 'Verify return',
    defaultSeverity: 'Warning',
  },
};

const COLOR_LABELS: Record<AlertColorToken, string> = {
  red: 'Red',
  amber: 'Amber',
  orange: 'Orange',
  blue: 'Blue',
  purple: 'Purple',
  mint: 'Mint',
  neutral: 'Neutral',
};

const SWATCH_CHECK_SVG =
  '<svg class="alert-swatch-check" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>';

const DEMO_PREVIEW_ROWS: LivePreviewRow[] = [
  {
    name: 'Alex Morgan',
    truck: '770104',
    issues: [
      {
        severity: 'Error',
        code: 'sleeper_required',
        message: 'Priority tour requires a sleeper cab',
      },
      {
        severity: 'Warning',
        code: 'flagged_unit',
        message: 'Telematics / ELD reminder',
      },
    ],
  },
  {
    name: 'Jordan Rivera',
    truck: 'PRI-402',
    issues: [
      {
        severity: 'Error',
        code: 'duplicate_truck',
        message: 'Assigned twice outside reuse window',
      },
    ],
  },
  {
    name: 'Sam Patel',
    truck: '770219',
    issues: [
      {
        severity: 'Warning',
        code: 'preferred_unit_conflict',
        message: 'Higher-priority driver prefers this unit',
      },
    ],
  },
  {
    name: 'Taylor Brooks',
    truck: '770305',
    issues: [
      {
        severity: 'Warning',
        code: 'flagged_unit',
        message: 'Telematics / ELD reminder',
      },
    ],
  },
];

let lastSavedRetentionDays = 14;
let autoSaveTimer: number | null = null;
let lastShellSettingsRev = -1;
let lastShellPreferencesRev: number | undefined;
let lastSystemBackupsSig = '';
let lastSystemUpdateSig = '';

function canonicalAlertCode(code: string): string {
  const lower = code.trim().toLowerCase();
  if (lower === 'duplicate_outside_window' || lower === 'duplicate_time_unknown') {
    return 'duplicate_truck';
  }
  if (lower === 'rule_no_sleeper_primary') {
    return 'rule_day_cab_only';
  }
  return lower;
}

function getAlertShortLabel(code: string): string {
  const canon = canonicalAlertCode(code) as (typeof DEFAULT_ALERT_ORDER)[number];
  return ALERT_DEFS[canon]?.preview ?? code.replace(/_/g, ' ');
}

function mergeAlertOrder(customOrder?: string[]): Array<(typeof DEFAULT_ALERT_ORDER)[number]> {
  const known = new Set<string>(DEFAULT_ALERT_ORDER);
  const seen = new Set<string>();
  const out: Array<(typeof DEFAULT_ALERT_ORDER)[number]> = [];
  for (const raw of customOrder ?? []) {
    const code = raw.trim().toLowerCase();
    if (known.has(code) && !seen.has(code)) {
      seen.add(code);
      out.push(code as (typeof DEFAULT_ALERT_ORDER)[number]);
    }
  }
  for (const code of DEFAULT_ALERT_ORDER) {
    if (!seen.has(code)) out.push(code);
  }
  return out;
}

function switchHtml(opts: {
  id?: string;
  name?: string;
  checked: boolean;
  ariaLabel?: string;
  dataAttrs?: string;
}): string {
  const idAttr = opts.id ? ` id="${escapeHtml(opts.id)}"` : '';
  const nameAttr = opts.name ? ` name="${escapeHtml(opts.name)}"` : '';
  const ariaAttr = opts.ariaLabel ? ` aria-label="${escapeHtml(opts.ariaLabel)}"` : '';
  const dataPart = opts.dataAttrs ? ` ${opts.dataAttrs}` : '';
  const checkedAttr = opts.checked ? ' checked' : '';
  return `<label class="switch-control"><input type="checkbox" class="switch-input"${idAttr}${nameAttr}${ariaAttr}${dataPart}${checkedAttr} /><span class="switch-track"></span></label>`;
}

function alertRowsHtml(s: DispatchSettings): string {
  const hiddenSet = new Set((s.hidden_issue_codes ?? []).map((c) => c.trim().toLowerCase()));
  const orderedAlerts = mergeAlertOrder(s.alert_severity_order);
  return orderedAlerts
    .map((code, idx) => {
      const meta = ALERT_DEFS[code];
      const isHidden = hiddenSet.has(code);
      const color = getAlertColor(code, meta.defaultSeverity, s);
      return `
  <div class="alert-config-row${isHidden ? ' is-hidden' : ''}" data-alert-row="${escapeHtml(code)}" data-selected-color="${color}">
    <div class="alert-config-main">
      <span class="alert-rank-badge tabular" data-alert-rank>#${idx + 1}</span>
      <span class="alert-move-btns">
        <button type="button" class="alert-move-btn" data-alert-move="up" aria-label="Move ${escapeHtml(meta.label)} up" title="Move up"${idx === 0 ? ' disabled' : ''}>${icon('arrowUp', 11)}</button>
        <button type="button" class="alert-move-btn" data-alert-move="down" aria-label="Move ${escapeHtml(meta.label)} down" title="Move down"${idx === orderedAlerts.length - 1 ? ' disabled' : ''}>${icon('arrowDown', 11)}</button>
      </span>
      ${switchHtml({
        checked: !isHidden,
        ariaLabel: `Show ${meta.label}`,
        dataAttrs: `data-alert-code="${escapeHtml(code)}"`,
      })}
      <div class="alert-config-info" data-alert-label-toggle>
        <span class="alert-config-label">${escapeHtml(meta.label)}</span>
        <span class="alert-config-desc">${escapeHtml(meta.desc)}</span>
      </div>
    </div>
    <div class="alert-config-controls">
      <span class="badge alert-preview-badge badge-alert-${color}" data-alert-preview>${icon('alert', 11)}<span class="badge-text">${escapeHtml(meta.preview)}</span></span>
      <div class="alert-swatch-group" role="group" aria-label="Badge color for ${escapeHtml(meta.label)}">
        ${ALERT_COLOR_TOKENS.map(
          (token) =>
            `<button type="button" class="alert-swatch alert-swatch-${token}${token === color ? ' is-selected' : ''}" data-alert-swatch="${token}" title="${COLOR_LABELS[token]}" aria-label="${COLOR_LABELS[token]}" aria-pressed="${token === color ? 'true' : 'false'}">${token === color ? SWATCH_CHECK_SVG : ''}</button>`
        ).join('')}
      </div>
    </div>
  </div>`;
    })
    .join('');
}

function driverRuleCardHtml(r: DriverRule): string {
  return `
    <div class="driver-rule-card" data-driver-rule-card>
      <div class="driver-rule-grid-top">
        <label class="field">
          <span class="field-label">Driver name</span>
          <input class="input" data-rule-name value="${escapeHtml(r.driver_name)}" placeholder="Driver name" />
        </label>
        <label class="field">
          <span class="field-label">Preferred unit</span>
          <input class="input mono" data-rule-pref value="${escapeHtml(r.preferred_unit ?? '')}" placeholder="Unit ID" />
        </label>
        <label class="field">
          <span class="field-label">Priority</span>
          <input class="input tabular" type="number" data-rule-rank value="${r.priority_rank}" />
        </label>
        <button type="button" class="btn btn-ghost btn-icon btn-sm driver-rule-remove" data-remove-rule aria-label="Remove rule" title="Remove rule">${icon('trash', 14)}</button>
      </div>
      <div class="driver-rule-grid-bottom">
        <label class="field">
          <span class="field-label">Allowed makes</span>
          <input class="input" data-rule-makes value="${escapeHtml(r.allowed_makes.join(', '))}" placeholder="Any (e.g. Freightliner, Volvo)" />
        </label>
        <label class="field">
          <span class="field-label">Exclude prefixes</span>
          <input class="input mono" data-rule-excl value="${escapeHtml(r.exclude_prefixes.join(', '))}" placeholder="e.g. 320, 520" />
        </label>
        <div class="driver-rule-toggle">
          <span class="field-label">Day cab only on primary</span>
          ${switchHtml({
            checked: Boolean(r.exclude_sleeper_on_primary),
            ariaLabel: 'Exclude sleeper on primary',
            dataAttrs: 'data-rule-nosleep',
          })}
        </div>
      </div>
    </div>
  `;
}

function renderBackupsListHtml(): string {
  if (state.backupsLoading) {
    return `<p class="field-hint" style="margin:0;">Loading backups...</p>`;
  }
  if (state.backups.length === 0) {
    return `<p class="field-hint" style="margin:0;">No backups recorded yet.</p>`;
  }
  return state.backups
    .map(
      (name) => `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 12px;border-radius:var(--r-control);background:rgba(10,16,25,0.58);border:1px solid rgba(125,211,252,0.12);">
        <span class="mono" style="font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(name)}</span>
        <button type="button" class="btn btn-sm" data-restore-backup="${escapeHtml(name)}">Restore</button>
      </div>`
    )
    .join('');
}

function renderUpdatesSectionHtml(): string {
  const upd = state.updateInfo;
  return `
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
  `;
}

function setAutosavePill(shell: HTMLElement, text: string, tone: 'saved' | 'saving' | 'error' = 'saved'): void {
  const pill = shell.querySelector('#rules-autosave-pill') as HTMLElement | null;
  if (!pill) return;
  pill.textContent = text;
  pill.classList.remove('is-saving', 'is-error');
  if (tone === 'saving') pill.classList.add('is-saving');
  if (tone === 'error') pill.classList.add('is-error');
}

function mountRulesShell(container: HTMLElement): HTMLElement {
  const snap = state.snapshot!;
  const s = snap.data.settings;
  const ntfyPriority = [3, 4, 5].includes(Number(s.ntfy_priority)) ? Number(s.ntfy_priority) : 5;
  const ntfyTimezone = (s.ntfy_timezone ?? '').trim() || 'America/Chicago';
  const hiddenSet = new Set((s.hidden_issue_codes ?? []).map((c) => c.trim().toLowerCase()));
  const orderedAlerts = mergeAlertOrder(s.alert_severity_order);
  const initialVisibleCount = orderedAlerts.filter((code) => !hiddenSet.has(code)).length;
  const initialDriverRulesCount = s.driver_rules.length;
  const isAndroid = typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);

  const tabs: Array<{ id: RulesTabId; label: string; countHtml?: string }> = [
    {
      id: 'alerts',
      label: 'Alerts & Colors',
      countHtml: `<span class="rules-subnav-count tabular" id="rules-tab-count-alerts">${initialVisibleCount}/${orderedAlerts.length}</span>`,
    },
    { id: 'tours', label: 'Dispatch Defaults' },
    {
      id: 'drivers',
      label: 'Driver Rules',
      countHtml: `<span class="rules-subnav-count tabular" id="rules-tab-count-drivers"${initialDriverRulesCount > 0 ? '' : ' hidden'}>${initialDriverRulesCount}</span>`,
    },
    { id: 'ntfy', label: 'Phone Alerts (ntfy)' },
    { id: 'system', label: isTeamWeb() ? 'Workspace' : 'Updates & Backups' },
  ];

  const isTab = (id: RulesTabId) => activeRulesTab === id;

  container.innerHTML = `
    <div data-rules-shell="1">
      <div style="display:flex;align-items:flex-end;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:18px;">
        <div>
          <h1 style="margin:0;font-size:24px;font-weight:700;letter-spacing:-0.025em;color:var(--text-primary);">Rules &amp; settings</h1>
          <p style="margin:5px 0 0;font-size:13px;color:var(--text-muted);">
            ${isTeamWeb() ? 'Alerts, colors, dispatch defaults and phone alerts are personal. Driver rules are shared.' : 'Changes save automatically across alerts, dispatch defaults, driver rules, and phone notifications.'}
          </p>
        </div>
        <span class="badge badge-mint rules-autosave-pill" id="rules-autosave-pill" aria-live="polite">Saved</span>
      </div>

      <nav class="rules-subnav" id="rules-subnav" role="tablist" aria-label="Settings sections">
        ${tabs
          .map(
            (tab) => `
          <button
            type="button"
            role="tab"
            class="rules-subnav-pill${isTab(tab.id) ? ' is-active' : ''}"
            data-rules-tab="${tab.id}"
            aria-selected="${isTab(tab.id) ? 'true' : 'false'}"
            aria-controls="rules-pane-${tab.id}"
          >
            <span>${escapeHtml(tab.label)}</span>
            ${tab.countHtml ?? ''}
          </button>`
          )
          .join('')}
      </nav>

      <div class="rules-studio-layout${isTab('alerts') ? '' : ' is-single-col'}" id="rules-studio-layout">
        <div class="rules-studio-main">
          <div
            class="rules-pane${isTab('alerts') ? ' is-active' : ''}"
            id="rules-pane-alerts"
            role="tabpanel"
          >
            <section class="studio-card card" id="alert-visibility-card">
              <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;">
                <div>
                  <h2 class="card-title">Assignment status alerts</h2>
                  <p class="card-desc">Reorder alert priority (#1 is highest), switch any alert off across the board, and choose its badge color.</p>
                </div>
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  <button type="button" class="btn btn-sm" id="btn-reset-alert-settings">Reset defaults</button>
                </div>
              </div>
              <div class="alert-config-list" id="alert-config-list">
                ${alertRowsHtml(s)}
              </div>
            </section>
          </div>

          <form id="rules-form" style="display:contents;">
            <div
              class="rules-pane${isTab('tours') ? ' is-active' : ''}"
              id="rules-pane-tours"
              role="tabpanel"
            >
              <section class="studio-card card">
                <div>
                  <h2 class="card-title">Dispatch defaults</h2>
                  <p class="card-desc">Plain-English defaults for Solo 2 / priority tours and flagged trucks.</p>
                </div>

                <label class="field">
                  <span class="field-label">Preferred Solo 2 / Priority Truck Prefix</span>
                  <input class="input" name="preferred_priority_tag_or_prefix" type="text" placeholder="e.g. FLD" value="${escapeHtml(s.preferred_priority_tag_or_prefix)}" />
                  <span class="field-hint">Solo 2 / priority tours try trucks starting with this prefix first.</span>
                </label>

                <label class="field">
                  <span class="field-label">Truck Issue Flag Label</span>
                  <input class="input" name="issue_flag_label" type="text" placeholder="e.g. Geotab issues" value="${escapeHtml(s.issue_flag_label)}" />
                  <span class="field-hint">Label shown on flagged trucks in Fleet and the Spare list.</span>
                </label>

                <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 15px;border-radius:var(--r-card);background:rgba(10,16,25,0.58);border:1px solid rgba(125,211,252,0.12);">
                  <div style="min-width:0;">
                    <div style="font-size:13px;font-weight:500;">Require Sleeper Cab for Solo 2 / Priority Tours</div>
                    <div style="font-size:12px;color:var(--text-muted);margin-top:2px;">Warn when a day cab is assigned to a Solo 2 / priority tour.</div>
                  </div>
                  ${switchHtml({
                    name: 'priority_requires_sleeper',
                    checked: Boolean(s.priority_requires_sleeper),
                    ariaLabel: 'Require Sleeper Cab for Solo 2 / Priority Tours',
                  })}
                </div>
              </section>
            </div>

            <div
              class="rules-pane${isTab('drivers') ? ' is-active' : ''}"
              id="rules-pane-drivers"
              role="tabpanel"
            >
              <section class="studio-card card">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
                  <div>
                    <h2 class="card-title">Per-driver preferences</h2>
                    <p class="card-desc">Limit makes, set a preferred unit, or skip certain unit prefixes for a driver.</p>
                  </div>
                  <button type="button" class="btn btn-sm" id="btn-add-driver-rule">${icon('plus', 14)} Add driver rule</button>
                </div>

                <div class="driver-rule-list" id="driver-rules-list">
                  ${
                    s.driver_rules.length === 0
                      ? `<div class="empty-rule-card" style="color:var(--text-muted);text-align:center;padding:24px;">No custom driver rules configured.</div>`
                      : s.driver_rules.map((r) => driverRuleCardHtml(r)).join('')
                  }
                </div>
              </section>
            </div>
          </form>

          <div
            class="rules-pane${isTab('ntfy') ? ' is-active' : ''}"
            id="rules-pane-ntfy"
            role="tabpanel"
          >
            ${isTeamWeb() ? webPhoneAlertsHtml() : `<section class="studio-card card" id="ntfy-card">
              <div>
                <h2 class="card-title">Phone arrival alerts (ntfy)</h2>
                <p class="card-desc">Get a phone alert when a driver is due to arrive.</p>
              </div>
              ${isAndroid ? `<p class="field-hint">Arrival alerts run from YardShift on your desktop and push to your phone through ntfy.</p>` : ''}
              <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 15px;border-radius:var(--r-card);background:rgba(10,16,25,0.58);border:1px solid rgba(125,211,252,0.12);">
                <div style="min-width:0;">
                  <div style="font-size:13px;font-weight:500;">Enable arrival alerts on this desktop</div>
                  <div style="font-size:12px;color:var(--text-muted);margin-top:2px;">Pushes scheduled driver reminders to your ntfy topic.</div>
                </div>
                ${switchHtml({
                  id: 'ntfy-enabled',
                  checked: Boolean(s.ntfy_enabled),
                  ariaLabel: 'Enable arrival alerts on this desktop',
                })}
              </div>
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
              </div>
            </section>`}
          </div>

          <div
            class="rules-pane${isTab('system') ? ' is-active' : ''}"
            id="rules-pane-system"
            role="tabpanel"
          >
            <div class="settings-section" style="padding:12px 0;">
              <button type="button" class="btn btn-sm" id="rules-team-sync">Team Sync</button>
              <p class="field-hint">Create or join a private workspace without changing your personal assignments.</p>
            </div>

            <section class="studio-card card">
              <div>
                <h2 class="card-title">Motion &amp; accessibility</h2>
                <p class="card-desc">Turn off decorative movement.</p>
              </div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 15px;border-radius:var(--r-card);background:rgba(10,16,25,0.58);border:1px solid rgba(125,211,252,0.12);">
                <span style="font-size:13px;font-weight:500;">Reduce motion</span>
                ${switchHtml({
                  id: 'toggle-reduce-motion',
                  checked: Boolean(state.reduceMotion),
                  ariaLabel: 'Reduce motion',
                })}
              </div>
            </section>

            <section class="studio-card card">
              <div>
                <h2 class="card-title">Assignment history retention</h2>
                <p class="card-desc">Keep schedule days for truck-history searches. Increasing this setting only affects data that still exists; it cannot restore days already pruned.</p>
              </div>
              <label class="field" style="max-width:260px;">
                <span class="field-label">Keep assignment history (days)</span>
                <input class="input tabular" id="history-retention-days" type="number" min="1" max="3650" step="1" value="${s.retention_days}"${isTeamWeb() && document.documentElement.dataset.teamAccess !== 'owner' ? ' disabled' : ''} />
                <span class="field-hint">Choose 365 for about a year. Existing personal settings are preserved until you change this.</span>
                <span class="field-hint" id="history-retention-error" role="status" style="color:var(--amber-warn);"></span>
              </label>
            </section>

            <section class="studio-card card" id="rules-updates-card">
              ${renderUpdatesSectionHtml()}
            </section>

            <section class="studio-card card" id="rules-backups-card">
              <div style="display:flex;align-items:center;justify-content:space-between;">
                <div>
                  <h2 class="card-title">Backups</h2>
                  <p class="card-desc">Local snapshots created before sync merges and restores.</p>
                </div>
                <button type="button" class="btn btn-ghost btn-icon btn-sm" id="btn-refresh-backups" aria-label="Refresh backups">${icon('refresh', 14)}</button>
              </div>
              <div id="rules-backups-list" style="display:flex;flex-direction:column;gap:8px;max-height:200px;overflow-y:auto;">
                ${renderBackupsListHtml()}
              </div>
            </section>

            <section class="studio-card card" id="legacy-import-card">
              <div>
                <h2 class="card-title">${isTeamWeb() ? 'Import starting data' : 'Import v0.5 data'}</h2>
                <p class="card-desc">${isTeamWeb() ? 'Owner only. Review a YardShift fleet JSON file before loading it into an empty team workspace.' : 'Paste the contents of a v0.5 fleet.json or choose a file.'}</p>
              </div>
              <textarea class="textarea" id="legacy-json-input" rows="4" placeholder='{"fleet": {}, "days": {}}'></textarea>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <label class="btn btn-sm" style="cursor:pointer;">
                  ${icon('upload', 14)} Choose file
                  <input type="file" accept=".json,application/json" id="legacy-json-file" class="sr-only" />
                </label>
                <button type="button" class="btn btn-primary btn-sm" id="btn-import-legacy">
                  ${icon('check', 14)} ${isTeamWeb() ? 'Preview import' : 'Import v0.5 data'}
                </button>
              </div>
            </section>
          </div>
        </div>

        <aside class="rules-studio-side" aria-label="Live Board Reaction">
          <section class="studio-card live-reaction-card" id="rules-live-reaction">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
              <div style="min-width:0;">
                <h2 class="card-title" style="display:flex;align-items:center;gap:8px;">
                  <span class="live-pulse-dot" aria-hidden="true"></span>
                  <span>Live Board Reaction</span>
                </h2>
                <p class="card-desc" style="margin-top:2px;" id="live-reaction-subtitle">
                  ${snap.rows.length > 0 ? 'Previewing current board live.' : 'Demo preview updating live as you edit.'}
                </p>
              </div>
            </div>

            <div class="live-stat-row" id="live-stat-row">
              <div class="live-stat-pill">
                <span class="live-stat-label">Ready</span>
                <span class="live-stat-value tabular" id="live-stat-ready">0</span>
              </div>
              <div class="live-stat-pill">
                <span class="live-stat-label">Needs attention</span>
                <span class="live-stat-value tabular" id="live-stat-attention">0</span>
              </div>
              <div class="live-stat-pill">
                <span class="live-stat-label">Visible alerts</span>
                <span class="live-stat-value tabular" id="live-stat-visible">${initialVisibleCount}/${orderedAlerts.length}</span>
              </div>
            </div>

            <div>
              <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
                <span id="live-preview-rows-heading" style="font-size:11px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:var(--text-muted);">
                  ${snap.rows.length > 0 ? 'Board rows' : 'Sample rows'}
                </span>
                <span style="font-size:11px;color:var(--text-muted);">Live order &amp; color</span>
              </div>
              <div class="live-preview-rows" id="live-preview-rows"></div>
            </div>

            <div style="min-width:0;">
              <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                <span style="font-size:11px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:var(--text-muted);">
                  Needs attention queue
                </span>
                <span class="tabular" style="font-size:11px;color:var(--text-muted);" id="live-attention-count">0</span>
              </div>
              <div class="attention-scroll" id="live-attention-scroll"></div>
            </div>
          </section>
        </aside>
      </div>
    </div>
  `;

  const shell = container.querySelector('[data-rules-shell="1"]') as HTMLElement;
  const layoutEl = shell.querySelector('#rules-studio-layout') as HTMLElement;
  const subnav = shell.querySelector('#rules-subnav') as HTMLElement;
  const alertListEl = shell.querySelector('#alert-config-list') as HTMLElement;
  const rulesListEl = shell.querySelector('#driver-rules-list') as HTMLElement;
  const alertsTabCountEl = shell.querySelector('#rules-tab-count-alerts');
  const driversTabCountEl = shell.querySelector('#rules-tab-count-drivers') as HTMLElement | null;
  const statReadyEl = shell.querySelector('#live-stat-ready');
  const statAttentionEl = shell.querySelector('#live-stat-attention');
  const statVisibleEl = shell.querySelector('#live-stat-visible');
  const previewRowsEl = shell.querySelector('#live-preview-rows');
  const attentionScrollEl = shell.querySelector('#live-attention-scroll');
  const attentionCountEl = shell.querySelector('#live-attention-count');
  const form = shell.querySelector('#rules-form') as HTMLFormElement;

  const webNtfy = shell.querySelector<HTMLFormElement>('#web-ntfy-form');
  const loadWebAlerts = webNtfy && mountWebPhoneAlerts(webNtfy);
  if (activeRulesTab === 'ntfy') void loadWebAlerts?.();

  // Sub-nav switching (all panes stay mounted, toggle is-single-col for full width on non-alert tabs)
  subnav.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-rules-tab]') as HTMLButtonElement | null;
    if (!btn) return;
    const nextTab = btn.dataset.rulesTab as RulesTabId | undefined;
    if (!nextTab) return;
    activeRulesTab = nextTab;
    if (nextTab === 'ntfy') void loadWebAlerts?.();
    subnav.querySelectorAll<HTMLButtonElement>('[data-rules-tab]').forEach((b) => {
      const selected = b.dataset.rulesTab === nextTab;
      b.classList.toggle('is-active', selected);
      b.setAttribute('aria-selected', selected ? 'true' : 'false');
    });
    shell.querySelectorAll<HTMLElement>('.rules-pane').forEach((pane) => {
      pane.classList.toggle('is-active', pane.id === `rules-pane-${nextTab}`);
    });
    layoutEl.classList.toggle('is-single-col', nextTab !== 'alerts');
  });

  if (isTeamWeb() && document.documentElement.dataset.teamAccess === 'readonly') {
    shell.querySelector<HTMLElement>('#rules-pane-drivers')?.setAttribute('inert', '');
  }

  const currentSettings = (): DispatchSettings => state.snapshot?.data.settings ?? s;

  const readLiveAlertState = (): LiveAlertState => {
    const hidden = new Set<string>();
    const rankByCode = new Map<string, number>();
    const colorByCode = new Map<string, AlertColorToken>();
    const rows = Array.from(alertListEl.querySelectorAll<HTMLElement>('[data-alert-row]'));

    rows.forEach((row, idx) => {
      const code = (row.dataset.alertRow ?? '').trim().toLowerCase();
      if (!code) return;
      const canon = canonicalAlertCode(code);
      rankByCode.set(code, idx);
      rankByCode.set(canon, idx);
      const cb = row.querySelector<HTMLInputElement>('[data-alert-code]');
      if (cb && !cb.checked) {
        hidden.add(code);
        hidden.add(canon);
      }
      const chosen = (row.dataset.selectedColor ?? '').trim().toLowerCase() as AlertColorToken;
      if (ALERT_COLOR_TOKENS.includes(chosen)) {
        colorByCode.set(code, chosen);
        colorByCode.set(canon, chosen);
      }
    });

    const totalCount = rows.length || DEFAULT_ALERT_ORDER.length;
    const visibleCount = rows.filter((row) => {
      const cb = row.querySelector<HTMLInputElement>('[data-alert-code]');
      return cb ? cb.checked : true;
    }).length;

    return { hidden, rankByCode, colorByCode, visibleCount, totalCount };
  };

  const getLiveRank = (code: string, live: LiveAlertState): number => {
    const lower = code.trim().toLowerCase();
    const canon = canonicalAlertCode(lower);
    if (live.rankByCode.has(lower)) return live.rankByCode.get(lower)!;
    if (live.rankByCode.has(canon)) return live.rankByCode.get(canon)!;
    return Number.MAX_SAFE_INTEGER;
  };

  const getLiveColor = (issue: RowIssue, live: LiveAlertState): AlertColorToken => {
    const lower = issue.code.trim().toLowerCase();
    const canon = canonicalAlertCode(lower);
    if (live.colorByCode.has(lower)) return live.colorByCode.get(lower)!;
    if (live.colorByCode.has(canon)) return live.colorByCode.get(canon)!;
    return getAlertColor(issue.code, issue.severity, currentSettings());
  };

  const refreshLiveReaction = (): void => {
    const liveSnap = state.snapshot;
    const live = readLiveAlertState();
    const sourceRows: LivePreviewRow[] =
      liveSnap && liveSnap.rows.length > 0
        ? liveSnap.rows.map((row, idx) => ({
            name: row.name || 'Unnamed driver',
            truck: row.truck || 'Unassigned',
            issues: liveSnap.issues[idx] ?? [],
          }))
        : DEMO_PREVIEW_ROWS;

    const evaluated = sourceRows.map((row) => {
      const visibleIssues = row.issues
        .filter((issue) => {
          const lower = issue.code.trim().toLowerCase();
          const canon = canonicalAlertCode(lower);
          return !live.hidden.has(lower) && !live.hidden.has(canon);
        })
        .slice()
        .sort((a, b) => getLiveRank(a.code, live) - getLiveRank(b.code, live));
      return { row, visibleIssues };
    });

    const attentionEntries = evaluated
      .filter((entry) => entry.visibleIssues.length > 0)
      .sort(
        (a, b) =>
          getLiveRank(a.visibleIssues[0].code, live) - getLiveRank(b.visibleIssues[0].code, live)
      );

    const readyCount = evaluated.length - attentionEntries.length;
    const attentionCount = attentionEntries.length;

    if (statReadyEl) statReadyEl.textContent = String(readyCount);
    if (statAttentionEl) statAttentionEl.textContent = String(attentionCount);
    if (statVisibleEl) statVisibleEl.textContent = `${live.visibleCount}/${live.totalCount}`;
    if (alertsTabCountEl) alertsTabCountEl.textContent = `${live.visibleCount}/${live.totalCount}`;
    if (attentionCountEl) attentionCountEl.textContent = String(attentionCount);

    if (previewRowsEl) {
      previewRowsEl.innerHTML = evaluated
        .slice(0, 4)
        .map(({ row, visibleIssues }) => {
          const top = visibleIssues[0];
          const badgeHtml = top
            ? `<span class="badge badge-alert-${getLiveColor(top, live)}">${icon('alert', 11)}<span class="badge-text">${escapeHtml(getAlertShortLabel(top.code))}</span></span>`
            : `<span class="badge badge-mint">${icon('check', 11)}<span class="badge-text">Ready</span></span>`;
          return `
            <div class="live-preview-row">
              <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;">
                <span style="font-size:12.5px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;">${escapeHtml(row.name)}</span>
                <span class="live-truck-chip mono">${escapeHtml(row.truck)}</span>
              </div>
              ${badgeHtml}
            </div>`;
        })
        .join('');
    }

    if (attentionScrollEl) {
      if (attentionEntries.length === 0) {
        attentionScrollEl.innerHTML = `
          <div style="padding:14px 10px;text-align:center;font-size:12px;color:var(--text-muted);">
            All rows clear under current alert rules.
          </div>`;
      } else {
        attentionScrollEl.innerHTML = attentionEntries
          .map(({ row, visibleIssues }) => {
            const top = visibleIssues[0];
            const color = getLiveColor(top, live);
            const extraCount = visibleIssues.length > 1 ? ` +${visibleIssues.length - 1}` : '';
            return `
              <div class="menu-item" style="display:flex;align-items:center;justify-content:space-between;gap:8px;cursor:default;">
                <div style="min-width:0;flex:1;overflow:hidden;">
                  <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                    <span style="font-size:12.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(row.name)}</span>
                    <span class="live-truck-chip mono">${escapeHtml(row.truck)}</span>
                  </div>
                  <div style="font-size:11.5px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:2px;">
                    ${escapeHtml(top.message)}
                  </div>
                </div>
                <span class="badge badge-alert-${color}" style="flex-shrink:0;">
                  <span class="badge-text">${escapeHtml(getAlertShortLabel(top.code))}${escapeHtml(extraCount)}</span>
                </span>
              </div>`;
          })
          .join('');
      }
    }
  };

  const readAlertSettings = () => {
    const cur = currentSettings();
    const knownCodes = new Set<string>(DEFAULT_ALERT_ORDER);
    const preservedHidden = (cur.hidden_issue_codes ?? []).filter(
      (c) => !knownCodes.has(c.trim().toLowerCase())
    );
    const hidden_issue_codes: string[] = [...preservedHidden];
    const alert_severity_order: string[] = [];
    const alert_colors: Record<string, string> = {};
    alertListEl.querySelectorAll<HTMLElement>('[data-alert-row]').forEach((row) => {
      const code = (row.dataset.alertRow ?? '').trim().toLowerCase();
      if (!code) return;
      alert_severity_order.push(code);
      const cb = row.querySelector<HTMLInputElement>('[data-alert-code]');
      if (cb && !cb.checked) {
        hidden_issue_codes.push(code);
      }
      const chosen = (row.dataset.selectedColor ?? '').trim().toLowerCase();
      if (chosen) {
        alert_colors[code] = chosen;
      }
    });
    return { hidden_issue_codes, alert_severity_order, alert_colors };
  };

  const readNtfy = () => {
    const q = (id: string) => shell.querySelector(id) as HTMLInputElement | HTMLSelectElement;
    const enabled = shell.querySelector('#ntfy-enabled') as HTMLInputElement;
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

  const readDriverRules = (): DriverRule[] => {
    const driver_rules: DriverRule[] = [];
    rulesListEl.querySelectorAll<HTMLElement>('[data-driver-rule-card]').forEach((card) => {
      const nameInput = card.querySelector<HTMLInputElement>('[data-rule-name]');
      if (!nameInput) return;
      const driver_name = nameInput.value.trim();
      if (!driver_name) return;
      const allowed_makes = (card.querySelector<HTMLInputElement>('[data-rule-makes]')?.value ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      const prefRaw = (card.querySelector<HTMLInputElement>('[data-rule-pref]')?.value ?? '')
        .trim()
        .toUpperCase();
      const exclude_prefixes = (card.querySelector<HTMLInputElement>('[data-rule-excl]')?.value ?? '')
        .split(',')
        .map((x) => x.trim().toUpperCase())
        .filter(Boolean);
      const priority_rank = Number(card.querySelector<HTMLInputElement>('[data-rule-rank]')?.value ?? 0);
      const exclude_sleeper_on_primary = Boolean(
        card.querySelector<HTMLInputElement>('[data-rule-nosleep]')?.checked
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
    return driver_rules;
  };

  const buildNextSettings = (override?: Partial<DispatchSettings>): DispatchSettings => {
    const cur = currentSettings();
    const prefInput = form.querySelector<HTMLInputElement>('input[name="preferred_priority_tag_or_prefix"]');
    const flagInput = form.querySelector<HTMLInputElement>('input[name="issue_flag_label"]');
    const sleeperCb = form.querySelector<HTMLInputElement>('input[name="priority_requires_sleeper"]');
    return {
      primary_tour_label: cur.primary_tour_label || 'Standard',
      priority_tour_label: cur.priority_tour_label || 'Priority',
      priority_tour_match_regex: cur.priority_tour_match_regex,
      priority_requires_sleeper: sleeperCb ? sleeperCb.checked : Boolean(cur.priority_requires_sleeper),
      preferred_priority_tag_or_prefix: prefInput ? prefInput.value.trim() : cur.preferred_priority_tag_or_prefix,
      sleeper_reserve_count: cur.sleeper_reserve_count,
      issue_flag_label: (flagInput?.value.trim() || cur.issue_flag_label || 'Telematics / ELD'),
      reuse_hour_pairs: cur.reuse_hour_pairs,
      retention_days: cur.retention_days,
      driver_rules: readDriverRules(),
      ...(!isTeamWeb() ? readNtfy() : {}),
      ...readAlertSettings(),
      ...override,
    };
  };

  const saveNow = async (override?: Partial<DispatchSettings>): Promise<boolean> => {
    setAutosavePill(shell, 'Saving...', 'saving');
    const next = buildNextSettings(override);
    const ok = await doUpdateSettings(next, { silent: true });
    if (ok) {
      lastShellSettingsRev = state.snapshot?.data.revision ?? lastShellSettingsRev;
      lastShellPreferencesRev = state.snapshot?.preferences_revision;
      setAutosavePill(shell, 'Saved', 'saved');
    } else {
      setAutosavePill(shell, 'Save failed', 'error');
    }
    return ok;
  };

  const scheduleAutoSave = (delayMs = 250): void => {
    if (autoSaveTimer !== null) {
      window.clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    setAutosavePill(shell, 'Saving...', 'saving');
    if (delayMs <= 0) {
      void saveNow();
      return;
    }
    autoSaveTimer = window.setTimeout(() => {
      autoSaveTimer = null;
      void saveNow();
    }, delayMs);
  };

  const syncDriverRuleCount = (): void => {
    if (!driversTabCountEl) return;
    const count = rulesListEl.querySelectorAll('[data-driver-rule-card]').length;
    driversTabCountEl.textContent = String(count);
    driversTabCountEl.hidden = count === 0;
  };

  // Add/remove driver rule cards
  shell.querySelector('#btn-add-driver-rule')?.addEventListener('click', () => {
    rulesListEl.querySelector('.empty-rule-card')?.remove();
    const tmp = document.createElement('div');
    tmp.innerHTML = driverRuleCardHtml({
      driver_name: '',
      allowed_makes: [],
      preferred_unit: null,
      exclude_prefixes: [],
      exclude_sleeper_on_primary: false,
      priority_rank: 0,
    });
    const card = tmp.firstElementChild as HTMLElement;
    rulesListEl.appendChild(card);
    syncDriverRuleCount();
    card.querySelector<HTMLInputElement>('[data-rule-name]')?.focus();
  });

  rulesListEl.addEventListener('click', (e) => {
    const removeBtn = (e.target as HTMLElement).closest('[data-remove-rule]');
    if (!removeBtn) return;
    removeBtn.closest('[data-driver-rule-card]')?.remove();
    if (rulesListEl.querySelectorAll('[data-driver-rule-card]').length === 0) {
      rulesListEl.innerHTML = `<div class="empty-rule-card" style="color:var(--text-muted);text-align:center;padding:24px;">No custom driver rules configured.</div>`;
    }
    syncDriverRuleCount();
    scheduleAutoSave(0);
  });

  rulesListEl.addEventListener('input', (e) => {
    const target = e.target as HTMLInputElement;
    if (target.type === 'checkbox') return;
    scheduleAutoSave(250);
  });

  rulesListEl.addEventListener('change', (e) => {
    const target = e.target as HTMLInputElement;
    if (target.type === 'checkbox') {
      scheduleAutoSave(0);
    }
  });

  // Dispatch defaults auto-save
  const toursPane = form.querySelector('#rules-pane-tours') as HTMLElement;
  toursPane.addEventListener('input', (e) => {
    const target = e.target as HTMLInputElement;
    if (target.type === 'checkbox') return;
    scheduleAutoSave(250);
  });
  toursPane.addEventListener('change', (e) => {
    const target = e.target as HTMLInputElement;
    if (target.type === 'checkbox') {
      scheduleAutoSave(0);
    }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    scheduleAutoSave(0);
  });

  // Alerts & Colors controls (instant auto-save + live preview)
  const syncAlertRowNumbers = (): void => {
    const rows = Array.from(alertListEl.querySelectorAll<HTMLElement>('[data-alert-row]'));
    rows.forEach((row, idx) => {
      const rankEl = row.querySelector('[data-alert-rank]');
      if (rankEl) rankEl.textContent = `#${idx + 1}`;
      const upBtn = row.querySelector('[data-alert-move="up"]') as HTMLButtonElement | null;
      const downBtn = row.querySelector('[data-alert-move="down"]') as HTMLButtonElement | null;
      if (upBtn) upBtn.disabled = idx === 0;
      if (downBtn) downBtn.disabled = idx === rows.length - 1;
    });
  };

  alertListEl.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const moveBtn = target.closest('[data-alert-move]') as HTMLButtonElement | null;
    if (moveBtn) {
      const row = moveBtn.closest('[data-alert-row]') as HTMLElement | null;
      if (!row) return;
      const dir = moveBtn.dataset.alertMove === 'up' ? 'up' : 'down';
      if (dir === 'up' && row.previousElementSibling) {
        alertListEl.insertBefore(row, row.previousElementSibling);
      } else if (dir === 'down' && row.nextElementSibling) {
        alertListEl.insertBefore(row.nextElementSibling, row);
      }
      syncAlertRowNumbers();
      refreshLiveReaction();
      scheduleAutoSave(0);
      return;
    }
    const swatchBtn = target.closest('[data-alert-swatch]') as HTMLButtonElement | null;
    if (swatchBtn) {
      const row = swatchBtn.closest('[data-alert-row]') as HTMLElement | null;
      const nextColor = swatchBtn.dataset.alertSwatch as AlertColorToken | undefined;
      if (!row || !nextColor) return;
      row.dataset.selectedColor = nextColor;
      row.querySelectorAll<HTMLButtonElement>('[data-alert-swatch]').forEach((b) => {
        const active = b === swatchBtn;
        b.classList.toggle('is-selected', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
        b.innerHTML = active ? SWATCH_CHECK_SVG : '';
      });
      const preview = row.querySelector('[data-alert-preview]') as HTMLElement | null;
      if (preview) {
        preview.className = `badge alert-preview-badge badge-alert-${nextColor}`;
      }
      refreshLiveReaction();
      scheduleAutoSave(0);
      return;
    }
    const labelToggle = target.closest('[data-alert-label-toggle]');
    if (labelToggle) {
      const row = labelToggle.closest('[data-alert-row]') as HTMLElement | null;
      const cb = row?.querySelector<HTMLInputElement>('[data-alert-code]');
      if (cb) {
        cb.checked = !cb.checked;
        row?.classList.toggle('is-hidden', !cb.checked);
        refreshLiveReaction();
        scheduleAutoSave(0);
      }
    }
  });

  alertListEl.addEventListener('change', (e) => {
    const cb = (e.target as HTMLElement).closest('[data-alert-code]') as HTMLInputElement | null;
    if (cb) {
      cb.closest('[data-alert-row]')?.classList.toggle('is-hidden', !cb.checked);
      refreshLiveReaction();
      scheduleAutoSave(0);
    }
  });

  shell.querySelector('#btn-reset-alert-settings')?.addEventListener('click', () => {
    const resetSettings: DispatchSettings = {
      ...currentSettings(),
      hidden_issue_codes: [],
      alert_severity_order: [],
      alert_colors: {},
    };
    alertListEl.innerHTML = alertRowsHtml(resetSettings);
    refreshLiveReaction();
    void saveNow({ hidden_issue_codes: [], alert_severity_order: [], alert_colors: {} });
  });

  // Phone alerts (ntfy) auto-save + test button
  const ntfyCard = shell.querySelector('#ntfy-card');
  ntfyCard?.addEventListener('input', (e) => {
    const target = e.target as HTMLInputElement;
    if (target.type === 'checkbox' || target.tagName === 'SELECT') return;
    scheduleAutoSave(300);
  });
  ntfyCard?.addEventListener('change', (e) => {
    const target = e.target as HTMLElement;
    if ((target as HTMLInputElement).type === 'checkbox' || target.tagName === 'SELECT') {
      scheduleAutoSave(0);
    }
  });
  shell.querySelector('#btn-ntfy-test')?.addEventListener('click', () => {
    const n = readNtfy();
    void doTestNtfy(n.ntfy_server_url, n.ntfy_topic, n.ntfy_priority);
  });

  // Assignment history retention (1 to 3650 days; reducing it prunes data on save).
  shell.querySelector<HTMLInputElement>('#history-retention-days')?.addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const error = shell.querySelector<HTMLElement>('#history-retention-error');
    const raw = input.value.trim();
    const parsed = Number(raw);
    if (!raw || !Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
      input.value = String(lastSavedRetentionDays);
      if (error) error.textContent = 'Enter a whole number from 1 to 3650; the previous value was kept.';
      return;
    }
    const days = parsed;
    if (days === lastSavedRetentionDays) {
      if (error) error.textContent = '';
      return;
    }
    if (days < lastSavedRetentionDays && !window.confirm(
      `Lowering retention from ${lastSavedRetentionDays} to ${days} days will permanently prune older schedule history when saved. Continue?`
    )) {
      input.value = String(lastSavedRetentionDays);
      if (error) error.textContent = 'No change made.';
      return;
    }
    if (error) error.textContent = '';
    const ok = await saveNow({ retention_days: days });
    if (ok) {
      lastSavedRetentionDays = days;
    } else {
      const current = state.snapshot?.data.settings.retention_days ?? lastSavedRetentionDays;
      lastSavedRetentionDays = current;
      input.value = String(current);
      if (error) error.textContent = 'Save failed. The saved value was restored.';
    }
  });

  // Reduce motion toggle
  shell.querySelector('#toggle-reduce-motion')?.addEventListener('change', (e) => {
    toggleReduceMotion((e.target as HTMLInputElement).checked);
  });

  // Updates (delegated because card contents refresh when updateInfo/updateBusy changes)
  shell.querySelector('#rules-updates-card')?.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    if (target.closest('#btn-check-updates')) {
      void doCheckUpdates();
    } else if (target.closest('#btn-install-update')) {
      void doInstallUpdate();
    }
  });

  // Backups
  shell.querySelector('#btn-refresh-backups')?.addEventListener('click', () => void doLoadBackups());
  shell.querySelector('#rules-backups-list')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-restore-backup]') as HTMLElement | null;
    if (!btn) return;
    void doRestoreBackup(btn.dataset.restoreBackup!);
  });

  // Legacy import
  const legacyTextarea = shell.querySelector('#legacy-json-input') as HTMLTextAreaElement;
  shell.querySelector('#legacy-json-file')?.addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    legacyTextarea.value = await file.text();
    showToast(`Loaded ${file.name}`, 'default');
  });
  shell.querySelector('#btn-import-legacy')?.addEventListener('click', async () => {
    if (!legacyTextarea.value.trim()) {
      legacyTextarea.focus();
      return;
    }
    const ok = await doImportLegacyV05(legacyTextarea.value);
    if (ok) legacyTextarea.value = '';
  });

  lastShellSettingsRev = snap.data.revision;
  lastShellPreferencesRev = snap.preferences_revision;
  lastSystemBackupsSig = `${state.backupsLoading}|${state.backups.join('\x01')}`;
  lastSystemUpdateSig = `${state.updateBusy}|${state.updateInfo?.available ?? ''}|${state.updateInfo?.latest_version ?? ''}|${state.appVersion}`;
  refreshLiveReaction();
  return shell;
}

function updateRulesView(shell: HTMLElement): void {
  const snap = state.snapshot;
  if (!snap) return;

  // Sync reduce motion switch if toggled elsewhere
  const rmCb = shell.querySelector('#toggle-reduce-motion') as HTMLInputElement | null;
  if (rmCb && rmCb.checked !== Boolean(state.reduceMotion)) {
    rmCb.checked = Boolean(state.reduceMotion);
  }

  // Update backups list cleanly if changed
  const backupsSig = `${state.backupsLoading}|${state.backups.join('\x01')}`;
  if (backupsSig !== lastSystemBackupsSig) {
    lastSystemBackupsSig = backupsSig;
    const listEl = shell.querySelector('#rules-backups-list');
    if (listEl) listEl.innerHTML = renderBackupsListHtml();
  }

  // Update updates card cleanly if changed
  const updateSig = `${state.updateBusy}|${state.updateInfo?.available ?? ''}|${state.updateInfo?.latest_version ?? ''}|${state.appVersion}`;
  if (updateSig !== lastSystemUpdateSig) {
    lastSystemUpdateSig = updateSig;
    const updCard = shell.querySelector('#rules-updates-card');
    if (updCard) updCard.innerHTML = renderUpdatesSectionHtml();
  }

  // If external reload (backup restore / legacy import / remote sync) bumped revision while not actively editing an input, sync form fields
  const activeTag = document.activeElement?.tagName ?? '';
  const isEditingField =
    activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
  if ((snap.data.revision !== lastShellSettingsRev || snap.preferences_revision !== lastShellPreferencesRev) && !isEditingField) {
    lastShellSettingsRev = snap.data.revision;
    lastShellPreferencesRev = snap.preferences_revision;
    const s = snap.data.settings;
    const alertListEl = shell.querySelector('#alert-config-list');
    if (alertListEl) alertListEl.innerHTML = alertRowsHtml(s);
    const rulesListEl = shell.querySelector('#driver-rules-list');
    if (rulesListEl) {
      rulesListEl.innerHTML =
        s.driver_rules.length === 0
          ? `<div class="empty-rule-card" style="color:var(--text-muted);text-align:center;padding:24px;">No custom driver rules configured.</div>`
          : s.driver_rules.map((r) => driverRuleCardHtml(r)).join('');
    }
    const driversCount = shell.querySelector('#rules-tab-count-drivers') as HTMLElement | null;
    if (driversCount) {
      driversCount.textContent = String(s.driver_rules.length);
      driversCount.hidden = s.driver_rules.length === 0;
    }
    const prefInput = shell.querySelector<HTMLInputElement>('input[name="preferred_priority_tag_or_prefix"]');
    if (prefInput) prefInput.value = s.preferred_priority_tag_or_prefix;
    const flagInput = shell.querySelector<HTMLInputElement>('input[name="issue_flag_label"]');
    if (flagInput) flagInput.value = s.issue_flag_label;
    const sleeperCb = shell.querySelector<HTMLInputElement>('input[name="priority_requires_sleeper"]');
    if (sleeperCb) sleeperCb.checked = Boolean(s.priority_requires_sleeper);
    const ntfyEnabled = shell.querySelector<HTMLInputElement>('#ntfy-enabled');
    if (ntfyEnabled) ntfyEnabled.checked = Boolean(s.ntfy_enabled);
    const ntfyTopic = shell.querySelector<HTMLInputElement>('#ntfy-topic');
    if (ntfyTopic) ntfyTopic.value = s.ntfy_topic ?? '';
    const ntfyLead = shell.querySelector<HTMLInputElement>('#ntfy-lead');
    if (ntfyLead) ntfyLead.value = String(s.ntfy_lead_minutes ?? 0);
    const ntfyTz = shell.querySelector<HTMLSelectElement>('#ntfy-timezone');
    if (ntfyTz) ntfyTz.value = (s.ntfy_timezone ?? '').trim() || 'America/Chicago';
    const ntfyPrio = shell.querySelector<HTMLSelectElement>('#ntfy-priority');
    if (ntfyPrio) ntfyPrio.value = String([3, 4, 5].includes(Number(s.ntfy_priority)) ? Number(s.ntfy_priority) : 5);
    const ntfyServer = shell.querySelector<HTMLInputElement>('#ntfy-server');
    if (ntfyServer) ntfyServer.value = s.ntfy_server_url || 'https://ntfy.sh';
    const retentionInput = shell.querySelector<HTMLInputElement>('#history-retention-days');
    if (retentionInput) {
      retentionInput.value = String(s.retention_days);
      lastSavedRetentionDays = s.retention_days;
    }
  }

  // Update subtitle text in Live Board Reaction if row count changed
  const subEl = shell.querySelector('#live-reaction-subtitle');
  if (subEl) {
    const nextSub = snap.rows.length > 0 ? 'Previewing current board live.' : 'Demo preview updating live as you edit.';
    if (subEl.textContent !== nextSub) subEl.textContent = nextSub;
  }
  const headEl = shell.querySelector('#live-preview-rows-heading');
  if (headEl) {
    const nextHead = snap.rows.length > 0 ? 'Board rows' : 'Sample rows';
    if (headEl.textContent !== nextHead) headEl.textContent = nextHead;
  }
}

export function renderRulesView(container: HTMLElement): void {
  const snap = state.snapshot;
  if (!snap) {
    if (!container.querySelector('[data-rules-shell="1"]')) {
      container.innerHTML = `<div class="panel"><div class="empty-state"><p class="empty-desc">Loading rules...</p></div></div>`;
    }
    return;
  }

  let shell = container.querySelector('[data-rules-shell="1"]') as HTMLElement | null;
  if (!shell) {
    shell = mountRulesShell(container);
    shell.querySelector('#rules-team-sync')?.addEventListener('click', () =>
      window.dispatchEvent(new Event('yardshift:open-team')),
    );
    return;
  }
  updateRulesView(shell);
}
