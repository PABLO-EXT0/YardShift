// Rules: the same five parts, without colors, ranks and live previews.
import { doLoadBackups, doTestNtfy, doUpdateSettings, state, toggleReduceMotion } from '../state/store';
import { openBrowserTeam } from '../components/team-web';
import { mountWebPhoneAlerts, webPhoneAlertsHtml } from '../components/web-phone-alerts';
import { isTeamWeb } from '../team-web-api';
import { doImportLegacyV05 } from '../state/store';
import type { DispatchSettings } from '../types';
import { act, btn, canEdit, esc, field, isOwner, sw } from './kit';
import { ruleForm, ruleText } from './forms';

const TABS = [['alerts', 'Alerts'], ['tours', 'Dispatch'], ['drivers', 'Driver rules'], ['ntfy', 'Phone alerts'], ['system', 'Workspace']] as const;
let tab: (typeof TABS)[number][0] = 'alerts', last = '';
const WARN: Array<[string, string]> = [['truck_unavailable', 'The truck is down or on hold'], ['unassigned', 'A driver has no truck'], ['duplicate_truck', 'One truck is given out twice'], ['duplicate_carryover', 'The truck is still out from yesterday'], ['sleeper_required', 'A Solo 2 driver has no sleeper'], ['unknown_truck', 'The truck isn’t in the fleet'], ['rule_disallowed_make', 'The driver doesn’t drive this make'], ['rule_excluded_prefix', 'The driver shouldn’t get this truck'], ['rule_day_cab_only', 'A day cab driver got a sleeper'], ['sleeper_reserve_low', 'Few sleepers are left'], ['flagged_unit', 'The logbook device needs a look'], ['preferred_unit_conflict', 'It’s another driver’s usual truck'], ['duplicate_reuse_ok', 'The truck goes out twice in one day']];
const save = (p: Partial<DispatchSettings>): void => void doUpdateSettings({ ...state.snapshot!.data.settings, ...p });

function pane(): string {
  const s = state.snapshot!.data.settings, hide = new Set(s.hidden_issue_codes ?? []);
  if (tab === 'alerts') return `<h2>Warn me when</h2><p class="lead">These are your own settings. Other people keep theirs.</p><div class="sws c2">${WARN.map(([c, t]) => sw('w:' + c, !hide.has(c), t)).join('')}</div>`;
  if (tab === 'tours') return `<h2>How trucks are chosen</h2><div class="sws">${sw('sleeper', s.priority_requires_sleeper, 'Solo 2 routes need a sleeper')}${sw('twice', s.reuse_hour_pairs.length > 0, 'A truck from a 4 AM route can go out again', 'At 19:00, 21:00 or 23:00 the same day')}<div class="sw"><span>Sleepers to keep free<small>${state.snapshot!.spare_sleepers} free now</small></span><div class="step">${btn('less', '−')}<b>${s.sleeper_reserve_count}</b>${btn('plus', '+')}</div></div></div><div class="two">${field('For Solo 2, first try trucks that start with', `<input class="input" name="prefix" value="${esc(s.preferred_priority_tag_or_prefix)}" placeholder="Leave empty for any sleeper">`)}</div>`;
  if (tab === 'drivers') return `<div class="h"><h2>Driver rules</h2>${canEdit() ? btn('rule', 'Add driver rule', 'plus', 'go') : ''}</div><p class="lead">The whole team shares these.</p><div class="sws">${s.driver_rules.map((r, i) => `<div class="sw"><span>${esc(r.driver_name)}<small>${esc(ruleText(r))}</small></span>${canEdit() ? btn('rule:' + i, 'Edit') : ''}</div>`).join('') || '<p class="none">No driver rules yet.</p>'}</div>`;
  if (tab === 'ntfy' && isTeamWeb()) return webPhoneAlertsHtml();
  if (tab === 'ntfy') return `<h2>Phone alerts</h2><p class="lead">Your phone rings when a driver is due. It uses the free ntfy app.</p><div class="sws">${sw('ntfy', Boolean(s.ntfy_enabled), 'Alerts on my phone', 'Without driver names, trucks or routes')}</div><div class="two">${field('Your topic in ntfy', `<input class="input" name="topic" value="${esc(s.ntfy_topic ?? '')}" placeholder="A long name only you know">`)}${field('Minutes before the driver is due', `<input class="input" name="lead" type="number" min="0" max="60" value="${s.ntfy_lead_minutes ?? 0}">`)}</div><div>${btn('test', 'Send a test alert', 'bell')}</div>`;
  return `<h2>Workspace</h2><div class="sws"><div class="sw"><span>Team<small>Who can sign in, and what changed lately</small></span>${btn('team', 'Open team')}</div><div class="sw"><span>Keep past days<small>For truck history</small></span><select class="input" name="days"${isTeamWeb() && !isOwner() ? ' disabled' : ''}>${[...new Set([14, 30, 90, 365, s.retention_days])].sort((a, b) => a - b).map((d) => `<option value="${d}"${s.retention_days === d ? ' selected' : ''}>${d === 365 ? '1 year' : `${d} days`}</option>`).join('')}</select></div>${sw('calm', state.reduceMotion, 'Less movement')}${isTeamWeb() ? '' : `<div class="sw"><span>Saved copies<small>${state.backups.length ? esc(state.backups[0]) : 'None yet. One is made before every big change.'}</small></span></div>`}</div>${isTeamWeb() && isOwner() ? `<h2>Import starting data</h2><p class="lead">Only for an empty team. Choose a YardShift fleet file.</p><div><input type="file" name="import" accept=".json,application/json"></div>` : ''}`;
}

export function renderRulesView(box: HTMLElement): void {
  if (!state.snapshot) return;
  let root = box.querySelector<HTMLElement>('.rules');
  if (!root) {
    last = ''; box.innerHTML = `<div class="rules page"><div class="head"><h1>Rules</h1></div><div class="tabs big" role="tablist"></div><section class="panel pane"></section></div>`; root = box.querySelector<HTMLElement>('.rules')!;
    act(root, (a, x) => {
      const s = state.snapshot!.data.settings;
      if (a === 'tab') { tab = x as typeof tab; if (tab === 'system') void doLoadBackups(); renderRulesView(box); } else if (a === 'rule') ruleForm(x === '' ? null : Number(x)); else if (a === 'less' || a === 'plus') save({ sleeper_reserve_count: Math.max(0, s.sleeper_reserve_count + (a === 'plus' ? 1 : -1)) }); else if (a === 'team') openBrowserTeam(); else if (a === 'test') void doTestNtfy('', s.ntfy_topic ?? '', 3);
    });
    root.addEventListener('change', (e) => {
      const i = e.target as HTMLInputElement, s = state.snapshot!.data.settings;
      if (i.name.startsWith('w:')) { const h = new Set(s.hidden_issue_codes ?? []); if (i.checked) h.delete(i.name.slice(2)); else h.add(i.name.slice(2)); save({ hidden_issue_codes: [...h] }); }
      if (i.name === 'sleeper') save({ priority_requires_sleeper: i.checked }); if (i.name === 'twice') save({ reuse_hour_pairs: i.checked ? [[4, 19], [4, 21], [4, 23]] : [] });
      if (i.name === 'prefix') save({ preferred_priority_tag_or_prefix: i.value.trim() }); if (i.name === 'ntfy') save({ ntfy_enabled: i.checked }); if (i.name === 'topic') save({ ntfy_topic: i.value.trim() }); if (i.name === 'lead') save({ ntfy_lead_minutes: Number(i.value) }); if (i.name === 'days') save({ retention_days: Number(i.value) });
      if (i.name === 'import') { const file = i.files?.[0]; if (file) void file.text().then((text) => doImportLegacyV05(text)); i.value = ''; }
      if (i.name === 'calm') { toggleReduceMotion(i.checked); renderRulesView(box); }
    });
  }
  root.querySelector('.tabs')!.innerHTML = TABS.map(([k, t]) => `<button type="button" role="tab" data-act="tab:${k}" aria-selected="${tab === k}">${t}</button>`).join('');
  const el = root.querySelector<HTMLElement>('.pane')!;
  const html = pane(); if (html !== last) {
    el.innerHTML = last = html;
    const alerts = el.querySelector<HTMLFormElement>('#web-ntfy-form'); if (alerts) void mountWebPhoneAlerts(alerts)();
  }
}
