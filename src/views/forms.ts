// Every form in the app: driver, sheet, truck, driver rule.
import { closeOverlay } from '../components/modals';
import { doAddRow, doDeleteRow, doDeleteTruck, doPasteSheet, doReorderRow, doUpdateRow, doUpdateSettings, doUpsertTruck, matchesPriorityRegex, state } from '../state/store';
import type { DriverRule, PasteMode, Truck, TruckStatus } from '../types';
import { act, btn, canEdit, esc, field, first, sheet, sw } from './kit';

const val = (root: Element, n: string): string => root.querySelector<HTMLInputElement>(`[name="${n}"]`)?.value.trim() ?? '';
const on = (root: Element, n: string): boolean => Boolean(root.querySelector<HTMLInputElement>(`[name="${n}"]`)?.checked);
const input = (n: string, v: string, x = ''): string => `<input class="input" name="${n}" value="${esc(v)}" autocomplete="off" ${x}>`;
const time = (v: string): string => { const m = v.match(/^(\d{1,2})[:. ]?(\d{2})?$/); return m && +m[1] < 24 && +(m[2] ?? 0) < 60 ? `${m[1].padStart(2, '0')}:${m[2] ?? '00'}` : ''; };
const submit = (root: HTMLElement, run: () => void): void => root.querySelector('form')!.addEventListener('submit', (e) => { e.preventDefault(); run(); });
const wrong = (root: HTMLElement, n: string, text: string): void => { const i = root.querySelector<HTMLInputElement>(`[name="${n}"]`)!; i.parentElement!.querySelector('.err')?.remove(); i.insertAdjacentHTML('afterend', `<small class="err">${text}</small>`); i.focus(); };

export function driverForm(i: number | null, done?: (index: number) => void): void {
  const snap = state.snapshot; if (!snap || !canEdit()) return;
  const r = i === null ? undefined : snap.rows[i], n = snap.rows.length;
  const names = [...new Set([...(snap.data.driver_names ?? []), ...snap.data.settings.driver_rules.map((d) => d.driver_name), ...Object.values(snap.data.days).flatMap((d) => d.rows.map((x) => x.name))])].sort();
  sheet(r ? r.name : 'Add driver', r ? `Truck ${r.truck || 'not chosen yet'}` : 'You choose the truck right after this.', `
    ${field('Driver name', input('name', r?.name ?? '', 'list="names" placeholder="First and last name"') + `<datalist id="names">${names.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>`)}
    <div class="two">${field('Time', input('time', r?.time ?? '', 'placeholder="06:00" inputmode="numeric"'))}${field('Route', input('route', r?.route ?? '', 'placeholder="Route A1"'), 'A route with Solo 2 in it gets a sleeper.')}</div>
    ${r ? `<div class="sws">${sw('here', Boolean(r.alert_muted), 'Arrived', 'Stops the phone alert for this driver')}${sw('locked', r.locked, 'Lock this truck', 'So nobody changes it by accident')}</div>
    <div class="rowb">${btn('up', 'Move up', 'arrowUp')}${btn('down', 'Move down', 'arrowDown')}${btn('del', 'Remove driver', 'trash', 'red')}</div>` : ''}`,
    `<button type="submit" class="btn go">${r ? 'Save' : 'Add driver'}</button>`, (root) => {
      act(root, (a) => { if (a === 'del') { closeOverlay(); void doDeleteRow(i!); } else { const to = i! + (a === 'up' ? -1 : 1); if (to >= 0 && to < n) { closeOverlay(); void doReorderRow(i!, to); } } });
      if (!r) root.querySelector<HTMLInputElement>('[name=name]')!.focus();
      submit(root, () => void (async () => {
        const name = val(root, 'name'), t = time(val(root, 'time')), route = val(root, 'route');
        if (!name) return wrong(root, 'name', 'Write the driver’s name.'); if (!t) return wrong(root, 'time', 'Write a time such as 06:00.');
        const patch = { name, time: t, route, priority_tour: matchesPriorityRegex(route, snap.data.settings.priority_tour_match_regex) };
        if (r) { if (await doUpdateRow(i!, { ...patch, locked: on(root, 'locked'), alert_muted: on(root, 'here') })) closeOverlay(); }
        else { let at = snap.rows.findIndex((x) => x.time > t); if (at < 0) at = n; if (await doAddRow({ ...patch, truck: '' }, at)) { closeOverlay(); done?.(at); } }
      })());
    });
}

const kindOf = (text: string): { mode: PasteMode; n: number; trucks: number } => {
  const rows = text.split(/\r?\n/).map((l) => l.split('\t').map((c) => c.trim())).filter((c) => c.some(Boolean));
  if (rows.some((c) => c.length > 2)) return { mode: 'table', n: rows.length, trucks: rows.filter((c) => c[1]).length };
  return rows.every((c) => /^[A-Z-]*\d+$/i.test(c[0])) ? { mode: 'trucks', n: rows.length, trucks: rows.length } : { mode: 'names', n: rows.length, trucks: 0 };
};
export function pasteForm(): void {
  if (!canEdit()) return;
  const today = state.snapshot!.rows.length;
  sheet('Paste sheet', 'Copy the driver list in your spreadsheet, then paste it here.', `<textarea class="input" name="text" rows="9" aria-label="Driver list" placeholder="Name, truck, time, cycle and route, copied from your spreadsheet"></textarea><p class="say" role="status"></p>`,
    '<button type="submit" class="btn go" disabled>Use this list</button>', (root) => {
      const t = root.querySelector('textarea')!, say = root.querySelector('.say')!, go = root.querySelector<HTMLButtonElement>('.go')!;
      const look = (): void => { const k = kindOf(t.value); go.disabled = !k.n; say.textContent = !k.n ? '' : k.mode === 'trucks' ? `${k.n} truck numbers. They go to the drivers in order.` : `${k.n} drivers${k.trucks ? `, ${k.trucks} with a truck` : ''}.${today ? ` They replace the ${today} drivers on this day. You can undo it.` : ''}`; };
      t.addEventListener('input', look); t.focus();
      submit(root, () => void (async () => { if (await doPasteSheet(kindOf(t.value).mode, t.value)) closeOverlay(); })());
    });
}

const WORD: Record<TruckStatus, string> = { Active: 'Active', OnHold: 'On hold', Down: 'Down' };
export function truckForm(t?: Truck): void {
  if (!canEdit()) return;
  sheet(t ? `Truck ${t.id}` : 'Add truck', t ? `${esc(t.make)}, ${t.is_sleeper ? 'sleeper' : 'day cab'}` : '', `
    ${t ? '' : `<div class="two">${field('Truck number', input('id', '', 'placeholder="125"'))}${field('Make', input('make', '', 'placeholder="Kenworth"'))}</div>`}
    <fieldset class="seg"><legend>Status</legend>${(['Active', 'OnHold', 'Down'] as TruckStatus[]).map((s) => `<label class="s-${s}"><input type="radio" name="status" value="${s}"${(t?.status ?? 'Active') === s ? ' checked' : ''}><span>${WORD[s]}</span></label>`).join('')}</fieldset>
    ${field('Note', input('note', t?.note ?? '', 'placeholder="Coolant leak"'))}
    ${t ? `<input type="hidden" name="make" value="${esc(t.make)}">` : ''}
    <div class="sws">${sw('is_sleeper', Boolean(t?.is_sleeper), 'Sleeper')}${sw('flagged', Boolean(t?.flagged), 'Logbook device needs a look', 'Reminds you to tell the driver')}${sw('pin', Boolean(t?.pinned_status), 'Keep this status', 'A pasted issue list won’t change it')}</div>
    ${t ? `<div class="rowb">${btn('del', 'Remove truck', 'trash', 'red')}</div>` : ''}`, `<button type="submit" class="btn go">${t ? 'Save' : 'Add truck'}</button>`, (root) => {
      act(root, () => { closeOverlay(); void doDeleteTruck(t!.id); });
      if (!t) root.querySelector<HTMLInputElement>('[name=id]')!.focus();
      submit(root, () => void (async () => {
        const id = (t?.id ?? val(root, 'id')).toUpperCase(); if (!id) return wrong(root, 'id', 'Write the truck number.');
        if (!t && state.snapshot!.data.fleet[id]) return wrong(root, 'id', `${id} is already in the fleet.`);
        if (await doUpsertTruck({ id, make: val(root, 'make'), is_sleeper: on(root, 'is_sleeper'), tags: t?.tags ?? [], status: root.querySelector<HTMLInputElement>('[name=status]:checked')!.value as TruckStatus, flagged: on(root, 'flagged'), note: val(root, 'note'), pinned_status: on(root, 'pin'), updated_rev: t?.updated_rev ?? 0 })) closeOverlay();
      })());
    });
}

export const saveRules = (driver_rules: DriverRule[]): Promise<boolean> => doUpdateSettings({ ...state.snapshot!.data.settings, driver_rules });
export function ruleForm(i: number | null): void {
  if (!canEdit()) return;
  const s = state.snapshot!.data, rules = s.settings.driver_rules, r = i === null ? undefined : rules[i];
  const makes = [...new Set(Object.values(s.fleet).map((t) => t.make).filter(Boolean))].sort();
  sheet(r ? r.driver_name : 'Add driver rule', '', `
    ${r ? '' : field('Driver name', input('name', '', 'placeholder="First and last name"'))}
    ${field('Usual truck', input('pref', r?.preferred_unit ?? '', 'placeholder="Leave empty for any truck"'), 'This truck is offered first.')}
    <fieldset class="ticks"><legend>Drives only these makes</legend>${makes.map((m) => `<label><input type="checkbox" name="mk" value="${esc(m)}"${r?.allowed_makes.includes(m) ? ' checked' : ''}><span>${esc(m)}</span></label>`).join('')}<small>Tick none if any make is fine.</small></fieldset>
    ${field('Never give trucks that start with', input('excl', r?.exclude_prefixes.join(', ') ?? '', 'placeholder="For example 32, 52"'))}
    <div class="sws">${sw('bed', Boolean(r?.exclude_sleeper_on_primary), 'Day cabs only on normal routes')}</div>
    ${r ? `<div class="rowb">${btn('del', 'Remove rule', 'trash', 'red')}</div>` : ''}`, '<button type="submit" class="btn go">Save</button>', (root) => {
      act(root, () => void (async () => { if (await saveRules(rules.filter((_, k) => k !== i))) closeOverlay(); })());
      submit(root, () => void (async () => {
        const name = r?.driver_name ?? val(root, 'name'); if (!name) return wrong(root, 'name', 'Write the driver’s name.');
        const next: DriverRule = { driver_name: name, preferred_unit: val(root, 'pref').toUpperCase() || null, allowed_makes: [...root.querySelectorAll<HTMLInputElement>('[name=mk]:checked')].map((x) => x.value), exclude_prefixes: val(root, 'excl').split(/[, ]+/).filter(Boolean), exclude_sleeper_on_primary: on(root, 'bed'), priority_rank: r?.priority_rank ?? rules.length + 1 };
        if (await saveRules(r ? rules.map((x, k) => (k === i ? next : x)) : [...rules, next])) closeOverlay();
      })());
    });
}
export const ruleText = (r: DriverRule): string => [r.preferred_unit && `Usually drives ${r.preferred_unit}`, r.allowed_makes.length && `Drives only ${r.allowed_makes.join(' or ')}`, r.exclude_sleeper_on_primary && 'Day cabs only on normal routes', r.exclude_prefixes.length && `Never a truck that starts with ${r.exclude_prefixes.join(' or ')}`].filter(Boolean).join('. ') || `No rule for ${first(r.driver_name)} yet`;
