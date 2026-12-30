// Fleet Manager view — filterable inventory, bulk status updates, issue import.

import {
  openBulkPasteTrucksModal,
  openImportIssuesModal,
  openTruckModal,
} from '../components/modals';
import { icon } from '../icons';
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
import type { TruckStatus } from '../types';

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

function ariaSort(key: FleetSortKey): string {
  if (state.fleetSortKey !== key) return 'none';
  return state.fleetSortDir === 'asc' ? 'ascending' : 'descending';
}

function sortBtn(key: FleetSortKey, label: string): string {
  const active = state.fleetSortKey === key;
  const arrow = !active ? '↕' : state.fleetSortDir === 'asc' ? '↑' : '↓';
  return `<button type="button" class="sort-btn${active ? ' is-active' : ''}" data-fleet-sort="${key}">${label}<span class="sort-ind" aria-hidden="true">${arrow}</span></button>`;
}

export function renderFleetView(container: HTMLElement): void {
  const snap = state.snapshot;
  if (!snap) {
    container.innerHTML = `<div class="panel au-spot"><div class="empty-state"><p class="empty-desc">Loading fleet...</p></div></div>`;
    return;
  }

  const fleet = snap.data.fleet;
  const allTrucks = Object.values(fleet);
  const trucks = filterFleetTrucks(fleet, state.fleetFilter, state.fleetSearch, state.fleetSortKey, state.fleetSortDir);
  const selectedIds = [...state.selectedTruckIds].filter((id) => Boolean(fleet[id]));
  const allVisibleSelected =
    trucks.length > 0 && trucks.every((t) => state.selectedTruckIds.has(t.id));

  const prevFocused = document.activeElement?.id === 'fleet-search-input';
  const prevSel = prevFocused
    ? ((document.activeElement as HTMLInputElement).selectionStart ?? state.fleetSearch.length)
    : 0;

  const pinnedCount = allTrucks.filter((t) => t.pinned_status).length;
  const holdCount = allTrucks.filter((t) => t.status === 'OnHold').length;
  const downCount = allTrucks.filter((t) => t.status === 'Down').length;
  const cleanCount = allTrucks.filter((t) => t.status === 'Active' && !t.flagged).length;

  container.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;">
      <div>
        <h1 style="margin:0;font-size:24px;font-weight:700;letter-spacing:-0.02em;">Fleet</h1>
        <p style="margin:4px 0 0;font-size:13px;color:var(--text-muted);" class="tabular">
          ${allTrucks.length} total · ${allTrucks.filter((t) => t.status === 'Active').length} active · ${allTrucks.filter((t) => t.is_sleeper).length} sleepers
        </p>
      </div>
      <div class="toolbar">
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
      <div class="horizon-kpi-card au-spot${pinnedCount > 0 ? ' is-sky' : ' is-neutral'}">
        <div class="kpi-label">Pinned holds</div>
        <div class="kpi-value tabular">${pinnedCount}</div>
        <div class="kpi-sub">Locked during imports</div>
      </div>
      <div class="horizon-kpi-card au-spot${holdCount > 0 ? ' is-amber' : ' is-neutral'}">
        <div class="kpi-label">On hold</div>
        <div class="kpi-value tabular">${holdCount}</div>
        <div class="kpi-sub">Awaiting clearance</div>
      </div>
      <div class="horizon-kpi-card au-spot${downCount > 0 ? ' is-rose' : ' is-neutral'}">
        <div class="kpi-label">Down</div>
        <div class="kpi-value tabular">${downCount}</div>
        <div class="kpi-sub">Out of service</div>
      </div>
      <div class="horizon-kpi-card au-spot is-mint">
        <div class="kpi-label">Clean</div>
        <div class="kpi-value tabular">${cleanCount}</div>
        <div class="kpi-sub">Active &amp; unflagged</div>
      </div>
    </div>

    <div class="card au-spot" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;padding:12px 14px;">
      <div style="display:flex;gap:6px;flex-wrap:wrap;" role="tablist" aria-label="Fleet filters">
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

    <section class="panel au-spot" aria-label="Fleet trucks table">
      ${
        selectedIds.length > 0
          ? `
        <div class="bulk-bar">
          <span style="font-size:13px;font-weight:600;" class="tabular">${selectedIds.length} selected</span>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-sm" data-bulk-status="Active">Set Active</button>
            <button type="button" class="btn btn-sm" data-bulk-status="OnHold">Set On hold</button>
            <button type="button" class="btn btn-sm" data-bulk-status="Down">Set Down</button>
            <button type="button" class="btn btn-sm" id="bulk-clear-flag">Clear flag</button>
            <button type="button" class="btn btn-ghost btn-sm" id="bulk-deselect">Deselect</button>
          </div>
        </div>`
          : ''
      }

      ${
        trucks.length === 0
          ? `
        <div class="empty-state">
          <div class="empty-icon">${icon('truck', 20)}</div>
          <h2 class="empty-title">${allTrucks.length === 0 ? 'No trucks in fleet yet' : 'No matching trucks'}</h2>
          <p class="empty-desc">${
            allTrucks.length === 0
              ? 'Add your first truck or paste a list of unit IDs to get started.'
              : 'Clear your search or choose another status filter.'
          }</p>
          ${
            allTrucks.length === 0
              ? `<button type="button" class="btn btn-primary" id="fleet-empty-add">${icon('plus', 15)} Add truck</button>`
              : `<button type="button" class="btn" id="fleet-clear-filter">Show all trucks</button>`
          }
        </div>`
          : `
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width:40px;">
                  <input type="checkbox" id="fleet-select-all" aria-label="Select all visible trucks"${allVisibleSelected ? ' checked' : ''} />
                </th>
                <th aria-sort="${ariaSort('id')}">${sortBtn('id', 'Unit ID')}</th>
                <th aria-sort="${ariaSort('make')}">${sortBtn('make', 'Make')}</th>
                <th aria-sort="${ariaSort('cab')}">${sortBtn('cab', 'Cab')}</th>
                <th aria-sort="${ariaSort('status')}">${sortBtn('status', 'Status')}</th>
                <th aria-sort="${ariaSort('flags')}">${sortBtn('flags', 'Flags &amp; note')}</th>
                <th style="text-align:right;">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${trucks
                .map((truck, i) => {
                  const statusBadge =
                    truck.status === 'Active'
                      ? '<span class="badge badge-mint">Active</span>'
                      : truck.status === 'OnHold'
                        ? '<span class="badge badge-amber">On hold</span>'
                        : '<span class="badge badge-danger">Down</span>';
                  const checked = state.selectedTruckIds.has(truck.id);

                  return `
                <tr class="is-entering" style="animation-delay:${Math.min(i, 12) * 20}ms;">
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
                      ${truck.flagged ? `<span class="badge badge-amber">${icon('alert', 11)} ${escapeHtml(snap.data.settings.issue_flag_label || 'Flagged')}</span>` : ''}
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
                .join('')}
            </tbody>
          </table>
        </div>`
      }
    </section>
  `;

  if (prevFocused) {
    const searchEl = container.querySelector('#fleet-search-input') as HTMLInputElement | null;
    if (searchEl) {
      searchEl.focus();
      searchEl.setSelectionRange(prevSel, prevSel);
    }
  }

  container.querySelector('#fleet-add-truck')?.addEventListener('click', () => openTruckModal());
  container.querySelector('#fleet-empty-add')?.addEventListener('click', () => openTruckModal());
  container.querySelector('#fleet-paste-trucks')?.addEventListener('click', () => openBulkPasteTrucksModal());
  container.querySelector('#fleet-import-issues')?.addEventListener('click', () => openImportIssuesModal());

  container.querySelector('#fleet-search-input')?.addEventListener('input', (e) => {
    setFleetSearch((e.target as HTMLInputElement).value);
  });

  container.querySelectorAll('[data-fleet-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setFleetFilter((btn as HTMLElement).dataset.fleetFilter as FleetFilter);
    });
  });

  container.querySelectorAll('[data-fleet-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setFleetSort((btn as HTMLElement).dataset.fleetSort as FleetSortKey);
    });
  });

  container.querySelector('#fleet-clear-filter')?.addEventListener('click', () => {
    state.fleetSearch = '';
    setFleetFilter('all');
  });

  container.querySelector('#fleet-select-all')?.addEventListener('change', (e) => {
    setAllVisibleTruckSelection(
      trucks.map((t) => t.id),
      (e.target as HTMLInputElement).checked
    );
  });

  container.querySelectorAll('[data-select-truck]').forEach((cb) => {
    cb.addEventListener('change', () => {
      toggleTruckSelection((cb as HTMLElement).dataset.selectTruck!);
    });
  });

  container.querySelectorAll('[data-bulk-status]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const status = (btn as HTMLElement).dataset.bulkStatus as TruckStatus;
      void doBulkStatus({ truck_ids: selectedIds, status });
    });
  });

  container.querySelector('#bulk-clear-flag')?.addEventListener('click', () => {
    void doBulkStatus({ truck_ids: selectedIds, status: 'Active', flagged: false });
  });

  container.querySelector('#bulk-deselect')?.addEventListener('click', () => {
    state.selectedTruckIds.clear();
    window.dispatchEvent(new CustomEvent('ys:render'));
  });

  container.querySelectorAll('[data-edit-truck]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = (btn as HTMLElement).dataset.editTruck!;
      const truck = fleet[id];
      if (truck) openTruckModal(truck);
    });
  });

  container.querySelectorAll('[data-delete-truck]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = (btn as HTMLElement).dataset.deleteTruck!;
      void doDeleteTruck(id);
    });
  });
}
