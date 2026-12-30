// Fleet Manager view — persistent shell, filterable inventory, bulk status updates, issue import.

import {
  openBulkPasteTrucksModal,
  openImportIssuesModal,
  openTruckModal,
} from '../components/modals';
import { icon } from '../icons';
import { renderTruckHistoryView } from './truck-history';

let showingTruckHistory = false;
import {
  doBulkStatus,
  doDeleteTruck,
  escapeHtml,
  filterFleetTrucks,
  setAllVisibleTruckSelection,
  setFleetFilter,
  setFleetSearch,
  setFleetSort,
  state,
  toggleTruckSelection,
} from '../state/store';
import type { FleetFilter, FleetSortKey } from '../state/store';
import type { Truck, TruckStatus } from '../types';

const FILTERS: Array<{ id: FleetFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'Active', label: 'Active' },
  { id: 'OnHold', label: 'On hold' },
  { id: 'Down', label: 'Down' },
  { id: 'flagged', label: 'Flagged' },
  { id: 'sleeper', label: 'Sleepers' },
  { id: 'daycab', label: 'Day cabs' },
  { id: 'unavailable', label: 'Unavailable' },
];

let lastRowsSignature = '';
let lastVisibleIds: string[] = [];

function ariaSort(key: FleetSortKey): string {
  if (state.fleetSortKey !== key) return 'none';
  return state.fleetSortDir === 'asc' ? 'ascending' : 'descending';
}

function sortIndicator(key: FleetSortKey): string {
  if (state.fleetSortKey !== key) return '↕';
  return state.fleetSortDir === 'asc' ? '↑' : '↓';
}

function sortBtn(key: FleetSortKey, label: string): string {
  const active = state.fleetSortKey === key;
  return `<button type="button" class="sort-btn${active ? ' is-active' : ''}" data-fleet-sort="${key}">${label}<span class="sort-ind" aria-hidden="true">${sortIndicator(key)}</span></button>`;
}

function buildRowsHtml(trucks: Truck[], flagLabel: string): string {
  return trucks
    .map((truck) => {
      const statusBadge =
        truck.status === 'Active'
          ? '<span class="badge badge-mint">Active</span>'
          : truck.status === 'OnHold'
            ? '<span class="badge badge-amber">On hold</span>'
            : '<span class="badge badge-danger">Down</span>';
      const checked = state.selectedTruckIds.has(truck.id);

      return `
        <tr data-truck-row="${escapeHtml(truck.id)}">
          <td>
            <input type="checkbox" data-select-truck="${escapeHtml(truck.id)}" aria-label="Select ${escapeHtml(truck.id)}"${checked ? ' checked' : ''} />
          </td>
          <td><span class="mono" style="font-weight:700;color:var(--accent);">${escapeHtml(truck.id)}</span></td>
          <td>${escapeHtml(truck.make || '—')}</td>
          <td>
            <span class="badge ${truck.is_sleeper ? 'badge-violet' : 'badge-neutral'}">${truck.is_sleeper ? 'Sleeper' : 'Day cab'}</span>
          </td>
          <td>
            <div style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;">
              ${statusBadge}
              ${truck.pinned_status ? `<span class="badge badge-locked" title="Status locked during issue imports">${icon('lock', 10)} Locked</span>` : ''}
            </div>
          </td>
          <td>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              ${truck.flagged ? `<span class="badge badge-amber">${icon('alert', 11)} ${escapeHtml(flagLabel)}</span>` : ''}
              ${truck.note ? `<span style="color:var(--text-secondary);font-size:12px;">${escapeHtml(truck.note)}</span>` : !truck.flagged ? '<span style="color:var(--text-muted);">—</span>' : ''}
            </div>
          </td>
          <td style="text-align:right;white-space:nowrap;">
            <button type="button" class="btn btn-ghost btn-icon btn-sm" data-edit-truck="${escapeHtml(truck.id)}" aria-label="Edit ${escapeHtml(truck.id)}" title="Edit truck">
              ${icon('edit', 14)}
            </button>
            <button type="button" class="btn btn-ghost btn-icon btn-sm" data-delete-truck="${escapeHtml(truck.id)}" aria-label="Delete ${escapeHtml(truck.id)}" title="Delete truck">
              ${icon('trash', 14)}
            </button>
          </td>
        </tr>`;
    })
    .join('');
}

function mountFleetShell(container: HTMLElement): HTMLElement {
  lastRowsSignature = '';
  lastVisibleIds = [];

  container.innerHTML = `
    <div data-fleet-shell="1">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;">
        <div>
          <h1 style="margin:0;font-size:24px;font-weight:700;letter-spacing:-0.02em;">Fleet</h1>
          <p id="fleet-subtitle" style="margin:4px 0 0;font-size:13px;color:var(--text-muted);" class="tabular"></p>
        </div>
        <div class="toolbar">
          <button type="button" class="btn" id="fleet-history">
            ${icon('search', 15)}
            <span>Truck history</span>
          </button>
          <button type="button" class="btn" id="fleet-import-issues">
            ${icon('upload', 15)}
            <span>Import issues</span>
          </button>
          <button type="button" class="btn" id="fleet-paste-trucks">
            ${icon('paste', 15)}
            <span>Paste trucks</span>
          </button>
          <button type="button" class="btn btn-primary" id="fleet-add-truck">
            ${icon('plus', 15)}
            <span>Add truck</span>
          </button>
        </div>
      </div>

      <div class="horizon-kpi-strip" id="fleet-kpi-strip" aria-label="Fleet telemetry">
        <div class="horizon-kpi-card is-neutral" id="fleet-kpi-pinned-card">
          <div class="kpi-label">Pinned holds</div>
          <div class="kpi-value tabular" id="fleet-kpi-pinned">0</div>
          <div class="kpi-sub">Locked during imports</div>
        </div>
        <div class="horizon-kpi-card is-neutral" id="fleet-kpi-hold-card">
          <div class="kpi-label">On hold</div>
          <div class="kpi-value tabular" id="fleet-kpi-hold">0</div>
          <div class="kpi-sub">Awaiting clearance</div>
        </div>
        <div class="horizon-kpi-card is-neutral" id="fleet-kpi-down-card">
          <div class="kpi-label">Down</div>
          <div class="kpi-value tabular" id="fleet-kpi-down">0</div>
          <div class="kpi-sub">Out of service</div>
        </div>
        <div class="horizon-kpi-card is-mint" id="fleet-kpi-clean-card">
          <div class="kpi-label">Clean</div>
          <div class="kpi-value tabular" id="fleet-kpi-clean">0</div>
          <div class="kpi-sub">Active &amp; unflagged</div>
        </div>
      </div>

      <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;padding:12px 14px;">
        <div style="display:flex;gap:6px;flex-wrap:wrap;" id="fleet-filter-tabs" role="tablist" aria-label="Fleet filters">
          ${FILTERS.map((f) => {
            const active = state.fleetFilter === f.id;
            return `<button type="button" class="btn btn-sm${active ? ' btn-primary' : ''}" data-fleet-filter="${f.id}" role="tab" aria-selected="${active ? 'true' : 'false'}">${f.label}</button>`;
          }).join('')}
        </div>
        <div class="search-wrap" style="min-width:220px;max-width:300px;width:100%;">
          ${icon('search', 14)}
          <input
            type="search"
            id="fleet-search-input"
            class="input"
            placeholder="Search ID, make, tag, note"
            value="${escapeHtml(state.fleetSearch)}"
            aria-label="Search fleet"
          />
        </div>
      </div>

      <section class="panel" aria-label="Fleet trucks table">
        <div class="bulk-bar" id="fleet-bulk-bar" hidden>
          <span style="font-size:13px;font-weight:600;" class="tabular" id="fleet-bulk-count">0 selected</span>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-sm" data-bulk-status="Active">Set Active</button>
            <button type="button" class="btn btn-sm" data-bulk-status="OnHold">Set On hold</button>
            <button type="button" class="btn btn-sm" data-bulk-status="Down">Set Down</button>
            <button type="button" class="btn btn-sm" id="bulk-clear-flag">Clear flag</button>
            <button type="button" class="btn btn-ghost btn-sm" id="bulk-deselect">Deselect</button>
          </div>
        </div>

        <div class="empty-state" id="fleet-empty-state" hidden>
          <div class="empty-icon">${icon('truck', 20)}</div>
          <h2 class="empty-title" id="fleet-empty-title">No trucks in fleet yet</h2>
          <p class="empty-desc" id="fleet-empty-desc">Add your first truck or paste a list of unit IDs to get started.</p>
          <button type="button" class="btn btn-primary" id="fleet-empty-add" hidden>${icon('plus', 15)} Add truck</button>
          <button type="button" class="btn" id="fleet-clear-filter" hidden>Show all trucks</button>
        </div>

        <div class="table-wrap" id="fleet-table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width:40px;">
                  <input type="checkbox" id="fleet-select-all" aria-label="Select all visible trucks" />
                </th>
                <th data-sort-col="id" aria-sort="ascending">${sortBtn('id', 'Unit ID')}</th>
                <th data-sort-col="make" aria-sort="none">${sortBtn('make', 'Make')}</th>
                <th data-sort-col="cab" aria-sort="none">${sortBtn('cab', 'Cab')}</th>
                <th data-sort-col="status" aria-sort="none">${sortBtn('status', 'Status')}</th>
                <th data-sort-col="flags" aria-sort="none">${sortBtn('flags', 'Flags &amp; note')}</th>
                <th style="text-align:right;">Actions</th>
              </tr>
            </thead>
            <tbody id="fleet-tbody"></tbody>
          </table>
        </div>
      </section>
    </div>
  `;

  const shell = container.querySelector('[data-fleet-shell="1"]') as HTMLElement;

  // Bind all handlers ONCE via delegation
  shell.querySelector('#fleet-history')?.addEventListener('click', () => {
    showingTruckHistory = true;
    renderTruckHistoryView(container, () => {
      showingTruckHistory = false;
      renderFleetView(container);
    });
  });
  shell.querySelector('#fleet-add-truck')?.addEventListener('click', () => openTruckModal());
  shell.querySelector('#fleet-empty-add')?.addEventListener('click', () => openTruckModal());
  shell.querySelector('#fleet-paste-trucks')?.addEventListener('click', () => openBulkPasteTrucksModal());
  shell.querySelector('#fleet-import-issues')?.addEventListener('click', () => openImportIssuesModal());

  shell.querySelector('#fleet-search-input')?.addEventListener('input', (e) => {
    setFleetSearch((e.target as HTMLInputElement).value);
  });

  shell.querySelector('#fleet-filter-tabs')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-fleet-filter]') as HTMLElement | null;
    if (!btn) return;
    setFleetFilter(btn.dataset.fleetFilter as FleetFilter);
  });

  shell.querySelector('#fleet-clear-filter')?.addEventListener('click', () => {
    state.fleetSearch = '';
    const input = shell.querySelector('#fleet-search-input') as HTMLInputElement | null;
    if (input) input.value = '';
    setFleetFilter('all');
  });

  shell.querySelector('#fleet-table-wrap thead')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('[data-fleet-sort]') as HTMLElement | null;
    if (!btn) return;
    setFleetSort(btn.dataset.fleetSort as FleetSortKey);
  });

  shell.querySelector('#fleet-select-all')?.addEventListener('change', (e) => {
    setAllVisibleTruckSelection(lastVisibleIds, (e.target as HTMLInputElement).checked);
  });

  shell.querySelector('#fleet-bulk-bar')?.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const fleet = state.snapshot?.data.fleet ?? {};
    const selectedIds = [...state.selectedTruckIds].filter((id) => Boolean(fleet[id]));
    const statusBtn = target.closest('[data-bulk-status]') as HTMLElement | null;
    if (statusBtn) {
      const status = statusBtn.dataset.bulkStatus as TruckStatus;
      void doBulkStatus({ truck_ids: selectedIds, status });
      return;
    }
    if (target.closest('#bulk-clear-flag')) {
      void doBulkStatus({ truck_ids: selectedIds, status: 'Active', flagged: false });
      return;
    }
    if (target.closest('#bulk-deselect')) {
      state.selectedTruckIds.clear();
      updateFleetView(shell);
    }
  });

  const tbody = shell.querySelector('#fleet-tbody') as HTMLElement;
  tbody.addEventListener('change', (e) => {
    const cb = (e.target as HTMLElement).closest('[data-select-truck]') as HTMLElement | null;
    if (cb) {
      toggleTruckSelection(cb.dataset.selectTruck!);
    }
  });
  tbody.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const editBtn = target.closest('[data-edit-truck]') as HTMLElement | null;
    if (editBtn) {
      const id = editBtn.dataset.editTruck!;
      const truck = state.snapshot?.data.fleet[id];
      if (truck) openTruckModal(truck);
      return;
    }
    const delBtn = target.closest('[data-delete-truck]') as HTMLElement | null;
    if (delBtn) {
      void doDeleteTruck(delBtn.dataset.deleteTruck!);
    }
  });

  return shell;
}

function updateFleetView(shell: HTMLElement): void {
  const snap = state.snapshot;
  if (!snap) return;

  const fleet = snap.data.fleet;
  const allTrucks = Object.values(fleet);
  const trucks = filterFleetTrucks(
    fleet,
    state.fleetFilter,
    state.fleetSearch,
    state.fleetSortKey,
    state.fleetSortDir
  );
  lastVisibleIds = trucks.map((t) => t.id);

  const selectedIds = [...state.selectedTruckIds].filter((id) => Boolean(fleet[id]));
  const allVisibleSelected =
    trucks.length > 0 && trucks.every((t) => state.selectedTruckIds.has(t.id));

  const activeCount = allTrucks.filter((t) => t.status === 'Active').length;
  const sleeperCount = allTrucks.filter((t) => t.is_sleeper).length;
  const pinnedCount = allTrucks.filter((t) => t.pinned_status).length;
  const holdCount = allTrucks.filter((t) => t.status === 'OnHold').length;
  const downCount = allTrucks.filter((t) => t.status === 'Down').length;
  const cleanCount = allTrucks.filter((t) => t.status === 'Active' && !t.flagged).length;

  const setText = (sel: string, text: string): void => {
    const el = shell.querySelector(sel);
    if (el && el.textContent !== text) el.textContent = text;
  };
  const setKpiTone = (sel: string, tone: 'sky' | 'amber' | 'mint' | 'rose' | 'neutral'): void => {
    const el = shell.querySelector(sel);
    if (!el) return;
    el.classList.remove('is-sky', 'is-amber', 'is-mint', 'is-rose', 'is-neutral');
    el.classList.add(`is-${tone}`);
  };

  setText('#fleet-subtitle', `${allTrucks.length} total · ${activeCount} active · ${sleeperCount} sleepers`);
  setText('#fleet-kpi-pinned', String(pinnedCount));
  setKpiTone('#fleet-kpi-pinned-card', pinnedCount > 0 ? 'sky' : 'neutral');
  setText('#fleet-kpi-hold', String(holdCount));
  setKpiTone('#fleet-kpi-hold-card', holdCount > 0 ? 'amber' : 'neutral');
  setText('#fleet-kpi-down', String(downCount));
  setKpiTone('#fleet-kpi-down-card', downCount > 0 ? 'rose' : 'neutral');
  setText('#fleet-kpi-clean', String(cleanCount));

  // Filter buttons active state
  shell.querySelectorAll<HTMLButtonElement>('[data-fleet-filter]').forEach((btn) => {
    const active = btn.dataset.fleetFilter === state.fleetFilter;
    btn.classList.toggle('btn-primary', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  // Search input sync without disturbing focus/cursor
  const searchEl = shell.querySelector('#fleet-search-input') as HTMLInputElement | null;
  if (searchEl && document.activeElement !== searchEl && searchEl.value !== state.fleetSearch) {
    searchEl.value = state.fleetSearch;
  }

  // Sort headers
  (['id', 'make', 'cab', 'status', 'flags'] as FleetSortKey[]).forEach((key) => {
    const th = shell.querySelector(`[data-sort-col="${key}"]`);
    if (th) th.setAttribute('aria-sort', ariaSort(key));
    const btn = shell.querySelector(`[data-fleet-sort="${key}"]`);
    if (btn) {
      btn.classList.toggle('is-active', state.fleetSortKey === key);
      const ind = btn.querySelector('.sort-ind');
      if (ind) ind.textContent = sortIndicator(key);
    }
  });

  // Bulk bar
  const bulkBar = shell.querySelector('#fleet-bulk-bar') as HTMLElement | null;
  if (bulkBar) {
    bulkBar.hidden = selectedIds.length === 0;
    setText('#fleet-bulk-count', `${selectedIds.length} selected`);
  }

  // Select-all checkbox
  const selectAllEl = shell.querySelector('#fleet-select-all') as HTMLInputElement | null;
  if (selectAllEl) {
    selectAllEl.checked = allVisibleSelected;
    selectAllEl.indeterminate = !allVisibleSelected && selectedIds.some((id) => lastVisibleIds.includes(id));
  }

  // Empty state vs table
  const emptyEl = shell.querySelector('#fleet-empty-state') as HTMLElement | null;
  const tableWrapEl = shell.querySelector('#fleet-table-wrap') as HTMLElement | null;
  if (trucks.length === 0) {
    if (emptyEl) emptyEl.hidden = false;
    if (tableWrapEl) tableWrapEl.hidden = true;
    setText('#fleet-empty-title', allTrucks.length === 0 ? 'No trucks in fleet yet' : 'No matching trucks');
    setText(
      '#fleet-empty-desc',
      allTrucks.length === 0
        ? 'Add your first truck or paste a list of unit IDs to get started.'
        : 'Clear your search or choose another status filter.'
    );
    const addBtn = shell.querySelector('#fleet-empty-add') as HTMLElement | null;
    const clearBtn = shell.querySelector('#fleet-clear-filter') as HTMLElement | null;
    if (addBtn) addBtn.hidden = allTrucks.length !== 0;
    if (clearBtn) clearBtn.hidden = allTrucks.length === 0;
    lastRowsSignature = '';
    return;
  }

  if (emptyEl) emptyEl.hidden = true;
  if (tableWrapEl) tableWrapEl.hidden = false;

  const flagLabel = snap.data.settings.issue_flag_label || 'Flagged';
  const rowsSig = `${flagLabel}|${trucks
    .map(
      (t) =>
        `${t.id}\x01${t.make}\x01${t.is_sleeper ? 1 : 0}\x01${t.status}\x01${t.pinned_status ? 1 : 0}\x01${t.flagged ? 1 : 0}\x01${t.note}\x01${state.selectedTruckIds.has(t.id) ? 1 : 0}`
    )
    .join('\x02')}`;

  if (rowsSig !== lastRowsSignature) {
    lastRowsSignature = rowsSig;
    const tbody = shell.querySelector('#fleet-tbody');
    if (tbody) {
      tbody.innerHTML = buildRowsHtml(trucks, flagLabel);
    }
  }
}

export function renderFleetView(container: HTMLElement): void {
  if (showingTruckHistory) {
    renderTruckHistoryView(container, () => {
      showingTruckHistory = false;
      renderFleetView(container);
    });
    return;
  }
  const snap = state.snapshot;
  if (!snap) {
    if (!container.querySelector('[data-fleet-shell="1"]')) {
      container.innerHTML = `<div class="panel"><div class="empty-state"><p class="empty-desc">Loading fleet...</p></div></div>`;
    }
    return;
  }

  let shell = container.querySelector('[data-fleet-shell="1"]') as HTMLElement | null;
  if (!shell) {
    shell = mountFleetShell(container);
  }
  updateFleetView(shell);
}
