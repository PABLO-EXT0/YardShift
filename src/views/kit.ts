// Small shared pieces of the cleaned-up look.
import { closeOverlay, mountOverlay } from '../components/modals';
import { icon, type IconName } from '../icons';
import { escapeHtml as esc, rankEligibleSpares, state } from '../state/store';
import type { AssignmentRow, BoardSnapshot, RowIssue, Truck } from '../types';

export const phone = (): boolean => window.innerWidth < 760;
export const btn = (act: string, text: string, ic?: IconName, cls = ''): string => `<button type="button" class="btn ${cls}" data-act="${esc(act)}">${ic ? icon(ic, 18) : ''}<span>${text}</span></button>`;
export const sw = (name: string, on: boolean, label: string, hint = ''): string => `<label class="sw"><span>${label}${hint ? `<small>${hint}</small>` : ''}</span><b>${on ? 'On' : 'Off'}</b><input type="checkbox" name="${esc(name)}"${on ? ' checked' : ''}><i></i></label>`;
export const field = (label: string, control: string, hint = ''): string => `<label class="field"><span>${label}</span>${control}${hint ? `<small>${hint}</small>` : ''}</label>`;
export const cab = (t: Truck): string => `${t.make || 'Truck'}, ${t.is_sleeper ? 'sleeper' : 'day cab'}`;
export const first = (name: string): string => name.split(' ')[0] || 'this driver';

/** One kind of window for every form. */
export function sheet(title: string, sub: string, body: string, foot: string, on: (root: HTMLElement) => void): void {
  mountOverlay(`<div class="modal-backdrop"><form class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="modal-header"><div><h2 class="modal-title">${esc(title)}</h2>${sub ? `<p class="modal-subtitle">${sub}</p>` : ''}</div><button type="button" class="btn" data-close-modal>Close</button></div><div class="modal-body">${body}</div>${foot ? `<div class="modal-footer">${foot}</div>` : ''}</form></div>`, (host) => {
    const root = host.querySelector<HTMLElement>('.modal-backdrop')!; // listeners go with the window, the host stays
    root.addEventListener('click', (e) => { if (e.target === e.currentTarget) closeOverlay(); });
    root.querySelectorAll('[data-close-modal]').forEach((b) => b.addEventListener('click', closeOverlay));
    root.addEventListener('change', (e) => { const i = e.target as HTMLInputElement; if (i.closest('.sw')) i.parentElement!.querySelector('b')!.textContent = i.checked ? 'On' : 'Off'; });
    on(root);
  });
}
export const act = (root: Element, run: (name: string, arg: string, el: HTMLElement) => void): void => root.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-act]'); if (!b || b.disabled) return;
  const [n, ...a] = b.dataset.act!.split(':'); run(n, a.join(':'), b);
});

/** The problem in plain words. */
export function plain(i: RowIssue, r: AssignmentRow): string {
  const note = i.message.split('•')[1]?.trim();
  switch (i.code) {
    case 'truck_unavailable': return `${i.message.split('•')[0].trim()}${note ? `: ${note}` : ''}`;
    case 'unassigned': return 'No truck';
    case 'sleeper_required': return 'Needs a sleeper';
    case 'flagged_unit': return 'Tell driver: logbook';
    case 'duplicate_outside_window': case 'duplicate_truck': return `${r.truck} is given out twice`;
    case 'rule_day_cab_only': return 'Takes day cabs only';
    case 'rule_disallowed_make': return 'Doesn’t drive this make';
    case 'sleeper_reserve_low': return 'Few sleepers left';
    default: return i.message;
  }
}
export const needs = (snap: BoardSnapshot, i: number): boolean => (snap.issues[i] ?? []).some((x) => x.severity === 'Error' || x.code === 'unassigned');

export interface Choice { id: string; truck: Truck; fits: boolean; why: string }
/** Free trucks for a driver, best one first. */
export function choices(snap: BoardSnapshot, row: AssignmentRow): Choice[] {
  const rules = snap.data.settings.driver_rules;
  const usual = (id: string): string => { const d = rules.find((x) => x.preferred_unit === id && x.driver_name !== row.name)?.driver_name; return d && snap.rows.some((r) => r.name === d && r.truck !== id) ? d : ''; };
  return rankEligibleSpares(snap, row).map((x) => {
    const who = usual(x.id), h = x.hint;
    const why = !x.eligible ? (h.includes('sleeper') ? 'No bed' : h.includes('Make') ? 'Not a make they drive' : h.includes('excluded') ? 'Not for this driver' : h) : h.includes('Preferred') ? `${first(row.name)}’s usual truck` : who ? `${who} usually has it` : x.truck.flagged ? 'Logbook device needs a look' : x.truck.is_sleeper && !row.priority_tour ? 'Sleeper, better kept free' : 'Free and ready';
    return { id: x.id, truck: x.truck, fits: x.eligible, why, n: (x.eligible ? 0 : 100) + (who ? 5 : 0) + (x.truck.is_sleeper && !row.priority_tour ? 8 : 0) + (x.truck.flagged ? 3 : 0) - (h.includes('Preferred') ? 20 : 0) };
  }).sort((a, b) => a.n - b.n || a.id.localeCompare(b.id));
}
/** Read-only accounts can look but not change. */
export const canEdit = (): boolean => document.documentElement.dataset.teamAccess !== 'readonly';
/** Only the owner may change how long days are kept, or load starting data. */
export const isOwner = (): boolean => document.documentElement.dataset.teamAccess === 'owner';
export { esc, icon, state };
