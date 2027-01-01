// Assignments: drivers on the left, spare trucks on the right, as before.
// One way to change a truck: press it, and the spare list becomes the choice.
import { fixTrucks } from '../api';
import { isTeamWeb } from '../team-web-api';
import { closeOverlay, openConfirmExceptionModal } from '../components/modals';
import { doCopySpares, doCopyTrucks, doSwapOrReplace, doUndo, doUpdateRow, formatDateHeading, getCarryoverDateLabel, isEmptyYard, runFix, state } from '../state/store';
import { act, btn, cab, canEdit, choices, esc, first, icon, needs, phone, plain, sheet, type Choice } from './kit';
import { driverForm, pasteForm, truckForm } from './forms';

let only = false, pick: number | null = null, more = false, swap = false, day = '', lastRows = '', lastSide = '', was = new Map<string, string>();

const TOOLS = (): string => `<div class="search">${icon('search', 18)}<input class="input" id="board-search-input" type="search" placeholder="Find a driver or truck" aria-label="Find a driver or truck"></div>
  ${canEdit() ? btn('undo', 'Undo', 'undo', 'quiet') : ''}<span class="gap"></span>${canEdit() ? btn('add', 'Add driver', 'plus') + btn('paste', 'Paste sheet', 'paste') : ''}${btn('spares', 'Spares', 'truck', 'ph')}${btn('copy', 'Copy trucks', 'copy')}`;

export function destroyBoardView(): void { pick = null; only = false; lastRows = lastSide = ''; }
export function syncBoardReducedMotion(): void { /* nothing to stop */ }

export function renderBoardView(box: HTMLElement): void {
  const snap = state.snapshot; if (!snap) return;
  if (isEmptyYard(snap)) { box.innerHTML = `<div class="empty"><h1>Start with your trucks</h1><p>${canEdit() ? 'Add your trucks first. After that you paste the driver list and YardShift helps you choose.' : 'Nothing has been added yet.'}</p>${canEdit() ? btn('truck', 'Add truck', 'plus', 'go') : ''}</div>`; act(box.firstElementChild!, () => truckForm()); return; }
  let root = box.querySelector<HTMLElement>('.board');
  if (!root) {
    box.innerHTML = `<div class="board page"><div class="head"><h1></h1><p class="need"></p><button type="button" class="btn quiet" data-act="only"></button>${btn('fix', '', 'spark', 'go')}</div>
      <div class="grid"><section class="panel list"><div class="toolbar">${TOOLS()}</div><div class="cols" aria-hidden="true"><span>#</span><span>Driver</span><span>Truck</span><span>Time</span><span>Route</span><span>Status</span><span></span></div><div class="rows" id="board-list" role="list"></div></section><aside class="panel side"></aside></div></div>`;
    root = box.querySelector<HTMLElement>('.board')!; lastRows = lastSide = '';
    act(root, run);
    root.querySelector('#board-search-input')!.addEventListener('input', (e) => { state.search = (e.target as HTMLInputElement).value; draw(); });
  }
  draw();
}

function draw(): void {
  const root = document.querySelector<HTMLElement>('.board'), snap = state.snapshot; if (!root || !snap) return;
  const $ = (s: string): HTMLElement => root.querySelector<HTMLElement>(s)!;
  if (day !== snap.date) { day = snap.date; pick = null; only = false; was.clear(); }
  if (pick !== null && !snap.rows[pick]) pick = null;
  const bad = snap.rows.map((_, i) => i).filter((i) => needs(snap, i)), tell = snap.rows.filter((_, i) => !needs(snap, i) && snap.issues[i]?.length).length, n = snap.rows.length;
  if (!bad.length && !tell) only = false;
  $('h1').textContent = formatDateHeading(snap.date).replace(/^(\w+)$/, '$1’s assignments').replace(/^(\w+, .*)$/, 'Assignments, $1');
  $('.need').innerHTML = !n ? '' : bad.length ? `<b class="bad">${bad.length} driver${bad.length > 1 ? 's need' : ' needs'} a truck</b>${tell ? `<span>${tell} reminder${tell > 1 ? 's' : ''}</span>` : ''}` : `<b class="ok">${icon('check', 20)}Every driver has a truck</b>${tell ? `<span>${tell} reminder${tell > 1 ? 's' : ''}</span>` : ''}`;
  const o = $('[data-act=only]'); o.hidden = !(bad.length || tell); o.textContent = only ? 'Show everyone' : 'Show only these';
  const fix = $('[data-act=fix]'); fix.hidden = !bad.length || !canEdit(); fix.querySelector('span')!.textContent = bad.length === 1 ? 'Choose the best truck' : `Choose trucks for all ${bad.length}`;
  const copy = $('[data-act=copy]') as HTMLButtonElement; copy.classList.toggle('go', Boolean(n) && !bad.length); copy.disabled = !n;
  const un = root.querySelector<HTMLButtonElement>('[data-act=undo]'); if (un) un.disabled = !snap.can_undo;
  $('[data-act=spares] span').textContent = `Spares ${snap.spares.length}`;
  const q = state.search.trim().toLowerCase(), inp = $('#board-search-input') as HTMLInputElement; if (document.activeElement !== inp) inp.value = state.search;
  const list = snap.rows.map((r, i) => ({ r, i })).filter(({ r, i }) => (!only || snap.issues[i]?.length) && (!q || `${r.name} ${r.truck} ${r.route}`.toLowerCase().includes(q)));
  const out = only ? [] : snap.carryover_rows.filter(({ row: r }) => !q || `${r.name} ${r.truck} ${r.route}`.toLowerCase().includes(q)).map(({ row: r, origin_date }) => carried(r, origin_date)).join('');
  const html = !n ? `${out}<div class="empty"><h2>No drivers on this day yet</h2>${canEdit() ? `<p>Copy the driver list in your spreadsheet and paste it here.</p>${btn('paste', 'Paste sheet', 'paste', 'go')}` : ''}</div>` : !list.length && !out ? `<div class="empty"><h2>Nobody found</h2>${btn('clear', 'Show everyone')}</div>` : out + list.map(({ r, i }) => row(r, i)).join('');
  const rows = $('.rows'); if (html !== lastRows) { const y = rows.scrollTop; rows.innerHTML = lastRows = html; rows.scrollTop = y; }
  snap.rows.forEach((r) => was.set(r.name, r.truck));
  $('.cols').hidden = !n && !out;
  const side = pick === null ? spares() : chooser(pick); if (side !== lastSide) { const el = $('.side'), y = el.querySelector('.in')?.scrollTop ?? 0, same = lastSide.slice(0, 60) === side.slice(0, 60); el.innerHTML = lastSide = side; el.classList.toggle('on', pick !== null); if (same) el.querySelector('.in')!.scrollTop = y; else el.firstElementChild!.classList.add('fresh'); }
}

/** Still out from yesterday: shown for information, with nothing to press. */
function carried(r: NonNullable<typeof state.snapshot>['rows'][number], from: string): string {
  const [, m, d] = from.split('-');
  return `<div class="row out" role="listitem"><span class="n"></span><span class="who"><b>${esc(r.name)}</b></span><span class="truck"><b>${esc(r.truck || 'None')}</b></span><time>${esc(r.time)}</time><span class="rt">${esc(r.route)}</span><span class="st carry"><span>Out since ${Number(m)}/${Number(d)}</span></span><span></span></div>`;
}

function row(r: NonNullable<typeof state.snapshot>['rows'][number], i: number): string {
  const snap = state.snapshot!, is = snap.issues[i] ?? [], bad = needs(snap, i), t = snap.data.fleet[r.truck], fresh = was.has(r.name) && was.get(r.name) !== r.truck;
  return `<div class="row${bad ? ' bad' : is.length ? ' tell' : ''}${pick === i ? ' on' : ''}${fresh ? ' fresh' : ''}" role="listitem"><span class="n">${i + 1}</span><span class="who"><b>${esc(r.name)}</b>${r.locked || r.alert_muted ? `<small>${[r.alert_muted && 'Arrived', r.locked && 'Truck locked'].filter(Boolean).join(', ')}</small>` : ''}</span>
    <button type="button" class="truck" data-act="pick:${i}" aria-label="${r.truck ? `Change truck ${esc(r.truck)}` : 'Choose a truck'} for ${esc(r.name)}"${canEdit() ? '' : ' disabled'}><b>${esc(r.truck || 'None')}</b><span>${canEdit() ? (bad ? 'Choose' : 'Change') : ''}</span></button>
    <time>${esc(r.time)}</time><span class="rt">${esc(r.route)}${[t?.is_sleeper && !bad && 'Sleeper', getCarryoverDateLabel(r.route, snap.date) && `From ${getCarryoverDateLabel(r.route, snap.date)}`].filter(Boolean).map((x) => `<small>${esc(String(x))}</small>`).join('')}</span><span class="st">${is.length ? `${icon('alert', 18)}<span>${esc(plain(is[0], r))}</span>` : `${icon('check', 18)}<span>Ready</span>`}</span>${canEdit() ? `<button type="button" class="btn quiet ed" data-act="edit:${i}" aria-label="Edit ${esc(r.name)}">Edit</button>` : '<span></span>'}</div>`;
}

function spares(): string {
  const snap = state.snapshot!, t = snap.spares.map((id) => snap.data.fleet[id]).filter(Boolean), part = (h: string, l: typeof t): string => `<h3>${h} <span>${l.length}</span></h3>${l.length ? `<div class="sp">${l.map((x) => `<div><b>${esc(x.id)}</b><small>${esc(x.make)}${x.flagged ? ', logbook' : ''}</small></div>`).join('')}</div>` : '<p class="none">None left</p>'}`;
  return `<div class="sidein"><header><h2>Spare trucks</h2><span>${t.length}</span></header><div class="in">${part('Day cabs', t.filter((x) => !x.is_sleeper))}${part('Sleepers', t.filter((x) => x.is_sleeper))}</div><footer>${btn('copysp', 'Copy spare list', 'copy', 'wide')}</footer></div>`;
}

const overridable = (c: Choice): boolean => !isTeamWeb() || c.why === 'No bed';
const offer = (c: Choice, i: number, main: boolean): string => `<button type="button" class="offer${main ? ' main' : ''}${c.fits ? '' : ' no'}" data-act="${c.fits ? 'give' : 'force'}:${i}:${esc(c.id)}"${c.fits || overridable(c) ? '' : ' disabled'}><span><b>${esc(c.id)}</b><small>${esc(cab(c.truck))}</small><small>${esc(c.why)}</small></span>${c.fits || overridable(c) ? `<em>Use ${esc(c.id)}${c.fits ? '' : ' anyway'}</em>` : ''}</button>`;
function chooser(i: number): string {
  const snap = state.snapshot!, r = snap.rows[i], is = snap.issues[i] ?? [], all = choices(snap, r), fit = all.filter((c) => c.fits), no = all.filter((c) => !c.fits), bad = needs(snap, i), flag = is.find((x) => x.code === 'flagged_unit');
  const mates = swap ? snap.rows.map((o, k) => ({ o, k })).filter(({ o, k }) => k !== i && o.truck && !o.locked && !needs(snap, k) && snap.rows.filter((x) => x.truck === o.truck).length < 2 && (!r.priority_tour || snap.data.fleet[o.truck]?.is_sleeper) && (!o.priority_tour || snap.data.fleet[r.truck]?.is_sleeper)) : [];
  return `<div class="sidein"><header><div><h2>${esc(r.name)}</h2><p>${esc(r.time)}, ${esc(r.route)}</p></div>${btn('close', 'Close')}</header><div class="in">
    ${bad ? `<p class="warn">${esc(r.truck && is[0].code === 'truck_unavailable' ? `${r.truck} is ${plain(is[0], r).replace(/^(\w)/, (x) => x.toLowerCase())}` : plain(is[0], r))}</p>` : `<p class="now"><b>${esc(r.truck)}</b><span>${esc(cab(snap.data.fleet[r.truck]))}</span></p>`}
    ${flag && !bad ? `<div class="note"><p>Tell ${esc(first(r.name))} that the logbook device on ${esc(r.truck)} needs a look.</p>${btn(`told:${i}`, 'Done')}</div>` : ''}
    ${r.locked ? `<p class="none">This truck is locked. Press Edit driver to unlock it.</p>` : swap ? `<h3>Swap with</h3>${mates.map(({ o, k }) => `<button type="button" class="offer" data-act="trade:${i}:${k}"><span><b>${esc(o.truck)}</b><small>${esc(o.name)}, ${esc(o.time)}</small></span><em>Swap</em></button>`).join('') || '<p class="none">Nobody has a truck that fits.</p>'}${btn('noswap', 'Back to spare trucks', undefined, 'wide')}`
      : `<h3>${bad ? 'Choose a truck' : 'Change to'}</h3>${fit.map((c, k) => offer(c, i, k === 0 && bad)).join('') || '<p class="none">No spare truck fits. Swap with another driver.</p>'}${no.length && more ? `<h3>These don’t fit</h3>${no.map((c) => offer(c, i, false)).join('')}` : ''}
      ${r.truck ? btn('swap', 'Swap with another driver', undefined, 'wide') : ''}${no.length && !more ? btn('more', `Show ${no.length} that don’t fit`, undefined, 'wide quiet') : ''}${r.truck ? btn(`off:${i}`, `Take ${esc(r.truck)} off ${esc(first(r.name))}`, undefined, 'wide quiet') : ''}`}
    </div><footer class="ph">${btn(`edit:${i}`, 'Edit driver', 'edit', 'wide')}</footer></div>`;
}

function run(a: string, arg: string): void {
  const snap = state.snapshot!, [x, y] = arg.split(':'), i = Number(x);
  switch (a) {
    case 'pick': if (!canEdit()) break; pick = pick === i ? null : i; more = swap = false; draw(); break;
    case 'close': case 'spares': if (a === 'spares') { sheet('Spare trucks', '', `<div class="inside">${spares().replace(/<header>.*?<\/header>/s, '')}</div>`, '', (r) => act(r, run)); break; } pick = null; draw(); break;
    case 'give': pick = null; void doSwapOrReplace(i, { truckId: y }); break;
    case 'trade': pick = null; void doSwapOrReplace(i, { sourceRow: Number(y) }); break;
    case 'off': pick = null; void doSwapOrReplace(i, { truckId: '' }); break;
    case 'force': { const c = choices(snap, snap.rows[i]).find((k) => k.id === y)!; openConfirmExceptionModal({ rowIndex: i, title: `Use ${y} anyway?`, message: `${y} doesn’t fit ${snap.rows[i].name}: ${c.why.toLowerCase()}.`, onConfirm: async () => { pick = null; await doSwapOrReplace(i, { truckId: y, force: true }); closeOverlay(); } }); break; }
    case 'told': pick = null; void doUpdateRow(i, {}, true); break;
    case 'more': more = true; draw(); break; case 'swap': swap = true; draw(); break; case 'noswap': swap = false; draw(); break;
    case 'only': only = !only; draw(); break; case 'clear': state.search = ''; only = false; draw(); break;
    case 'undo': void doUndo(); break; case 'paste': pasteForm(); break; case 'copy': void doCopyTrucks(); break; case 'copysp': void doCopySpares(); break;
    case 'fix': pick = null; void runFix(() => fixTrucks(snap.date)); break;
    case 'add': driverForm(null, (at) => { pick = at; more = swap = false; draw(); }); break;
    case 'edit': driverForm(i); break;
  }
}
export const pickRow = (i: number): void => { pick = i; draw(); };
export { phone };
