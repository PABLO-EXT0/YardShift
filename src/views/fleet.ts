// Fleet: the trucks, those off the road first.
import { openBulkPasteTrucksModal, openImportIssuesModal } from '../components/modals';
import { setFleetSearch, state } from '../state/store';
import type { Truck } from '../types';
import { act, btn, canEdit, esc, icon } from './kit';
import { truckForm } from './forms';
import { renderTruckHistoryView } from './truck-history';

let history = false, show: 'all' | 'off' | 'flag' = 'all', last = '';
const WORD = { Active: 'Active', OnHold: 'On hold', Down: 'Down' };
const line = (t: Truck, who: string): string => `<div class="row f ${t.status}" role="listitem"><b class="id">${esc(t.id)}</b><span>${esc(t.make)}</span><span class="cab">${t.is_sleeper ? 'Sleeper' : 'Day cab'}</span><span class="st ${t.status === 'Active' ? '' : 'bad'}">${icon(t.status === 'Active' ? 'check' : 'alert', 18)}<span>${WORD[t.status]}${t.note && t.status !== 'Active' ? `: ${esc(t.note)}` : ''}</span></span><span class="wh">${esc(who)}</span><span class="nt">${[t.flagged && 'Logbook device needs a look', t.pinned_status && 'Status kept'].filter(Boolean).join(', ')}</span>${canEdit() ? `<button type="button" class="btn quiet ed" data-act="edit:${esc(t.id)}">Edit</button>` : '<span></span>'}</div>`;

export function renderFleetView(box: HTMLElement): void {
  const snap = state.snapshot; if (!snap) return;
  if (history) { if (!box.querySelector('[data-truck-history-shell]')) renderTruckHistoryView(box, () => { history = false; box.innerHTML = ''; renderFleetView(box); }); return; }
  let root = box.querySelector<HTMLElement>('.fleet');
  if (!root) {
    last = ''; box.innerHTML = `<div class="fleet page"><div class="head"><h1>Fleet</h1><p class="need"></p><div class="acts">${btn('history', 'Truck history', 'backup')}${canEdit() ? btn('issues', 'Paste issue list', 'upload') + btn('trucks', 'Paste trucks', 'paste') + btn('add', 'Add truck', 'plus', 'go') : ''}</div></div>
      <section class="panel list"><div class="toolbar"><div class="search">${icon('search', 18)}<input class="input" id="fleet-search-input" type="search" placeholder="Find a truck, make or note" aria-label="Find a truck"></div><div class="tabs" role="group" aria-label="Show"></div></div><div class="cols f" aria-hidden="true"><span>Truck</span><span>Make</span><span>Cab</span><span>Status</span><span>Driver</span><span>Reminder</span><span></span></div><div class="rows" role="list"></div></section></div>`;
    root = box.querySelector<HTMLElement>('.fleet')!;
    root.querySelector('input')!.addEventListener('input', (e) => setFleetSearch((e.target as HTMLInputElement).value));
    act(root, (a, x) => { if (a === 'show') { show = x as typeof show; renderFleetView(box); } else if (a === 'history') { history = true; box.innerHTML = ''; renderFleetView(box); } else if (a === 'issues') openImportIssuesModal(); else if (a === 'trucks') openBulkPasteTrucksModal(); else if (a === 'add') truckForm(); else truckForm(state.snapshot!.data.fleet[x]); });
  }
  const all = Object.values(snap.data.fleet), off = all.filter((t) => t.status !== 'Active'), flag = all.filter((t) => t.flagged), q = state.fleetSearch.trim().toLowerCase();
  const inp = root.querySelector('input')!; if (document.activeElement !== inp) inp.value = state.fleetSearch;
  root.querySelector('.need')!.innerHTML = `<span>${all.length} trucks, ${snap.spares.length} spare</span>${off.length ? `<b class="bad">${off.length} off the road</b>` : ''}`;
  root.querySelector('.tabs')!.innerHTML = ([['all', 'All trucks'], ['off', `Off the road ${off.length}`], ['flag', `Logbook ${flag.length}`]] as const).map(([k, t]) => `<button type="button" data-act="show:${k}" aria-pressed="${show === k}">${t}</button>`).join('');
  const who = (id: string): string => snap.rows.filter((r) => r.truck === id).map((r) => r.name).join(', ');
  const list = (show === 'off' ? off : show === 'flag' ? flag : all).filter((t) => !q || `${t.id} ${t.make} ${t.note} ${t.is_sleeper ? 'sleeper' : 'day cab'} ${who(t.id)}`.toLowerCase().includes(q)).sort((a, b) => Number(a.status === 'Active') - Number(b.status === 'Active') || a.id.localeCompare(b.id));
  const html = list.map((t) => line(t, who(t.id))).join('') || '<div class="empty"><h2>No trucks found</h2></div>';
  if (html !== last) { const el = root.querySelector('.rows')!, y = el.scrollTop; el.innerHTML = last = html; el.scrollTop = y; }
}
