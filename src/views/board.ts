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

export function destroyBoardView(): void {
  if (dragCleanup) {
    dragCleanup();
    dragCleanup = null;
  }
  if (canyonScene) {
    canyonScene.destroy();
    canyonScene = null;
  }
}

export function syncBoardReducedMotion(reduced: boolean): void {
  canyonScene?.setReducedMotion(reduced);
}

interface ActiveDrag {
  sourceType: 'row' | 'spare';
  sourceRow?: number;
  truckId: string;
  label: string;
  startX: number;
  startY: number;
  pointerId: number;
  originRect: DOMRect;
  started: boolean;
  hoveredRow: number | null;
  autoScrollRaf: number | null;
  lastClientX: number;
  lastClientY: number;
}

export function renderBoardView(container: HTMLElement, fx: FxOverlay): void {
  const snap = state.snapshot;
  if (!snap) {
    container.innerHTML = `<div class="panel"><div class="empty-state"><p class="empty-desc">Loading schedule...</p></div></div>`;
    return;
  }

  if (isEmptyYard(snap)) {
    destroyBoardView();
    renderOnboarding(container);
    return;
  }

  const counts = computeBoardCounts(snap);
  const filtered = filterBoardRows(snap, state.boardFilter, state.search);
  const attentionRows = snap.rows
    .map((row, index) => ({ row, index, issues: snap.issues[index] ?? [] }))
    .filter(({ issues }) => issues.some((i) => i.severity === 'Error' || i.severity === 'Warning'));

  const pct = counts.total > 0 ? Math.round((counts.assigned / counts.total) * 100) : 0;
  // Decorative 7-day bar rhythm reflecting assignment load
  const barHeights = [34, 46, 40, 54, 48, 58, Math.max(18, Math.round((pct / 100) * 66))];

  // Preserve scroll position and search focus across re-renders
  const prevList = container.querySelector('.board-list') as HTMLElement | null;
  const prevScrollTop = prevList?.scrollTop ?? 0;
  const prevSearchFocused = document.activeElement?.id === 'board-search-input';
  const prevSearchSel = prevSearchFocused
    ? ((document.activeElement as HTMLInputElement).selectionStart ?? state.search.length)
    : 0;

  if (dragCleanup) {
    dragCleanup();
    dragCleanup = null;
  }

  container.innerHTML = `
    <div class="hero-grid">
      <section class="canyon-hero" aria-label="Schedule header">
        <canvas class="canyon-canvas" id="board-canyon-canvas"></canvas>
        <div class="canyon-overlay">
          <div class="canyon-brand-line">
            ${icon('truck', 15)}
            <span>Dispatch board</span>
            <span style="opacity:.5;">·</span>
            <span class="tabular">${escapeHtml(state.date)}</span>
          </div>
          <div>
            <h1 class="canyon-title">${escapeHtml(formatDateHeading(state.date))}</h1>
          </div>
          <div class="date-controls">
            <button type="button" class="date-pill" id="btn-prev-day" aria-label="Previous day" style="padding:0 10px;">
              ${icon('chevronLeft', 15)}
            </button>
            <button type="button" class="date-pill" id="btn-date-picker" aria-haspopup="dialog">
              ${icon('calendar', 14)}
              <span>${escapeHtml(formatDatePill(state.date))}</span>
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
            <span class="big">${counts.assigned}</span>
            <span class="total">/ ${counts.total}</span>
          </div>
          <div class="summary-bars" aria-hidden="true">
            ${barHeights.map((h) => `<span class="summary-bar" style="height:${h}px;"></span>`).join('')}
          </div>
        </div>
        <div class="summary-meta">
          ${counts.spares} spare${counts.spares === 1 ? '' : 's'} · ${counts.spareSleepers} sleeper${counts.spareSleepers === 1 ? '' : 's'} · ${counts.unassigned} open
        </div>
      </aside>
    </div>

    <!-- Clickable counter strip -->
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px;" role="tablist" aria-label="Filter assignments">
      ${counterChip('all', 'All rows', counts.total, 'neutral')}
      ${counterChip('assigned', 'Assigned', counts.assigned, 'mint')}
      ${counterChip('unassigned', 'Unassigned', counts.unassigned, counts.unassigned > 0 ? 'amber' : 'neutral')}
      ${counterChip('errors', 'Errors', counts.errors, counts.errors > 0 ? 'danger' : 'neutral')}
      ${counterChip('warnings', 'Warnings', counts.warnings, counts.warnings > 0 ? 'amber' : 'neutral')}
      ${counterChip('priority', snap.data.settings.priority_tour_label || 'Priority', counts.priority, 'violet')}
      ${counterChip('locked', 'Locked', counts.locked, 'neutral')}
    </div>

    <div class="board-grid">
      <section class="panel" aria-label="Driver assignments">
        <div class="panel-header">
          <div class="panel-title-group">
            <h2 class="panel-title">Assignments</h2>
            <span class="panel-subtitle">${filtered.length} of ${counts.total} shown</span>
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
              <option value="all"${state.boardFilter === 'all' ? ' selected' : ''}>All rows</option>
              <option value="assigned"${state.boardFilter === 'assigned' ? ' selected' : ''}>Assigned</option>
              <option value="unassigned"${state.boardFilter === 'unassigned' ? ' selected' : ''}>Unassigned</option>
              <option value="errors"${state.boardFilter === 'errors' ? ' selected' : ''}>Errors</option>
              <option value="warnings"${state.boardFilter === 'warnings' ? ' selected' : ''}>Warnings</option>
              <option value="flagged"${state.boardFilter === 'flagged' ? ' selected' : ''}>Flagged</option>
              <option value="priority"${state.boardFilter === 'priority' ? ' selected' : ''}>Priority</option>
              <option value="locked"${state.boardFilter === 'locked' ? ' selected' : ''}>Locked</option>
            </select>

            <button type="button" class="btn btn-ghost btn-icon" id="btn-undo" title="Undo (Ctrl+Z)" aria-label="Undo"${snap.can_undo ? '' : ' disabled'}>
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

        <div class="board-list" id="board-list" role="list">
          ${
            filtered.length === 0
              ? `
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
            </div>`
              : filtered
                  .map(({ row, index, issues }) => {
                    const sev = getRowSeverity(issues);
                    const truckId = row.truck.trim().toUpperCase();
                    const truck = truckId ? snap.data.fleet[truckId] : undefined;
                    const isFlash = state.swapFlashRows.has(index);
                    const isSelected = state.selectedRowIndex === index;
                    const statusBadge = (() => {
                      if (issues.length === 0) {
                        return `<span class="badge status-badge badge-mint" title="Ready">${icon('check', 12)}<span class="badge-text">Ready</span></span>`;
                      }
                      const first = issues[0];
                      const fullTitle = issues.map((i) => i.message).join(' · ');
                      const compactLabel = first.message.split(/\s*[•·]\s*/)[0]?.trim() || first.message;
                      const cls =
                        sev === 'error'
                          ? 'badge-danger'
                          : sev === 'warning'
                            ? 'badge-amber'
                            : 'badge-neutral';
                      return `<span class="badge status-badge ${cls}" title="${escapeHtml(fullTitle)}">${icon('alert', 12)}<span class="badge-text">${escapeHtml(compactLabel)}</span></span>`;
                    })();

                    return `
                <div
                  class="board-row${row.locked ? ' is-locked' : ''}${isFlash ? ' is-swap-flash' : ''}"
                  data-row-index="${index}"
                  role="listitem"
                  tabindex="0"
                  style="${isSelected ? 'background:rgba(255,180,56,0.06);' : ''}"
                >
                  <span class="row-index">${index + 1}</span>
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
                    <button type="button" class="btn btn-ghost btn-icon btn-sm" data-row-menu="${index}" aria-label="Row actions for ${escapeHtml(row.name || `row ${index + 1}`)}" title="Quick replace & actions">
                      ${icon('moreVertical', 14)}
                    </button>
                  </div>
                </div>`;
                  })
                  .join('')
          }
        </div>
      </section>

      <aside style="display:flex;flex-direction:column;gap:16px;">
        <section class="panel spare-rack" aria-label="Spare trucks">
          <div class="panel-header" style="padding:14px 16px;">
            <div class="panel-title-group">
              <h2 class="panel-title" style="font-size:15px;">Spare trucks</h2>
              <span class="panel-subtitle">${counts.spares}</span>
            </div>
            <span class="badge badge-neutral">${counts.spareSleepers} sleeper${counts.spareSleepers === 1 ? '' : 's'}</span>
          </div>
          <div class="spare-list">
            ${
              snap.spares.length === 0
                ? `<div class="empty-state" style="padding:24px 16px;">
                     <p class="empty-desc">No active spares left for this day.</p>
                   </div>`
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
                    <div>
                      <div class="spare-card-id">${escapeHtml(id)}</div>
                      <div class="spare-card-meta">${escapeHtml(t?.make || 'Unit')}${t?.is_sleeper ? ' · Sleeper' : ' · Day cab'}</div>
                    </div>
                    <div style="display:flex;align-items:center;gap:6px;">
                      ${t?.flagged ? `<span class="badge badge-amber" style="height:20px;font-size:10px;padding:0 6px;">Flag</span>` : ''}
                      <span style="color:var(--text-muted);">${icon('grip', 15)}</span>
                    </div>
                  </div>`;
                    })
                    .join('')
            }
          </div>
          <div class="spare-footer">
            <button type="button" class="btn" id="btn-copy-spares" style="width:100%;">
              ${icon('copy', 14)}
              <span>Copy spare list</span>
            </button>
          </div>
        </section>

        ${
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
            : ''
        }
      </aside>
    </div>

    <!-- Mobile floating Add row button (< 860px) -->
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
  `;

  // Mount or re-attach CanyonScene
  const canvas = container.querySelector('#board-canyon-canvas') as HTMLCanvasElement | null;
  if (canvas) {
    if (canyonScene) {
      canyonScene.destroy();
      canyonScene = null;
    }
    try {
      canyonScene = new CanyonScene(canvas, { reducedMotion: state.reduceMotion });
    } catch {
      // Ignore in headless test environments without 2D canvas
    }
  }

  // Restore scroll & search focus
  const nextList = container.querySelector('#board-list') as HTMLElement | null;
  if (nextList) nextList.scrollTop = prevScrollTop;
  if (prevSearchFocused) {
    const searchEl = container.querySelector('#board-search-input') as HTMLInputElement | null;
    if (searchEl) {
      searchEl.focus();
      searchEl.setSelectionRange(prevSearchSel, prevSearchSel);
    }
  }

  // Bind controls
  container.querySelector('#btn-prev-day')?.addEventListener('click', () => void stepDate(-1));
  container.querySelector('#btn-next-day')?.addEventListener('click', () => void stepDate(1));
  container.querySelector('#btn-date-picker')?.addEventListener('click', (e) => {
    openCalendarPopover(e.currentTarget as HTMLElement);
  });

  container.querySelector('#board-search-input')?.addEventListener('input', (e) => {
    setSearch((e.target as HTMLInputElement).value);
  });
  container.querySelector('#board-filter-select')?.addEventListener('change', (e) => {
    const next = (e.target as HTMLSelectElement).value as BoardFilter;
    state.boardFilter = next;
    window.dispatchEvent(new CustomEvent('ys:render'));
  });
  container.querySelectorAll('[data-counter-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setBoardFilter((btn as HTMLElement).dataset.counterFilter as BoardFilter);
    });
  });

  container.querySelector('#btn-undo')?.addEventListener('click', () => void doUndo());
  container.querySelector('#btn-add-row')?.addEventListener('click', () => {
    openRowComposerModal({ mode: 'add', insertAfterIndex: state.selectedRowIndex });
  });
  container.querySelector('#mobile-fab-add-row')?.addEventListener('click', () => {
    openRowComposerModal({ mode: 'add', insertAfterIndex: state.selectedRowIndex });
  });
  container.querySelector('#empty-add-row')?.addEventListener('click', () => {
    openRowComposerModal({ mode: 'add' });
  });
  container.querySelector('#btn-paste-sheet')?.addEventListener('click', () => openPasteSheetModal('table'));
  container.querySelector('#empty-paste')?.addEventListener('click', () => openPasteSheetModal('table'));
  container.querySelector('#empty-clear-filter')?.addEventListener('click', () => {
    state.search = '';
    state.boardFilter = 'all';
    window.dispatchEvent(new CustomEvent('ys:render'));
  });
  container.querySelector('#btn-auto-assign')?.addEventListener('click', () => void doAutoAssign(true));
  container.querySelector('#btn-copy-trucks')?.addEventListener('click', () => void doCopyTrucks());
  container.querySelector('#btn-copy-spares')?.addEventListener('click', () => void doCopySpares());

  // Shift+wheel horizontal scroll on board list
  nextList?.addEventListener(
    'wheel',
    (e: WheelEvent) => {
      if (e.shiftKey && Math.abs(e.deltaY) > 0) {
        nextList.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    },
    { passive: false }
  );

  // Row selection, double-click edit, keyboard Enter edit, right-click menu
  container.querySelectorAll('.board-row').forEach((el) => {
    const rowEl = el as HTMLElement;
    const idx = Number(rowEl.dataset.rowIndex);
    rowEl.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      selectRow(idx);
    });
    rowEl.addEventListener('dblclick', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      openRowComposerModal({ mode: 'edit', rowIndex: idx });
    });
    rowEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target === rowEl) {
        e.preventDefault();
        openRowComposerModal({ mode: 'edit', rowIndex: idx });
      } else if (e.key === 'Delete' && e.target === rowEl) {
        e.preventDefault();
        void doDeleteRow(idx);
      } else if (e.key.toLowerCase() === 'l' && e.target === rowEl) {
        const r = snap.rows[idx];
        if (r) void doUpdateRow(idx, { locked: !r.locked });
      }
    });
    rowEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openQuickReplaceMenu(e.clientX, e.clientY, idx);
    });
  });

  // ⋮ Row menu buttons
  container.querySelectorAll('[data-row-menu]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number((btn as HTMLElement).dataset.rowMenu);
      const rect = (btn as HTMLElement).getBoundingClientRect();
      openQuickReplaceMenu(rect.right - 228, rect.bottom + 4, idx);
    });
  });

  // Needs attention jump buttons
  container.querySelectorAll('[data-jump-row]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number((btn as HTMLElement).dataset.jumpRow);
      selectRow(idx);
      const target = container.querySelector(`.board-row[data-row-index="${idx}"]`) as HTMLElement | null;
      if (target) {
        target.scrollIntoView({ behavior: state.reduceMotion ? 'auto' : 'smooth', block: 'center' });
        target.classList.add('is-swap-flash');
        setTimeout(() => target.classList.remove('is-swap-flash'), 680);
      }
    });
  });

  // 3D hover-tilt on spare cards
  container.querySelectorAll('.spare-card').forEach((card) => {
    const el = card as HTMLElement;
    el.addEventListener('pointermove', (e) => {
      if (state.reduceMotion) return;
      const r = el.getBoundingClientRect();
      const px = (e.clientX - r.left) / Math.max(1, r.width) - 0.5;
      const py = (e.clientY - r.top) / Math.max(1, r.height) - 0.5;
      el.style.transform = `perspective(500px) rotateX(${(-py * 8).toFixed(2)}deg) rotateY(${(px * 10).toFixed(2)}deg) translateY(-1px)`;
    });
    el.addEventListener('pointerleave', () => {
      el.style.transform = '';
    });
  });

  // Pointer drag-and-drop with FxOverlay + edge auto-scroll
  setupDragAndDrop(container, fx);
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
    const edge = 60;
    let delta = 0;
    let dir: 'up' | 'down' | null = null;

    if (y >= rect.top && y < rect.top + edge && boardList.scrollTop > 0) {
      delta = -8;
      dir = 'up';
    } else if (
      y <= rect.bottom &&
      y > rect.bottom - edge &&
      boardList.scrollTop + boardList.clientHeight < boardList.scrollHeight
    ) {
      delta = 8;
      dir = 'down';
    }

    if (delta !== 0 && dir) {
      boardList.scrollTop += delta;
      fx.setEdgeScrollBadge(dir, {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      });
      drag.autoScrollRaf = requestAnimationFrame(updateEdgeScroll);
    } else {
      drag.autoScrollRaf = null;
      fx.setEdgeScrollBadge(null);
    }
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
        const pill = container.querySelector(`.truck-pill[data-drag-row="${drag.sourceRow}"]`);
        pill?.classList.add('is-dragging');
      }
    }

    if (!drag.started) return;

    // Detect hovered row
    const elUnder = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
    const rowEl = elUnder?.closest('.board-row') as HTMLElement | null;
    const targetIdx = rowEl ? Number(rowEl.dataset.rowIndex) : null;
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
      x: e.clientX,
      y: e.clientY,
      label: drag.label,
      valid: targetIdx === null || isValid,
    });

    if (drag.autoScrollRaf === null) {
      updateEdgeScroll();
    }
  };

  const onPointerUp = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const finished = drag;
    drag = null;

    stopAutoScroll();
    clearHover();
    fx.setDragPill(null);
    document.body.style.userSelect = '';
    container.querySelectorAll('.truck-pill.is-dragging').forEach((el) => {
      el.classList.remove('is-dragging');
    });

    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);

    if (!finished.started) {
      // Short click on empty truck pill opens row editor
      if (finished.sourceType === 'row' && typeof finished.sourceRow === 'number' && !finished.truckId) {
        openRowComposerModal({ mode: 'edit', rowIndex: finished.sourceRow });
      }
      return;
    }

    if (
      finished.hoveredRow !== null &&
      (finished.sourceType === 'spare' || finished.hoveredRow !== finished.sourceRow)
    ) {
      const targetIdx = finished.hoveredRow;
      fx.spawnSparks(e.clientX, e.clientY, 16);
      void (async () => {
        const res =
          finished.sourceType === 'spare'
            ? await doSwapOrReplace(targetIdx, { truckId: finished.truckId })
            : await doSwapOrReplace(targetIdx, { sourceRow: finished.sourceRow });

        if (res) {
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
      // Parabolic return flight back to origin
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

  const beginDrag = (e: PointerEvent, payload: Omit<ActiveDrag, 'started' | 'hoveredRow' | 'autoScrollRaf' | 'lastClientX' | 'lastClientY'>): void => {
    if (e.button !== 0) return;
    if (drag) return;
    drag = {
      ...payload,
      started: false,
      hoveredRow: null,
      autoScrollRaf: null,
      lastClientX: e.clientX,
      lastClientY: e.clientY,
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('pointercancel', onPointerUp, { passive: true });
  };

  container.querySelectorAll('.truck-pill[data-drag-row]').forEach((el) => {
    el.addEventListener('pointerdown', (e) => {
      const btn = e.currentTarget as HTMLElement;
      const idx = Number(btn.dataset.dragRow);
      const truckId = btn.dataset.truckId ?? '';
      if (!truckId) return;
      beginDrag(e as PointerEvent, {
        sourceType: 'row',
        sourceRow: idx,
        truckId,
        label: truckId,
        startX: (e as PointerEvent).clientX,
        startY: (e as PointerEvent).clientY,
        pointerId: (e as PointerEvent).pointerId,
        originRect: btn.getBoundingClientRect(),
      });
    });
  });

  container.querySelectorAll('.spare-card[data-drag-spare]').forEach((el) => {
    el.addEventListener('pointerdown', (e) => {
      const card = e.currentTarget as HTMLElement;
      const truckId = card.dataset.dragSpare ?? '';
      if (!truckId) return;
      beginDrag(e as PointerEvent, {
        sourceType: 'spare',
        truckId,
        label: truckId,
        startX: (e as PointerEvent).clientX,
        startY: (e as PointerEvent).clientY,
        pointerId: (e as PointerEvent).pointerId,
        originRect: card.getBoundingClientRect(),
      });
    });
  });

  dragCleanup = () => {
    stopAutoScroll();
    fx.setDragPill(null);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);
  };
}
