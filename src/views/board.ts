// Assignments board view — Overpass hero, canyon canvas, amber summary card,
// pointer drag-and-drop with full FxOverlay, + Add row composer, and spare rack.

import {
  openCalendarPopover,
  openConfirmExceptionModal,
  openPasteSheetModal,
  openQuickReplaceMenu,
  openRowComposerModal,
} from '../components/modals';
import { icon } from '../icons';
import { CanyonScene } from '../motion/canyon';
import type { FxOverlay } from '../motion/fx';
import {
  computeBoardCounts,
  doAutoAssign,
  doCopySpares,
  doCopyTrucks,
  doReorderRow,
  doDeleteRow,
  doSwapOrReplace,
  doUndo,
  doUpdateRow,
  escapeHtml,
  filterBoardRows,
  formatDateHeading,
  formatDatePill,
  getRowSeverity,
  initials,
  isEmptyYard,
  selectRow,
  setBoardFilter,
  setSearch,
  state,
  stepDate,
} from '../state/store';
import type { BoardFilter } from '../state/store';
import { renderOnboarding } from './onboarding';

let canyonScene: CanyonScene | null = null;
let dragCleanup: (() => void) | null = null;

// ── Mounted-shell state (no full re-render on edits) ─────────────────────────

let mountedDate = '';
let lastRowsHtml = '';
let lastCountersHtml = '';
let lastSpareHtml = '';
let lastAttentionHtml = '';
let shownAssigned: number | null = null;
let tweenRaf: number | null = null;
let selectionListener: ((e: Event) => void) | null = null;
let burstListener: ((e: Event) => void) | null = null;

function resetMounted(): void {
  mountedDate = '';
  lastRowsHtml = '';
  lastCountersHtml = '';
  lastSpareHtml = '';
  lastAttentionHtml = '';
  shownAssigned = null;
  if (tweenRaf !== null) {
    cancelAnimationFrame(tweenRaf);
    tweenRaf = null;
  }
}

function removeBoardListeners(): void {
  if (selectionListener) {
    window.removeEventListener('ys:selection', selectionListener);
    selectionListener = null;
  }
  if (burstListener) {
    window.removeEventListener('ys:fx-burst', burstListener);
    burstListener = null;
  }
}

function tweenNumber(el: HTMLElement, to: number): void {
  const from = shownAssigned;
  shownAssigned = to;
  if (tweenRaf !== null) {
    cancelAnimationFrame(tweenRaf);
    tweenRaf = null;
  }
  if (from === null || from === to || state.reduceMotion) {
    el.textContent = String(to);
    return;
  }
  const start = performance.now();
  const dur = 420;
  const step = (now: number): void => {
    const t = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = String(Math.round(from + (to - from) * eased));
    if (t < 1) {
      tweenRaf = requestAnimationFrame(step);
    } else {
      tweenRaf = null;
      el.textContent = String(to);
    }
  };
  tweenRaf = requestAnimationFrame(step);
}

const MINI_TRUCK_SVG = `<svg class="mini-truck" viewBox="0 0 34 18" width="34" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12V5h13v7"/><path d="M15 7h6l4 3v2"/><path d="M1.5 12h24"/><g class="mini-wheel"><circle cx="8" cy="14" r="2.4"/></g><g class="mini-wheel"><circle cx="20" cy="14" r="2.4"/></g></svg>`;

export function destroyBoardView(): void {
  if (dragCleanup) {
    dragCleanup();
    dragCleanup = null;
  }
  removeBoardListeners();
  if (canyonScene) {
    canyonScene.destroy();
    canyonScene = null;
  }
  resetMounted();
}

export function syncBoardReducedMotion(reduced: boolean): void {
  canyonScene?.setReducedMotion(reduced);
}

interface ActiveDrag {
  sourceType: 'row' | 'spare' | 'reorder';
  sourceRow?: number;
  truckId: string;
  label: string;
  startX: number;
  startY: number;
  pointerId: number;
  originRect: DOMRect;
  started: boolean;
  hoveredRow: number | null;
  reorderTo: number | null;
  autoScrollRaf: number | null;
  lastClientX: number;
  lastClientY: number;
}

export function renderBoardView(container: HTMLElement, fx: FxOverlay): void {
  const snap = state.snapshot;
  if (!snap) {
    if (!container.querySelector('[data-board-shell="1"]')) {
      container.innerHTML = `<div class="panel"><div class="empty-state"><p class="empty-desc">Loading schedule...</p></div></div>`;
    }
    return;
  }

  if (isEmptyYard(snap)) {
    if (container.querySelector('#welcome-road')) return;
    destroyBoardView();
    renderOnboarding(container);
    attachRoad(container.querySelector('#welcome-road'));
    return;
  }

  let shell = container.querySelector('[data-board-shell="1"]') as HTMLElement | null;
  if (!shell) {
    shell = mountBoardShell(container, fx);
  }
  updateBoardView(shell);
}

function attachRoad(canvas: HTMLCanvasElement | null): void {
  if (canvas) {
    try {
      canyonScene = new CanyonScene(canvas, { reducedMotion: state.reduceMotion });
    } catch {
      // Ignore in headless test environments without 2D canvas
    }
  }
}

function mountBoardShell(container: HTMLElement, fx: FxOverlay): HTMLElement {
  destroyBoardView();
  container.innerHTML = `
    <div class="board-shell" data-board-shell="1">
    <div class="hero-grid">
      <section class="canyon-hero" aria-label="Schedule header">
        <canvas class="canyon-canvas" id="board-canyon-canvas"></canvas>
        <div class="canyon-overlay">
          <div class="canyon-brand-line">
            ${icon('truck', 15)}
            <span>Dispatch board</span>
            <span style="opacity:.5;">·</span>
            <span class="tabular" id="hero-date-iso"></span>
          </div>
          <div>
            <h1 class="canyon-title" id="hero-title"></h1>
          </div>
          <div class="date-controls">
            <button type="button" class="date-pill" id="btn-prev-day" aria-label="Previous day" style="padding:0 10px;">
              ${icon('chevronLeft', 15)}
            </button>
            <button type="button" class="date-pill" id="btn-date-picker" aria-haspopup="dialog">
              ${icon('calendar', 14)}
              <span id="hero-date-pill"></span>
              ${icon('chevronDown', 13)}
            </button>
            <button type="button" class="date-pill" id="btn-next-day" aria-label="Next day" style="padding:0 10px;">
              ${icon('chevronRight', 15)}
            </button>
          </div>
        </div>
      </section>

      <aside class="summary-card-amber" aria-label="Assigned trucks summary">
        <div class="summary-label">Assigned trucks</div>
        <div class="summary-body">
          <div class="summary-figure">
            <span class="big" id="sum-big">0</span>
            <span class="total" id="sum-total"></span>
          </div>
          <div class="summary-bars" id="sum-bars" aria-hidden="true">
            ${Array.from({ length: 7 }, () => '<span class="summary-bar" style="height:18px;"></span>').join('')}
          </div>
        </div>
        <div class="summary-meta" id="sum-meta"></div>
      </aside>
    </div>

    <div id="board-counters" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px;" role="tablist" aria-label="Filter assignments"></div>

    <div class="board-grid">
      <section class="panel" aria-label="Driver assignments">
        <div class="panel-header">
          <div class="panel-title-group">
            <h2 class="panel-title">Assignments</h2>
            <span class="panel-subtitle" id="board-count-meta"></span>
          </div>

          <div class="toolbar">
            <div class="search-wrap">
              ${icon('search', 14)}
              <input
                type="search"
                id="board-search-input"
                class="input"
                placeholder="Search driver, truck, route"
                value="${escapeHtml(state.search)}"
                aria-label="Search assignments"
              />
            </div>

            <select class="select" id="board-filter-select" aria-label="Filter rows">
              <option value="all">All rows</option>
              <option value="assigned">Assigned</option>
              <option value="unassigned">Unassigned</option>
              <option value="errors">Errors</option>
              <option value="warnings">Warnings</option>
              <option value="flagged">Flagged</option>
              <option value="priority">Priority</option>
              <option value="locked">Locked</option>
            </select>

            <button type="button" class="btn btn-ghost btn-icon" id="btn-undo" title="Undo (Ctrl+Z)" aria-label="Undo">
              ${icon('undo', 15)}
            </button>

            <button type="button" class="btn" id="btn-add-row" title="Add row (Ctrl+N)">
              ${icon('plus', 15)}
              <span>Add row</span>
            </button>

            <button type="button" class="btn" id="btn-paste-sheet" title="Paste sheet">
              ${icon('paste', 15)}
              <span>Paste</span>
            </button>

            <button type="button" class="btn" id="btn-auto-assign" title="Fill empty rows with eligible spares">
              ${icon('spark', 15)}
              <span>Fill gaps</span>
            </button>

            <button type="button" class="btn btn-primary" id="btn-copy-trucks" title="Copy trucks column (Ctrl+Shift+C)">
              ${icon('copy', 15)}
              <span>Copy trucks</span>
            </button>
          </div>
        </div>

        <div class="board-columns" role="row">
          <span>#</span>
          <span>Driver</span>
          <span>Truck</span>
          <span>Time</span>
          <span>Route</span>
          <span>Status</span>
          <span style="text-align:right;">Actions</span>
        </div>

        <div class="board-list" id="board-list" role="list"></div>
      </section>

      <aside style="display:flex;flex-direction:column;gap:16px;">
        <section class="panel spare-rack" aria-label="Spare trucks">
          <div class="panel-header" style="padding:14px 16px;">
            <div class="panel-title-group">
              <h2 class="panel-title" style="font-size:15px;">Spare trucks</h2>
              <span class="panel-subtitle" id="spare-count"></span>
            </div>
            <span class="badge badge-neutral" id="spare-sleepers"></span>
          </div>
          <div class="spare-list" id="spare-rack"></div>
          <div class="spare-footer">
            <button type="button" class="btn" id="btn-copy-spares" style="width:100%;">
              ${icon('copy', 14)}
              <span>Copy spare list</span>
            </button>
          </div>
        </section>
        <div id="attention-list"></div>
      </aside>
    </div>

    <button
      type="button"
      class="btn btn-primary ys-mobile-fab"
      id="mobile-fab-add-row"
      aria-label="Add assignment row"
      style="display:none;position:fixed;right:16px;bottom:calc(var(--bottomnav-h) + 16px);z-index:180;height:48px;padding:0 18px;border-radius:999px;box-shadow:0 8px 24px rgba(0,0,0,0.45);"
    >
      ${icon('plus', 18)}
      <span>Add row</span>
    </button>
    <style>
      @media (max-width: 860px) {
        .ys-mobile-fab { display: inline-flex !important; }
      }
    </style>
    </div>
  `;

  const shell = container.querySelector('[data-board-shell="1"]') as HTMLElement;

  const canvas = shell.querySelector('#board-canyon-canvas') as HTMLCanvasElement | null;
  attachRoad(canvas);
  bindShell(shell, fx);
  return shell;
}

function bindShell(shell: HTMLElement, fx: FxOverlay): void {
  const q = (sel: string): HTMLElement | null => shell.querySelector(sel);

  q('#btn-prev-day')?.addEventListener('click', () => void stepDate(-1));
  q('#btn-next-day')?.addEventListener('click', () => void stepDate(1));
  q('#btn-date-picker')?.addEventListener('click', (e) => {
    openCalendarPopover(e.currentTarget as HTMLElement);
  });
  q('#board-search-input')?.addEventListener('input', (e) => {
    setSearch((e.target as HTMLInputElement).value);
  });
  q('#board-filter-select')?.addEventListener('change', (e) => {
    state.boardFilter = (e.target as HTMLSelectElement).value as BoardFilter;
    window.dispatchEvent(new CustomEvent('ys:render'));
  });
  q('#board-counters')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-counter-filter]') as HTMLElement | null;
    if (btn) setBoardFilter(btn.dataset.counterFilter as BoardFilter);
  });
  q('#btn-undo')?.addEventListener('click', () => void doUndo());
  q('#btn-add-row')?.addEventListener('click', () => {
    openRowComposerModal({ mode: 'add', insertAfterIndex: state.selectedRowIndex });
  });
  q('#mobile-fab-add-row')?.addEventListener('click', () => {
    openRowComposerModal({ mode: 'add', insertAfterIndex: state.selectedRowIndex });
  });
  q('#btn-paste-sheet')?.addEventListener('click', () => openPasteSheetModal('table'));
  q('#btn-auto-assign')?.addEventListener('click', () => void doAutoAssign(true));
  q('#btn-copy-trucks')?.addEventListener('click', () => void doCopyTrucks());
  q('#btn-copy-spares')?.addEventListener('click', () => void doCopySpares());

  const list = q('#board-list') as HTMLElement;

  // Shift+wheel horizontal scroll on board list
  list.addEventListener(
    'wheel',
    (e: WheelEvent) => {
      if (e.shiftKey && Math.abs(e.deltaY) > 0) {
        list.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    },
    { passive: false }
  );

  const rowOf = (t: EventTarget | null): HTMLElement | null =>
    (t as HTMLElement | null)?.closest?.('.board-row') ?? null;

  list.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    if (target.closest('#empty-add-row')) {
      openRowComposerModal({ mode: 'add' });
      return;
    }
    if (target.closest('#empty-paste')) {
      openPasteSheetModal('table');
      return;
    }
    if (target.closest('#empty-clear-filter')) {
      state.search = '';
      state.boardFilter = 'all';
      const input = q('#board-search-input') as HTMLInputElement | null;
      if (input) input.value = '';
      window.dispatchEvent(new CustomEvent('ys:render'));
      return;
    }
    const menuBtn = target.closest('[data-row-menu]') as HTMLElement | null;
    if (menuBtn) {
      e.stopPropagation();
      const idx = Number(menuBtn.dataset.rowMenu);
      const rect = menuBtn.getBoundingClientRect();
      openQuickReplaceMenu(rect.right - 228, rect.bottom + 4, idx);
      return;
    }
    const rowEl = rowOf(target);
    if (!rowEl || target.closest('button')) return;
    selectRow(Number(rowEl.dataset.rowIndex));
  });
  list.addEventListener('dblclick', (e) => {
    const rowEl = rowOf(e.target);
    if (!rowEl || (e.target as HTMLElement).closest('button')) return;
    openRowComposerModal({ mode: 'edit', rowIndex: Number(rowEl.dataset.rowIndex) });
  });
  list.addEventListener('keydown', (e) => {
    const rowEl = rowOf(e.target);
    if (!rowEl || e.target !== rowEl) return;
    const idx = Number(rowEl.dataset.rowIndex);
    if (e.key === 'Enter') {
      e.preventDefault();
      openRowComposerModal({ mode: 'edit', rowIndex: idx });
    } else if (e.key === 'Delete') {
      e.preventDefault();
      void doDeleteRow(idx);
    } else if (e.key.toLowerCase() === 'l' && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const r = state.snapshot?.rows[idx];
      if (r) void doUpdateRow(idx, { locked: !r.locked });
    }
  });
  list.addEventListener('contextmenu', (e) => {
    const rowEl = rowOf(e.target);
    if (!rowEl) return;
    e.preventDefault();
    openQuickReplaceMenu(e.clientX, e.clientY, Number(rowEl.dataset.rowIndex));
  });

  // Needs attention jump buttons
  q('#attention-list')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-jump-row]') as HTMLElement | null;
    if (!btn) return;
    const idx = Number(btn.dataset.jumpRow);
    selectRow(idx);
    const target = shell.querySelector(`.board-row[data-row-index="${idx}"]`) as HTMLElement | null;
    if (target) {
      target.scrollIntoView({ behavior: state.reduceMotion ? 'auto' : 'smooth', block: 'center' });
      target.classList.add('is-swap-flash');
      setTimeout(() => target.classList.remove('is-swap-flash'), 680);
    }
  });

  // 3D hover-tilt on spare cards (delegated)
  const rack = q('#spare-rack') as HTMLElement;
  rack.addEventListener('pointermove', (e) => {
    if (state.reduceMotion) return;
    const el = (e.target as HTMLElement).closest('.spare-card') as HTMLElement | null;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const px = (e.clientX - r.left) / Math.max(1, r.width) - 0.5;
    const py = (e.clientY - r.top) / Math.max(1, r.height) - 0.5;
    el.style.transform = `perspective(500px) rotateX(${(-py * 8).toFixed(2)}deg) rotateY(${(px * 10).toFixed(2)}deg) translateY(-1px)`;
  });
  rack.addEventListener('pointerout', (e) => {
    const el = (e.target as HTMLElement).closest('.spare-card') as HTMLElement | null;
    if (el && !el.contains(e.relatedTarget as Node | null)) el.style.transform = '';
  });

  // In-place selection toggle (zero DOM teardown)
  selectionListener = (e: Event): void => {
    const idx = (e as CustomEvent<number | null>).detail;
    applySelection(shell, idx);
  };
  window.addEventListener('ys:selection', selectionListener);

  // Celebration sparks from toolbar buttons
  burstListener = (e: Event): void => {
    const anchorId = (e as CustomEvent<{ anchorId?: string }>).detail?.anchorId;
    const el = anchorId ? (document.getElementById(anchorId) as HTMLElement | null) : null;
    if (!el) return;
    const r = el.getBoundingClientRect();
    fx.spawnSparks(r.left + r.width / 2, r.top + r.height / 2, 20);
  };
  window.addEventListener('ys:fx-burst', burstListener);

  setupDragAndDrop(shell, fx);
}

function applySelection(shell: HTMLElement, idx: number | null): void {
  shell.querySelectorAll('.board-row').forEach((el) => {
    const rowEl = el as HTMLElement;
    const on = idx !== null && Number(rowEl.dataset.rowIndex) === idx;
    rowEl.classList.toggle('is-selected', on);
    rowEl.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function buildRowsHtml(
  snap: NonNullable<typeof state.snapshot>,
  filtered: ReturnType<typeof filterBoardRows>,
  counts: ReturnType<typeof computeBoardCounts>
): string {
  if (filtered.length === 0) {
    return `
      <div class="empty-state">
        <div class="empty-icon">${icon('board', 20)}</div>
        <h3 class="empty-title">${counts.total === 0 ? 'No rows on this day yet' : 'No matching rows'}</h3>
        <p class="empty-desc">${
          counts.total === 0
            ? 'Add a driver row manually or paste your schedule from a spreadsheet.'
            : 'Try adjusting your search query or clearing the active filter.'
        }</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:4px;">
          ${
            counts.total === 0
              ? `<button type="button" class="btn btn-primary" id="empty-add-row">${icon('plus', 15)} Add row</button>
                 <button type="button" class="btn" id="empty-paste">${icon('paste', 15)} Paste sheet</button>`
              : `<button type="button" class="btn" id="empty-clear-filter">Clear filter</button>`
          }
        </div>
      </div>`;
  }
  return filtered
    .map(({ row, index, issues }) => {
      const sev = getRowSeverity(issues);
      const truckId = row.truck.trim().toUpperCase();
      const truck = truckId ? snap.data.fleet[truckId] : undefined;
      const isFlash = state.swapFlashRows.has(index);
      const statusBadge = (() => {
        if (issues.length === 0) {
          return `<span class="badge status-badge badge-mint" title="Ready">${icon('check', 12)}<span class="badge-text">Ready</span></span>`;
        }
        const first = issues[0];
        const fullTitle = issues.map((i) => i.message).join(' · ');
        const compactLabel = first.message.split(/\s*[•·]\s*/)[0]?.trim() || first.message;
        const cls =
          sev === 'error' ? 'badge-danger' : sev === 'warning' ? 'badge-amber' : 'badge-neutral';
        return `<span class="badge status-badge ${cls}" title="${escapeHtml(fullTitle)}">${icon('alert', 12)}<span class="badge-text">${escapeHtml(compactLabel)}</span></span>`;
      })();

      return `
                <div
                  class="board-row${row.locked ? ' is-locked' : ''}${isFlash ? ' is-swap-flash' : ''}"
                  data-row-index="${index}"
                  data-row-key="${escapeHtml(`${row.name}\u0001${row.time}\u0001${row.route}`)}"
                  role="listitem"
                  aria-selected="false"
                  tabindex="0"
                >
                  <span class="row-index row-drag-handle" data-row-drag-handle="${index}" title="Drag to reorder row" aria-label="Drag to reorder row ${index + 1}">
                    <span class="row-num">${index + 1}</span>
                    <span class="row-grip">${icon('grip', 13)}</span>
                  </span>
                  <div class="driver-cell">
                    <span class="driver-avatar" aria-hidden="true">${escapeHtml(initials(row.name))}</span>
                    <div style="min-width:0;">
                      <div class="driver-name">${escapeHtml(row.name || 'Unnamed driver')}</div>
                      ${row.locked ? `<span style="font-size:11px;color:var(--text-muted);display:inline-flex;align-items:center;gap:4px;">${icon('lock', 10)} Locked</span>` : ''}
                    </div>
                  </div>
                  <div class="truck-cell">
                    <button
                      type="button"
                      class="truck-pill${truckId ? '' : ' is-empty'}"
                      data-drag-row="${index}"
                      data-truck-pill
                      data-truck-id="${escapeHtml(truckId)}"
                      aria-label="${truckId ? `Drag truck ${truckId}` : 'Unassigned truck slot'}"
                      title="${truckId ? 'Drag onto another row to swap' : 'Drop a truck here'}"
                    >
                      ${icon(truckId ? 'grip' : 'plus', 13)}
                      <span>${escapeHtml(truckId || 'Assign')}</span>
                      ${truck?.is_sleeper ? `<span style="font-size:10px;opacity:.78;">SLP</span>` : ''}
                    </button>
                  </div>
                  <span class="time-cell">${escapeHtml(row.time || '—')}</span>
                  <div class="route-cell">
                    <span class="route-text" title="${escapeHtml(row.route)}">${escapeHtml(row.route || '—')}</span>
                    ${row.priority_tour ? `<span class="badge badge-violet" style="height:20px;font-size:10px;padding:0 6px;">PRI</span>` : ''}
                  </div>
                  <div class="status-cell">${statusBadge}</div>
                  <div class="actions-cell" style="display:flex;justify-content:flex-end;gap:2px;">
                    <button type="button" class="btn btn-ghost btn-icon btn-sm" data-row-menu="${index}" aria-label="Row actions for ${escapeHtml(row.name || `row ${index + 1}`)}" title="Quick replace &amp; actions">
                      ${icon('moreVertical', 14)}
                    </button>
                  </div>
                </div>`;
    })
    .join('');
}

function updateBoardView(shell: HTMLElement): void {
  const snap = state.snapshot;
  if (!snap) return;
  const q = (sel: string): HTMLElement | null => shell.querySelector(sel);

  const counts = computeBoardCounts(snap);
  const filtered = filterBoardRows(snap, state.boardFilter, state.search);
  const attentionRows = snap.rows
    .map((row, index) => ({ row, index, issues: snap.issues[index] ?? [] }))
    .filter(({ issues }) => issues.some((i) => i.severity === 'Error' || i.severity === 'Warning'));

  const dateChanged = mountedDate !== state.date;
  const firstMount = mountedDate === '';
  const entering = dateChanged;
  mountedDate = state.date;

  // Hero
  const setText = (sel: string, text: string): void => {
    const el = q(sel);
    if (el && el.textContent !== text) el.textContent = text;
  };
  setText('#hero-date-iso', state.date);
  setText('#hero-title', formatDateHeading(state.date));
  setText('#hero-date-pill', formatDatePill(state.date));

  // Summary
  const pct = counts.total > 0 ? Math.round((counts.assigned / counts.total) * 100) : 0;
  const barHeights = [34, 46, 40, 54, 48, 58, Math.max(18, Math.round((pct / 100) * 66))];
  const bigEl = q('#sum-big');
  if (bigEl) tweenNumber(bigEl, counts.assigned);
  setText('#sum-total', `/ ${counts.total}`);
  q('#sum-bars')
    ?.querySelectorAll('.summary-bar')
    .forEach((bar, i) => {
      (bar as HTMLElement).style.height = `${barHeights[i] ?? 18}px`;
    });
  setText(
    '#sum-meta',
    `${counts.spares} spare${counts.spares === 1 ? '' : 's'} · ${counts.spareSleepers} sleeper${counts.spareSleepers === 1 ? '' : 's'} · ${counts.unassigned} open`
  );

  // Counters
  const countersHtml = [
    counterChip('all', 'All rows', counts.total, 'neutral'),
    counterChip('assigned', 'Assigned', counts.assigned, 'mint'),
    counterChip('unassigned', 'Unassigned', counts.unassigned, counts.unassigned > 0 ? 'amber' : 'neutral'),
    counterChip('errors', 'Errors', counts.errors, counts.errors > 0 ? 'danger' : 'neutral'),
    counterChip('warnings', 'Warnings', counts.warnings, counts.warnings > 0 ? 'amber' : 'neutral'),
    counterChip('priority', snap.data.settings.priority_tour_label || 'Priority', counts.priority, 'violet'),
    counterChip('locked', 'Locked', counts.locked, 'neutral'),
  ].join('');
  if (countersHtml !== lastCountersHtml) {
    lastCountersHtml = countersHtml;
    const el = q('#board-counters');
    if (el) el.innerHTML = countersHtml;
  }

  setText('#board-count-meta', `${filtered.length} of ${counts.total} shown`);
  const sel = q('#board-filter-select') as HTMLSelectElement | null;
  if (sel && sel.value !== state.boardFilter) sel.value = state.boardFilter;
  const search = q('#board-search-input') as HTMLInputElement | null;
  if (search && document.activeElement !== search && search.value !== state.search) {
    search.value = state.search;
  }
  const undoBtn = q('#btn-undo') as HTMLButtonElement | null;
  if (undoBtn) undoBtn.disabled = !snap.can_undo;

  // Rows
  const list = q('#board-list');
  if (list) {
    const rowsHtml = buildRowsHtml(snap, filtered, counts);
    if (rowsHtml !== lastRowsHtml || entering) {
      const scrollTop = list.scrollTop;
      const oldRects = new Map<string, number>();
      if (!entering && !firstMount && !state.reduceMotion) {
        const seen = new Map<string, number>();
        list.querySelectorAll('.board-row').forEach((el) => {
          const key = (el as HTMLElement).dataset.rowKey ?? '';
          const n = seen.get(key) ?? 0;
          seen.set(key, n + 1);
          oldRects.set(`${key}#${n}`, el.getBoundingClientRect().top);
        });
      }
      lastRowsHtml = rowsHtml;
      list.innerHTML = rowsHtml;
      list.scrollTop = scrollTop;

      if (entering || firstMount) {
        list.querySelectorAll('.board-row').forEach((el, i) => {
          const rowEl = el as HTMLElement;
          rowEl.classList.add('is-entering');
          rowEl.style.animationDelay = `${Math.min(i, 12) * 28}ms`;
        });
      } else if (oldRects.size > 0) {
        runFlip(list, oldRects);
      }
    }
    applySelection(shell, state.selectedRowIndex);
  }

  // Spares
  const spareHtml = `${snap.spares.length}|${counts.spareSleepers}|${
    snap.spares.length === 0
      ? `<div class="empty-state" style="padding:24px 16px;"><p class="empty-desc">No active spares left for this day.</p></div>`
      : snap.spares
          .map((id) => {
            const t = snap.data.fleet[id];
            return `
                  <div
                    class="spare-card"
                    data-drag-spare="${escapeHtml(id)}"
                    role="button"
                    tabindex="0"
                    aria-label="Drag spare truck ${escapeHtml(id)} onto a row"
                  >
                    <div style="display:flex;align-items:center;gap:10px;min-width:0;">
                      <span class="spare-truck-icon">${MINI_TRUCK_SVG}</span>
                      <div>
                        <div class="spare-card-id">${escapeHtml(id)}</div>
                        <div class="spare-card-meta">${escapeHtml(t?.make || 'Unit')}${t?.is_sleeper ? ' · Sleeper' : ' · Day cab'}</div>
                      </div>
                    </div>
                    <div style="display:flex;align-items:center;gap:6px;">
                      ${t?.flagged ? `<span class="badge badge-amber" style="height:20px;font-size:10px;padding:0 6px;">Flag</span>` : ''}
                      <span style="color:var(--text-muted);">${icon('grip', 15)}</span>
                    </div>
                  </div>`;
          })
          .join('')
  }`;
  if (spareHtml !== lastSpareHtml) {
    lastSpareHtml = spareHtml;
    const rack = q('#spare-rack');
    if (rack) rack.innerHTML = spareHtml.slice(spareHtml.indexOf('|', spareHtml.indexOf('|') + 1) + 1);
    setText('#spare-count', String(counts.spares));
    setText('#spare-sleepers', `${counts.spareSleepers} sleeper${counts.spareSleepers === 1 ? '' : 's'}`);
  }

  // Needs attention
  const attentionHtml =
    attentionRows.length > 0
      ? `
        <section class="panel" aria-label="Needs attention">
          <div class="panel-header" style="padding:14px 16px;">
            <h2 class="panel-title" style="font-size:15px;">Needs attention</h2>
            <span class="badge badge-amber">${attentionRows.length}</span>
          </div>
          <div style="display:flex;flex-direction:column;padding:8px;">
            ${attentionRows
              .slice(0, 8)
              .map(({ row, index, issues }) => {
                const isErr = issues.some((i) => i.severity === 'Error');
                return `
              <button
                type="button"
                class="menu-item"
                data-jump-row="${index}"
                style="height:auto;padding:8px 10px;align-items:flex-start;justify-content:space-between;gap:8px;"
              >
                <span style="min-width:0;">
                  <div style="font-size:13px;font-weight:500;color:var(--text-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(row.name || `Row ${index + 1}`)}</div>
                  <div style="font-size:11px;color:${isErr ? 'var(--danger)' : 'var(--amber-warn)'};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(issues[0]?.message ?? '')}</div>
                </span>
                <span class="mono" style="font-size:11px;color:var(--text-muted);">#${index + 1}</span>
              </button>`;
              })
              .join('')}
          </div>
        </section>`
      : '';
  if (attentionHtml !== lastAttentionHtml) {
    lastAttentionHtml = attentionHtml;
    const el = q('#attention-list');
    if (el) el.innerHTML = attentionHtml;
  }

}

function runFlip(list: HTMLElement, oldTops: Map<string, number>): void {
  const seen = new Map<string, number>();
  const moved: HTMLElement[] = [];
  list.querySelectorAll('.board-row').forEach((el) => {
    const rowEl = el as HTMLElement;
    const key = rowEl.dataset.rowKey ?? '';
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    const oldTop = oldTops.get(`${key}#${n}`);
    if (oldTop === undefined) return;
    const dy = oldTop - rowEl.getBoundingClientRect().top;
    if (Math.abs(dy) < 1) return;
    rowEl.style.transition = 'none';
    rowEl.style.transform = `translateY(${dy}px)`;
    moved.push(rowEl);
  });
  if (moved.length === 0) return;
  void list.offsetHeight; // force reflow
  requestAnimationFrame(() => {
    for (const rowEl of moved) {
      rowEl.style.transition = 'transform 300ms cubic-bezier(0.22, 1, 0.36, 1)';
      rowEl.style.transform = '';
    }
    window.setTimeout(() => {
      for (const rowEl of moved) rowEl.style.transition = '';
    }, 340);
  });
}

function counterChip(id: BoardFilter, label: string, count: number, tone: string): string {
  const active = state.boardFilter === id;
  const baseCls =
    tone === 'mint'
      ? 'badge-mint'
      : tone === 'amber'
        ? 'badge-amber'
        : tone === 'danger'
          ? 'badge-danger'
          : tone === 'violet'
            ? 'badge-violet'
            : 'badge-neutral';
  return `
    <button
      type="button"
      class="badge ${baseCls}"
      data-counter-filter="${id}"
      role="tab"
      aria-selected="${active ? 'true' : 'false'}"
      style="cursor:pointer;border:1px solid ${active ? 'var(--accent)' : 'transparent'};height:28px;padding:0 10px;${active ? 'box-shadow:0 0 0 1px rgba(255,180,56,0.35);' : ''}"
    >
      <span>${escapeHtml(label)}</span>
      <span class="tabular" style="font-weight:700;">${count}</span>
    </button>
  `;
}

function setupDragAndDrop(container: HTMLElement, fx: FxOverlay): void {
  let drag: ActiveDrag | null = null;
  const boardList = container.querySelector('#board-list') as HTMLElement | null;

  const clearHover = (): void => {
    container.querySelectorAll('.board-row.is-drop-target').forEach((el) => {
      el.classList.remove('is-drop-target');
    });
  };

  const stopAutoScroll = (): void => {
    if (drag?.autoScrollRaf !== null && drag?.autoScrollRaf !== undefined) {
      cancelAnimationFrame(drag.autoScrollRaf);
      drag.autoScrollRaf = null;
    }
    fx.setEdgeScrollBadge(null);
  };

  const updateEdgeScroll = (): void => {
    if (!drag || !drag.started || !boardList) {
      fx.setEdgeScrollBadge(null);
      return;
    }
    const rect = boardList.getBoundingClientRect();
    const y = drag.lastClientY;
    if (drag.lastClientX < rect.left || drag.lastClientX > rect.right) {
      stopAutoScroll();
      return;
    }
    const top = Math.max(0, rect.top);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    const edge = Math.min(60, (bottom - top) / 3);
    let delta = 0;
    let dir: 'up' | 'down' | null = null;

    if (y >= top && y < top + edge && boardList.scrollTop > 0) {
      delta = -8;
      dir = 'up';
    } else if (
      y <= bottom &&
      y > bottom - edge &&
      boardList.scrollTop + boardList.clientHeight < boardList.scrollHeight
    ) {
      delta = 8;
      dir = 'down';
    }

    if (delta !== 0 && dir) {
      boardList.scrollTop += delta;
      fx.setEdgeScrollBadge(dir, {
        left: rect.left,
        top,
        width: rect.width,
        height: bottom - top,
      });
      drag.autoScrollRaf = requestAnimationFrame(updateEdgeScroll);
    } else {
      drag.autoScrollRaf = null;
      fx.setEdgeScrollBadge(null);
    }
  };

  const clearReorderMarks = (): void => {
    container.querySelectorAll('.is-reorder-before, .is-reorder-after').forEach((el) => {
      el.classList.remove('is-reorder-before', 'is-reorder-after');
    });
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.lastClientX = e.clientX;
    drag.lastClientY = e.clientY;

    const dist = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
    if (!drag.started && dist > 6) {
      drag.started = true;
      document.body.style.userSelect = 'none';
      if (drag.sourceType === 'row') {
        container.querySelector(`.truck-pill[data-drag-row="${drag.sourceRow}"]`)?.classList.add('is-dragging');
      } else if (drag.sourceType === 'reorder') {
        container
          .querySelector(`.board-row[data-row-index="${drag.sourceRow}"]`)
          ?.classList.add('is-reordering-source');
      }
    }

    if (!drag.started) return;

    refreshTarget();
    if (drag.autoScrollRaf === null) updateEdgeScroll();
  };

  // Wheel and edge scrolling can move a different row under a still pointer.
  const refreshTarget = (): void => {
    if (!drag?.started) return;
    const { lastClientX: clientX, lastClientY: clientY } = drag;
    const elUnder = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
    const rowEl = elUnder?.closest('.board-row') as HTMLElement | null;
    const targetIdx = rowEl ? Number(rowEl.dataset.rowIndex) : null;

    if (drag.sourceType === 'reorder') {
      clearReorderMarks();
      drag.reorderTo = null;
      let valid = false;
      if (rowEl && targetIdx !== null && drag.sourceRow !== undefined) {
        const r = rowEl.getBoundingClientRect();
        const before = clientY < r.top + r.height / 2;
        const insertAt = before ? targetIdx : targetIdx + 1;
        const to = insertAt > drag.sourceRow ? insertAt - 1 : insertAt;
        if (to !== drag.sourceRow) {
          rowEl.classList.add(before ? 'is-reorder-before' : 'is-reorder-after');
          drag.reorderTo = to;
          valid = true;
        }
      }
      fx.setDragPill({ x: clientX, y: clientY, label: drag.label, valid });
      return;
    }

    const isValid =
      targetIdx !== null && (drag.sourceType === 'spare' || targetIdx !== drag.sourceRow);

    clearHover();
    if (rowEl && isValid) {
      rowEl.classList.add('is-drop-target');
      drag.hoveredRow = targetIdx;
    } else {
      drag.hoveredRow = null;
    }

    fx.setDragPill({
      x: clientX,
      y: clientY,
      label: drag.label,
      valid: isValid,
    });
  };

  window.addEventListener('scroll', refreshTarget, true);

  const onPointerUp = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.lastClientX = e.clientX;
    drag.lastClientY = e.clientY;
    if (e.type === 'pointerup') refreshTarget();
    const finished = drag;
    stopAutoScroll();
    drag = null;
    clearHover();
    clearReorderMarks();
    fx.setDragPill(null);
    document.body.style.userSelect = '';
    container.querySelectorAll('.truck-pill.is-dragging').forEach((el) => {
      el.classList.remove('is-dragging');
    });
    container.querySelectorAll('.is-reordering-source').forEach((el) => {
      el.classList.remove('is-reordering-source');
    });

    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);

    if (e.type === 'pointercancel') return;
    if (!finished.started) {
      if (finished.sourceType === 'row' && typeof finished.sourceRow === 'number' && !finished.truckId) {
        openRowComposerModal({ mode: 'edit', rowIndex: finished.sourceRow });
      }
      return;
    }

    if (finished.sourceType === 'reorder') {
      if (
        e.type === 'pointerup' &&
        finished.reorderTo !== null &&
        typeof finished.sourceRow === 'number'
      ) {
        fx.spawnSparks(e.clientX, e.clientY, 10);
        void doReorderRow(finished.sourceRow, finished.reorderTo);
      } else {
        fx.launchReturnFlight(
          { x: e.clientX, y: e.clientY },
          {
            x: finished.originRect.left + finished.originRect.width / 2,
            y: finished.originRect.top + finished.originRect.height / 2,
          },
          finished.label
        );
      }
      return;
    }

    if (
      finished.hoveredRow !== null &&
      (finished.sourceType === 'spare' || finished.hoveredRow !== finished.sourceRow)
    ) {
      const targetIdx = finished.hoveredRow;
      const displaced = state.snapshot?.rows[targetIdx]?.truck;
      const dropDate = state.date;
      void (async () => {
        const res =
          finished.sourceType === 'spare'
            ? await doSwapOrReplace(targetIdx, { truckId: finished.truckId })
            : await doSwapOrReplace(targetIdx, { sourceRow: finished.sourceRow });

        if (res) {
          if (container.isConnected && state.date === dropDate && !state.reduceMotion) {
            fx.spawnSparks(e.clientX, e.clientY, 16);
            const destination = finished.sourceType === 'spare'
              ? Array.from(container.querySelectorAll<HTMLElement>('[data-drag-spare]'))
                  .find(card => card.dataset.dragSpare === displaced)
              : container.querySelector<HTMLElement>(`[data-drag-row="${finished.sourceRow}"]`);
            if (destination && displaced && displaced !== finished.truckId) {
              const bounds = destination.getBoundingClientRect();
              const clip = destination.closest('#board-list, #spare-rack')!.getBoundingClientRect();
              const landing = {
                x: bounds.left + bounds.width / 2,
                y: Math.min(innerHeight - 16, clip.bottom - 16,
                  Math.max(16, clip.top + 16, bounds.top + bounds.height / 2)),
              };
              fx.launchReturnFlight({ x: e.clientX, y: e.clientY }, landing, displaced);
              destination.animate?.([
                { transform: 'scale(1)' },
                { transform: 'scale(1.07) rotate(-2deg)', offset: 0.4 },
                { transform: 'scale(1)' },
              ], { delay: 480, duration: 300, easing: 'ease-out' });
            }
          }
          const rowIssues = res.issues[targetIdx] ?? [];
          const err = rowIssues.find((i) => i.severity === 'Error');
          if (err && state.snapshot?.rows[targetIdx] && !state.snapshot.rows[targetIdx].exception_stamp) {
            openConfirmExceptionModal({
              rowIndex: targetIdx,
              message: `${err.message}. Keep ${state.snapshot.rows[targetIdx].truck} on ${state.snapshot.rows[targetIdx].name || 'this row'}?`,
              onConfirm: async () => {
                await doUpdateRow(targetIdx, {}, true);
              },
            });
          }
        }
      })();
    } else {
      fx.launchReturnFlight(
        { x: e.clientX, y: e.clientY },
        {
          x: finished.originRect.left + finished.originRect.width / 2,
          y: finished.originRect.top + finished.originRect.height / 2,
        },
        finished.label
      );
    }
  };

  const beginDrag = (
    e: PointerEvent,
    payload: Omit<
      ActiveDrag,
      'started' | 'hoveredRow' | 'reorderTo' | 'autoScrollRaf' | 'lastClientX' | 'lastClientY'
    >
  ): void => {
    if (e.button !== 0) return;
    if (drag) return;
    drag = {
      ...payload,
      started: false,
      hoveredRow: null,
      reorderTo: null,
      autoScrollRaf: null,
      lastClientX: e.clientX,
      lastClientY: e.clientY,
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('pointercancel', onPointerUp, { passive: true });
  };

  // Delegated pointerdown: bound once on the persistent shell
  container.addEventListener('pointerdown', (ev) => {
    const e = ev as PointerEvent;
    const target = e.target as HTMLElement;

    const handle = target.closest('[data-row-drag-handle]') as HTMLElement | null;
    if (handle) {
      const idx = Number(handle.dataset.rowDragHandle);
      const name = state.snapshot?.rows[idx]?.name || `Row ${idx + 1}`;
      const rowEl = handle.closest('.board-row') as HTMLElement | null;
      beginDrag(e, {
        sourceType: 'reorder',
        sourceRow: idx,
        truckId: '',
        label: name,
        startX: e.clientX,
        startY: e.clientY,
        pointerId: e.pointerId,
        originRect: (rowEl ?? handle).getBoundingClientRect(),
      });
      return;
    }

    const pill = target.closest('.truck-pill[data-truck-pill]') as HTMLElement | null;
    if (pill) {
      const idx = Number(pill.dataset.dragRow);
      const truckId = pill.dataset.truckId ?? '';
      if (!truckId) return;
      beginDrag(e, {
        sourceType: 'row',
        sourceRow: idx,
        truckId,
        label: truckId,
        startX: e.clientX,
        startY: e.clientY,
        pointerId: e.pointerId,
        originRect: pill.getBoundingClientRect(),
      });
      return;
    }

    const card = target.closest('.spare-card[data-drag-spare]') as HTMLElement | null;
    if (card) {
      const truckId = card.dataset.dragSpare ?? '';
      if (!truckId) return;
      beginDrag(e, {
        sourceType: 'spare',
        truckId,
        label: truckId,
        startX: e.clientX,
        startY: e.clientY,
        pointerId: e.pointerId,
        originRect: card.getBoundingClientRect(),
      });
    }
  });

  dragCleanup = () => {
    window.removeEventListener('scroll', refreshTarget, true);
    stopAutoScroll();
    drag = null;
    fx.setDragPill(null);
    document.body.style.userSelect = '';
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);
  };
}
