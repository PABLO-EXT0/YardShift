import { bindTeamWebBoardRevision, isTeamWeb, webRead } from '../team-web-api';
import { getCarryoverDateLabel } from '../carryover-date';
export { getCarryoverDateLabel } from '../carryover-date';
// Central reactive state store and pure helpers for YardShift.

import {
  addAssignmentRow,
  autoAssign,
  bulkSetTruckStatus,
  checkForUpdates,
  copySpares,
  copyTrucks,
  deleteAssignmentRow,
  deleteTruck,
  getBoard,
  importIssues,
  importLegacyV05,
  installUpdate,
  isTauriRuntime,
  listBackups,
  loadPreviewData,
  parseAndApplySheet,
  reorderAssignmentRow,
  writeClipboardText,
  restoreBackup,
  setRowsAlertMuted,
  swapOrReplace,
  syncCreatePairingOffer,
  syncGetStatus,
  syncNow,
  syncPair,
  syncStartServer,
  syncStopServer,
  syncUnpair,
  testNtfyNotification,
  undo,
  updateAssignmentRow,
  updateSettings,
  upsertTruck,
} from '../api';
import type {
  AddAssignmentRowInput,
  AssignmentRow,
  BoardSnapshot,
  BulkSetTruckStatusInput,
  DispatchSettings,
  MergeSummary,
  MutationResult,
  PairingOffer,
  PasteMode,
  RowIssue,
  SyncStatus,
  Truck,
  UpdateAssignmentRowInput,
  UpdateInfo,
  ViewId,
} from '../types';

export type BoardFilter =
  | 'all'
  | 'assigned'
  | 'unassigned'
  | 'errors'
  | 'warnings'
  | 'flagged'
  | 'priority'
  | 'locked';

export type FleetFilter =
  | 'all'
  | 'Active'
  | 'OnHold'
  | 'Down'
  | 'flagged'
  | 'sleeper'
  | 'daycab'
  | 'unavailable';

export type FleetSortKey = 'id' | 'make' | 'cab' | 'status' | 'flags';

export interface ToastItem {
  id: number;
  message: string;
  variant: 'default' | 'accent' | 'danger';
  actionLabel?: string;
  onAction?: () => void;
}

export interface BoardCounts {
  total: number;
  assigned: number;
  unassigned: number;
  errors: number;
  warnings: number;
  flagged: number;
  priority: number;
  locked: number;
  carryover: number;
  spares: number;
  spareSleepers: number;
}

export interface FilteredBoardRow {
  row: AssignmentRow;
  index: number;
  issues: RowIssue[];
}

export interface RankedSpare {
  id: string;
  truck: Truck;
  eligible: boolean;
  hint: string;
  score: number;
}

export interface AppState {
  view: ViewId;
  date: string;
  snapshot: BoardSnapshot | null;
  loading: boolean;
  busy: boolean;
  savedLabel: string;
  error: string | null;
  search: string;
  boardFilter: BoardFilter;
  selectedRowIndex: number | null;
  selectedRowIndices: Set<number>;
  lastSelectedRowIndex: number | null;
  fleetSearch: string;
  fleetFilter: FleetFilter;
  fleetSortKey: FleetSortKey;
  fleetSortDir: 'asc' | 'desc';
  selectedTruckIds: Set<string>;
  reduceMotion: boolean;
  swapFlashRows: Set<number>;
  toasts: ToastItem[];
  backups: string[];
  backupsLoading: boolean;
  syncStatus: SyncStatus | null;
  pairingOffer: PairingOffer | null;
  updateInfo: UpdateInfo | null;
  updateBusy: boolean;
  lastIssuesSummary: string[];
  appVersion: string;
}

// ── Date helpers ─────────────────────────────────────────────────────────────

export function todayIso(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseIsoDate(iso: string): Date {
  const parts = iso.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) {
    return new Date();
  }
  return new Date(parts[0], parts[1] - 1, parts[2]);
}

export function addDaysIso(iso: string, deltaDays: number): string {
  const d = parseIsoDate(iso);
  d.setDate(d.getDate() + deltaDays);
  return todayIso(d);
}

export function formatDateHeading(iso: string, today = todayIso()): string {
  if (iso === today) return 'Today';
  if (iso === addDaysIso(today, 1)) return 'Tomorrow';
  if (iso === addDaysIso(today, -1)) return 'Yesterday';
  const d = parseIsoDate(iso);
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

export function formatDatePill(iso: string, today = todayIso()): string {
  const d = parseIsoDate(iso);
  const full = d.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  if (iso === today) return `Today, ${full}`;
  if (iso === addDaysIso(today, 1)) return `Tomorrow, ${full}`;
  if (iso === addDaysIso(today, -1)) return `Yesterday, ${full}`;
  return full;
}

export function getCalendarWindow(centerIso: string, days = 14): Array<{
  iso: string;
  dayLabel: string;
  dateNum: string;
  isToday: boolean;
}> {
  const today = todayIso();
  const startOffset = -Math.floor(days / 2) + 2;
  const result = [];
  for (let i = 0; i < days; i++) {
    const iso = addDaysIso(centerIso, startOffset + i);
    const d = parseIsoDate(iso);
    result.push({
      iso,
      dayLabel: d.toLocaleDateString(undefined, { weekday: 'short' }).slice(0, 2),
      dateNum: String(d.getDate()),
      isToday: iso === today,
    });
  }
  return result;
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function initials(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return '—';
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return 'Recently';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function isEmptyYard(snapshot: BoardSnapshot | null): boolean {
  if (!snapshot) return false;
  const fleetCount = Object.keys(snapshot.data.fleet).length;
  const anyRows = Object.values(snapshot.data.days).some((day) => day.rows.length > 0);
  return fleetCount === 0 && !anyRows;
}

export function matchesPriorityRegex(route: string, regexRaw: string): boolean {
  const raw = regexRaw.trim();
  if (!raw || !route.trim()) return false;
  try {
    const flags = raw.startsWith('(?i)') ? 'i' : '';
    const pattern = raw.replace(/^\(\?i\)/, '');
    return new RegExp(pattern, flags).test(route.trim());
  } catch {
    return false;
  }
}

export function getRowSeverity(issues: RowIssue[]): 'error' | 'warning' | 'info' | 'ok' {
  if (issues.some((i) => i.severity === 'Error')) return 'error';
  if (issues.some((i) => i.severity === 'Warning')) return 'warning';
  if (issues.some((i) => i.severity === 'Info')) return 'info';
  return 'ok';
}


export function computeBoardCounts(snapshot: BoardSnapshot | null): BoardCounts {
  if (!snapshot) {
    return {
      total: 0,
      assigned: 0,
      unassigned: 0,
      errors: 0,
      warnings: 0,
      flagged: 0,
      priority: 0,
      locked: 0,
      carryover: 0,
      spares: 0,
      spareSleepers: 0,
    };
  }

  let assigned = 0;
  let unassigned = 0;
  let errors = 0;
  let warnings = 0;
  let flagged = 0;
  let priority = 0;
  let locked = 0;
  let carryover = 0;

  snapshot.rows.forEach((row, idx) => {
    const truckId = row.truck.trim().toUpperCase();
    if (truckId) assigned += 1;
    else unassigned += 1;

    if (row.priority_tour) priority += 1;
    if (row.locked) locked += 1;
    if (getCarryoverDateLabel(row.route, snapshot.date) !== null) carryover += 1;

    const issues = snapshot.issues[idx] ?? [];
    if (issues.some((i) => i.severity === 'Error')) errors += 1;
    if (issues.some((i) => i.severity === 'Warning')) warnings += 1;

    const truck = truckId ? snapshot.data.fleet[truckId] : undefined;
    if (truck?.flagged || issues.some((i) => i.code === 'flagged_unit')) {
      flagged += 1;
    }
  });
  carryover += snapshot.carryover_rows.length;

  return {
    total: snapshot.rows.length,
    assigned,
    unassigned,
    errors,
    warnings,
    flagged,
    priority,
    locked,
    carryover,
    spares: snapshot.spares.length,
    spareSleepers: snapshot.spare_sleepers,
  };
}

export function filterBoardRows(
  snapshot: BoardSnapshot | null,
  filter: BoardFilter,
  search: string
): FilteredBoardRow[] {
  if (!snapshot) return [];
  const q = search.trim().toLowerCase();

  return snapshot.rows
    .map((row, index) => ({
      row,
      index,
      issues: snapshot.issues[index] ?? [],
    }))
    .filter(({ row, issues }) => {
      if (q) {
        const hay = `${row.name} ${row.truck} ${row.route} ${row.cycle} ${row.time}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }

      const truckId = row.truck.trim().toUpperCase();
      const truck = truckId ? snapshot.data.fleet[truckId] : undefined;

      switch (filter) {
        case 'assigned':
          return Boolean(truckId);
        case 'unassigned':
          return !truckId;
        case 'errors':
          return issues.some((i) => i.severity === 'Error');
        case 'warnings':
          return issues.some((i) => i.severity === 'Warning');
        case 'flagged':
          return Boolean(truck?.flagged) || issues.some((i) => i.code === 'flagged_unit');
        case 'priority':
          return row.priority_tour;
        case 'locked':
          return row.locked;
        case 'all':
        default:
          return true;
      }
    });
}

export function filterFleetTrucks(
  fleet: Record<string, Truck>,
  filter: FleetFilter,
  search: string,
  sortKey: FleetSortKey = 'id',
  sortDir: 'asc' | 'desc' = 'asc'
): Truck[] {
  const q = search.trim().toLowerCase();
  return Object.values(fleet)
    .filter((truck) => {
      if (q) {
        const hay = `${truck.id} ${truck.make} ${truck.note} ${truck.tags.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      switch (filter) {
        case 'Active':
          return truck.status === 'Active';
        case 'OnHold':
          return truck.status === 'OnHold';
        case 'Down':
          return truck.status === 'Down';
        case 'flagged':
          return truck.flagged;
        case 'sleeper':
          return truck.is_sleeper;
        case 'daycab':
          return !truck.is_sleeper;
        case 'unavailable':
          return truck.status === 'OnHold' || truck.status === 'Down';
        case 'all':
        default:
          return true;
      }
    })
    .sort((a, b) => {
      const pin = (a.status === 'OnHold' ? 0 : 1) - (b.status === 'OnHold' ? 0 : 1);
      if (pin !== 0) return pin;
      const dir = sortDir === 'desc' ? -1 : 1;
      const statusRank = (t: Truck): number => (t.status === 'OnHold' ? 0 : t.status === 'Down' ? 1 : 2);
      const flagRank = (t: Truck): number => (t.flagged ? 2 : 0) + (t.note ? 1 : 0);
      let c = 0;
      switch (sortKey) {
        case 'make':
          c = (a.make || '').localeCompare(b.make || '');
          break;
        case 'cab':
          c = Number(b.is_sleeper) - Number(a.is_sleeper);
          break;
        case 'status':
          c = statusRank(a) - statusRank(b);
          break;
        case 'flags':
          c = flagRank(a) - flagRank(b);
          break;
        default:
          c = a.id.localeCompare(b.id);
      }
      if (c !== 0) return c * dir;
      return a.id.localeCompare(b.id);
    });
}

export function rankEligibleSpares(
  snapshot: BoardSnapshot | null,
  row: Partial<AssignmentRow>
): RankedSpare[] {
  if (!snapshot) return [];
  const fleet = snapshot.data.fleet;
  const settings = snapshot.data.settings;
  const spareSet = new Set(snapshot.spares.map((id) => id.toUpperCase()));
  const priority = Boolean(row.priority_tour);
  const driverName = (row.name ?? '').trim().toLowerCase();
  const driverRule = settings.driver_rules.find(
    (r) => r.driver_name.trim().toLowerCase() === driverName
  );
  const preferredPrefix = settings.preferred_priority_tag_or_prefix.trim().toUpperCase();

  return snapshot.spares
    .map((id) => fleet[id])
    .filter((t): t is Truck => Boolean(t))
    .map((truck) => {
      const reasons: string[] = [];
      let eligible = true;
      let score = 0;

      if (truck.status !== 'Active') {
        eligible = false;
        reasons.push(truck.status === 'OnHold' ? 'On hold' : 'Down');
        score -= 100;
      }
      if (priority && settings.priority_requires_sleeper && !truck.is_sleeper) {
        eligible = false;
        reasons.push('Needs sleeper');
        score -= 60;
      }
      if (!priority && truck.is_sleeper) {
        if (driverRule?.exclude_sleeper_on_primary) {
          eligible = false;
          reasons.push('Sleeper excluded');
          score -= 50;
        } else if (snapshot.spare_sleepers <= settings.sleeper_reserve_count) {
          reasons.push('Sleeper reserve');
          score -= 15;
        }
      }
      if (driverRule) {
        if (
          driverRule.preferred_unit &&
          driverRule.preferred_unit.toUpperCase() === truck.id.toUpperCase()
        ) {
          score += 40;
          reasons.unshift('Preferred unit');
        }
        if (
          driverRule.allowed_makes.length > 0 &&
          !driverRule.allowed_makes.some((m) => m.toLowerCase() === truck.make.toLowerCase())
        ) {
          eligible = false;
          reasons.push('Make restricted');
          score -= 40;
        }
        if (
          driverRule.exclude_prefixes.some((p) =>
            truck.id.toUpperCase().startsWith(p.toUpperCase())
          )
        ) {
          eligible = false;
          reasons.push('Prefix excluded');
          score -= 40;
        }
      }
      if (priority && preferredPrefix) {
        const matchesPref =
          truck.id.toUpperCase().startsWith(preferredPrefix) ||
          truck.tags.some((t) => t.toUpperCase() === preferredPrefix);
        if (matchesPref) {
          score += 25;
          reasons.unshift('Priority match');
        }
      }
      if (priority && truck.is_sleeper) {
        score += 20;
      }
      if (!priority && !truck.is_sleeper) {
        score += 10;
      }
      if (truck.flagged) {
        score -= 10;
        reasons.push('Flagged');
      }
      if (spareSet.has(truck.id.toUpperCase()) && reasons.length === 0) {
        reasons.push(truck.is_sleeper ? 'Sleeper spare' : 'Day cab spare');
      }

      return {
        id: truck.id,
        truck,
        eligible,
        hint: reasons.join(' · ') || 'Ready',
        score,
      };
    })
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

// ── Reactive Store ───────────────────────────────────────────────────────────

const PREF_REDUCED_MOTION_KEY = 'yardshift_reduced_motion';

function readInitialReducedMotion(): boolean {
  try {
    const saved = localStorage.getItem(PREF_REDUCED_MOTION_KEY);
    if (saved === 'true') return true;
    if (saved === 'false') return false;
  } catch {
    // ignore storage errors
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return false;
}

let nextToastId = 1;
const listeners = new Set<() => void>();
const flashTimers = new Map<number, number>();
let onMotionPrefChange: ((reduced: boolean) => void) | null = null;

export const state: AppState = {
  view: 'board',
  date: todayIso(),
  snapshot: null,
  loading: false,
  busy: false,
  savedLabel: 'Saved',
  error: null,
  search: '',
  boardFilter: 'all',
  selectedRowIndex: null,
  selectedRowIndices: new Set<number>(),
  lastSelectedRowIndex: null,
  fleetSearch: '',
  fleetFilter: 'all',
  fleetSortKey: 'id',
  fleetSortDir: 'asc',
  selectedTruckIds: new Set<string>(),
  reduceMotion: readInitialReducedMotion(),
  swapFlashRows: new Set<number>(),
  toasts: [],
  backups: [],
  backupsLoading: false,
  syncStatus: null,
  pairingOffer: null,
  updateInfo: null,
  updateBusy: false,
  lastIssuesSummary: [],
  appVersion: '0.1.10',
};

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setMotionPrefListener(cb: (reduced: boolean) => void): void {
  onMotionPrefChange = cb;
}

export function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function syncReducedMotionClass(): void {
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('reduce-motion', state.reduceMotion);
  }
}

export function toggleReduceMotion(explicit?: boolean): void {
  state.reduceMotion = typeof explicit === 'boolean' ? explicit : !state.reduceMotion;
  try {
    localStorage.setItem(PREF_REDUCED_MOTION_KEY, String(state.reduceMotion));
  } catch {
    // ignore
  }
  syncReducedMotionClass();
  onMotionPrefChange?.(state.reduceMotion);
  notify();
}

export function emitStatus(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('ys:status'));
}

function emitToasts(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('ys:toasts'));
}

export function showToast(
  message: string,
  variant: 'default' | 'accent' | 'danger' = 'default',
  options?: { actionLabel?: string; onAction?: () => void; durationMs?: number }
): number {
  const id = nextToastId++;
  state.toasts.push({
    id,
    message,
    variant,
    actionLabel: options?.actionLabel,
    onAction: options?.onAction,
  });
  if (state.toasts.length > 1) state.toasts.splice(0, state.toasts.length - 1);
  emitToasts();

  const duration = options?.durationMs ?? (options?.actionLabel ? 8000 : 3000);
  if (typeof window !== 'undefined') {
    window.setTimeout(() => {
      dismissToast(id);
    }, duration);
  }
  return id;
}

export function dismissToast(id: number): void {
  const idx = state.toasts.findIndex((t) => t.id === id);
  if (idx >= 0) {
    state.toasts.splice(idx, 1);
    emitToasts();
  }
}

function triggerRowFlash(indices: number[]): void {
  if (typeof window === 'undefined' || indices.length === 0) return;
  for (const idx of indices) {
    state.swapFlashRows.add(idx);
    const existing = flashTimers.get(idx);
    if (existing) window.clearTimeout(existing);
    const timer = window.setTimeout(() => {
      state.swapFlashRows.delete(idx);
      flashTimers.delete(idx);
      const rowEl = document.querySelector(`.board-row[data-row-index="${idx}"]`);
      rowEl?.classList.remove('is-swap-flash');
    }, 660);
    flashTimers.set(idx, timer);
  }
}

function applyMutation(res: MutationResult, date = state.date, flashRows?: number[]): void {
  const dayRows = res.data.days[date]?.rows ?? [];
  const assignedSet = new Set(dayRows.map((r) => r.truck.trim().toUpperCase()).filter(Boolean));
  state.snapshot = {
    date,
    data: res.data,
    preferences_revision: res.preferences_revision,
    rows: dayRows,
    carryover_rows: res.carryover_rows ?? state.snapshot?.carryover_rows ?? [],
    issues: res.issues,
    spares: res.spares.filter((id) => !assignedSet.has(id.trim().toUpperCase())),
    spare_sleepers: res.spare_sleepers,
    can_undo: res.can_undo,
    preview_mode: !isTauriRuntime() && !isTeamWeb(),
  };
  state.savedLabel = 'Saved';
  emitStatus();
  if (flashRows && flashRows.length > 0) {
    triggerRowFlash(flashRows);
  }
  notify();
}

async function runAction<T>(fn: () => Promise<T>, label?: string): Promise<T | null> {
  if (isTeamWeb() && (state.busy || state.loading)) return null;
  state.busy = true;
  if (label) state.savedLabel = label;
  state.error = null;
  emitStatus();
  try {
    return await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.error = msg;
    state.savedLabel = 'Attention';
    emitStatus();
    showToast(msg, 'danger', { durationMs: 4500 });
    return null;
  } finally {
    state.busy = false;
    emitStatus();
  }
}

export function setView(view: ViewId): void {
  if (state.view === view) return;
  state.view = view;
  notify();
  if (view === 'rules' && !isTeamWeb()) {
    void doLoadBackups();
  }
}

export function setSearch(q: string): void {
  state.search = q;
  notify();
}

export function setBoardFilter(filter: BoardFilter): void {
  state.boardFilter = state.boardFilter === filter && filter !== 'all' ? 'all' : filter;
  notify();
}

export function setFleetSearch(q: string): void {
  state.fleetSearch = q;
  notify();
}

export function setFleetFilter(filter: FleetFilter): void {
  state.fleetFilter = filter;
  state.selectedTruckIds.clear();
  notify();
}

export function setFleetSort(key: FleetSortKey): void {
  if (state.fleetSortKey === key) {
    state.fleetSortDir = state.fleetSortDir === 'asc' ? 'desc' : 'asc';
  } else {
    state.fleetSortKey = key;
    state.fleetSortDir = 'asc';
  }
  notify();
}

export function toggleTruckSelection(id: string): void {
  if (state.selectedTruckIds.has(id)) {
    state.selectedTruckIds.delete(id);
  } else {
    state.selectedTruckIds.add(id);
  }
  notify();
}

export function setAllVisibleTruckSelection(ids: string[], selected: boolean): void {
  if (selected) {
    ids.forEach((id) => state.selectedTruckIds.add(id));
  } else {
    ids.forEach((id) => state.selectedTruckIds.delete(id));
  }
  notify();
}

export function selectRow(index: number | null): void {
  state.selectedRowIndex = index;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ys:selection', { detail: index }));
  }
}

export function toggleBoardRowSelection(
  rowIndex: number,
  opts: { range?: boolean; multi?: boolean } = {}
): void {
  if (opts.range && state.lastSelectedRowIndex !== null) {
    const start = Math.min(state.lastSelectedRowIndex, rowIndex);
    const end = Math.max(state.lastSelectedRowIndex, rowIndex);
    for (let i = start; i <= end; i += 1) {
      state.selectedRowIndices.add(i);
    }
    state.selectedRowIndex = rowIndex;
  } else if (opts.multi) {
    if (state.selectedRowIndices.has(rowIndex)) {
      state.selectedRowIndices.delete(rowIndex);
    } else {
      state.selectedRowIndices.add(rowIndex);
    }
    state.lastSelectedRowIndex = rowIndex;
    state.selectedRowIndex = rowIndex;
  } else {
    if (state.selectedRowIndices.size === 1 && state.selectedRowIndices.has(rowIndex)) {
      state.selectedRowIndices.clear();
      state.lastSelectedRowIndex = null;
    } else {
      state.selectedRowIndices.clear();
      state.selectedRowIndices.add(rowIndex);
      state.lastSelectedRowIndex = rowIndex;
    }
    state.selectedRowIndex = rowIndex;
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ys:selection', { detail: state.selectedRowIndex }));
  }
}

export function clearBoardRowSelection(): void {
  if (state.selectedRowIndices.size === 0 && state.lastSelectedRowIndex === null) return;
  state.selectedRowIndices.clear();
  state.lastSelectedRowIndex = null;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ys:selection', { detail: state.selectedRowIndex }));
  }
}

bindTeamWebBoardRevision(() => state.snapshot?.date === state.date ? state.snapshot?.data.revision : undefined);

let teamLoadSequence = 0;
export async function loadBoard(date = state.date): Promise<void> {
  const teamLoad = isTeamWeb() ? ++teamLoadSequence : 0;
  state.loading = true;
  state.error = null;
  state.date = date;
  notify();
  try {
    const snapshot = await getBoard(date);
    if (teamLoad && teamLoad !== teamLoadSequence) return;
    state.snapshot = snapshot;
    state.savedLabel = 'Saved';
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.error = msg;
    showToast(msg, 'danger');
  } finally {
    if (!teamLoad || teamLoad === teamLoadSequence) {
      state.loading = false;
      notify();
    }
  }
}

export function loadFictionalPreview(): void {
  if (isTauriRuntime() || isTeamWeb()) return;
  state.snapshot = loadPreviewData(state.date);
  state.boardFilter = 'all';
  state.search = '';
  state.selectedRowIndices.clear();
  state.lastSelectedRowIndex = null;
  state.savedLabel = 'Preview';
  showToast('Fictional preview loaded', 'accent');
  notify();
}

export async function changeDate(date: string): Promise<void> {
  if (isTeamWeb() && state.busy) return;
  state.selectedRowIndex = null;
  state.selectedRowIndices.clear();
  state.lastSelectedRowIndex = null;
  await loadBoard(date);
}

export async function stepDate(deltaDays: number): Promise<void> {
  await changeDate(addDaysIso(state.date, deltaDays));
}

export async function doAddRow(
  row: Partial<AssignmentRow>,
  index?: number
): Promise<boolean> {
  const input: AddAssignmentRowInput = { date: state.date, row, index };
  const res = await runAction(() => addAssignmentRow(input), 'Saving...');
  if (!res) return false;
  const targetIdx =
    typeof index === 'number' && index >= 0 ? index : (res.data.days[state.date]?.rows.length ?? 1) - 1;
  state.selectedRowIndex = targetIdx;
  applyMutation(res, state.date, [targetIdx]);
  showToast(res.message || 'Row added', 'accent', {
    actionLabel: !isTeamWeb() || res.can_undo ? 'Undo' : undefined,
    onAction: () => {
      void doUndo();
    },
  });
  return true;
}

export async function doUpdateRow(
  rowIndex: number,
  patch: Partial<AssignmentRow>,
  confirmException = false
): Promise<boolean> {
  const input: UpdateAssignmentRowInput = {
    date: state.date,
    row_index: rowIndex,
    patch,
    confirm_exception: confirmException,
  };
  const res = await runAction(() => updateAssignmentRow(input), 'Saving...');
  if (!res) return false;
  applyMutation(res, state.date, [rowIndex]);
  if (!confirmException) showToast('Saved', 'default');
  return true;
}

export async function doDeleteRow(rowIndex: number): Promise<boolean> {
  const rowName = state.snapshot?.rows[rowIndex]?.name || 'row';
  const res = await runAction(
    () => deleteAssignmentRow({ date: state.date, row_index: rowIndex }),
    'Saving...'
  );
  if (!res) return false;
  if (state.selectedRowIndex === rowIndex) state.selectedRowIndex = null;
  state.selectedRowIndices.clear();
  state.lastSelectedRowIndex = null;
  applyMutation(res, state.date);
  showToast(`Removed ${rowName}`, 'default', {
    actionLabel: !isTeamWeb() || res.can_undo ? 'Undo' : undefined,
    onAction: () => {
      void doUndo();
    },
  });
  return true;
}

export async function doSetRowsAlertMuted(rowIndices: number[], muted: boolean): Promise<boolean> {
  const rowCount = state.snapshot?.rows.length ?? 0;
  const unique = Array.from(new Set(rowIndices.filter((i) => i >= 0 && i < rowCount)));
  if (unique.length === 0) return false;
  const res = await runAction(
    () => setRowsAlertMuted({ date: state.date, row_indices: unique, muted }),
    'Saving...'
  );
  if (!res) return false;
  state.selectedRowIndices.clear();
  state.lastSelectedRowIndex = null;
  applyMutation(res, state.date, unique);
  const count = unique.length;
  const fallbackMsg = muted
    ? count === 1
      ? 'Arrival alert muted'
      : `Muted ${count} arrival alerts`
    : count === 1
      ? 'Arrival alert restored'
      : `Restored ${count} arrival alerts`;
  showToast(res.message || fallbackMsg, 'default', {
    actionLabel: !isTeamWeb() || res.can_undo ? 'Undo' : undefined,
    onAction: () => {
      void doUndo();
    },
  });
  return true;
}

export async function doSwapOrReplace(
  targetRow: number,
  options: { sourceRow?: number | null; truckId?: string | null; force?: boolean }
): Promise<MutationResult | null> {
  const res = await runAction(
    () =>
      swapOrReplace({
        date: state.date,
        target_row: targetRow,
        source_row: options.sourceRow ?? null,
        truck_id: options.truckId ?? null,
        force: options.force ?? false,
      }),
    'Saving...'
  );
  if (!res) return null;
  const flash = [targetRow];
  if (typeof options.sourceRow === 'number') flash.push(options.sourceRow);
  applyMutation(res, state.date, flash);
  showToast(res.message || 'Assignment updated', 'accent', {
    actionLabel: !isTeamWeb() || res.can_undo ? 'Undo' : undefined,
    onAction: () => {
      void doUndo();
    },
  });
  return res;
}

export async function doAutoAssign(fillEmptyOnly = false): Promise<boolean> {
  const res = await runAction(
    () => autoAssign({ date: state.date, fill_empty_only: fillEmptyOnly }),
    'Assigning...'
  );
  if (!res) return false;
  applyMutation(res, state.date);
  showToast(res.message || 'Auto-assign complete', 'accent', {
    actionLabel: !isTeamWeb() || res.can_undo ? 'Undo' : undefined,
    onAction: () => {
      void doUndo();
    },
  });
  return true;
}

export async function doUndo(): Promise<boolean> {
  if (!state.snapshot?.can_undo) return false;
  const res = await runAction(() => undo(state.date), 'Undoing...');
  if (!res) return false;
  applyMutation(res, state.date);
  showToast(res.message || 'Undone', 'default');
  return true;
}

async function copyWithFallback(
  text: string,
  noun: 'truck' | 'spare',
  _anchorId: string
): Promise<void> {
  try {
    await writeClipboardText(text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('ys:copy-fallback', {
          detail: { title: `Copy ${noun}s`, text, reason },
        })
      );
    }
    return;
  }
  if (isTeamWeb() && noun === 'spare') {
    showToast('Copied spare list to clipboard', 'accent');
    return;
  }
  const count = text.split('\n').filter((l) => l.trim().length > 0).length;
  showToast(`Copied ${count} ${noun}${count === 1 ? '' : 's'} to clipboard`, 'accent');
}

export async function doCopyTrucks(): Promise<void> {
  const text = await runAction(() => copyTrucks({ date: state.date }));
  if (text === null) return;
  await copyWithFallback(text, 'truck', 'btn-copy-trucks');
}

export async function doCopySpares(): Promise<void> {
  const text = await runAction(() => copySpares({ date: state.date }));
  if (text === null) return;
  await copyWithFallback(text, 'spare', 'btn-copy-spares');
}

export async function doReorderRow(fromIndex: number, toIndex: number): Promise<boolean> {
  const len = state.snapshot?.rows.length ?? 0;
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= len || toIndex >= len) {
    return false;
  }
  const res = await runAction(
    () => reorderAssignmentRow({ date: state.date, from_index: fromIndex, to_index: toIndex }),
    'Saving...'
  );
  if (!res) return false;
  if (state.selectedRowIndex === fromIndex) state.selectedRowIndex = toIndex;
  applyMutation(res, state.date);
  showToast(`Moved to place ${toIndex + 1}`, 'default', {
    actionLabel: !isTeamWeb() || res.can_undo ? 'Undo' : undefined,
    onAction: () => {
      void doUndo();
    },
  });
  return true;
}

export async function doPasteSheet(mode: PasteMode, text: string): Promise<boolean> {
  const res = await runAction(
    () => parseAndApplySheet({ date: state.date, mode, text }),
    'Importing...'
  );
  if (!res) return false;
  applyMutation(res, state.date);
  showToast(res.message || 'Sheet imported', 'accent', {
    actionLabel: !isTeamWeb() || res.can_undo ? 'Undo' : undefined,
    onAction: () => {
      void doUndo();
    },
  });
  return true;
}

export async function doImportIssues(
  text: string,
  keepBlockedIds?: string[],
  pinBlockedIds?: string[]
): Promise<MutationResult | null> {
  const res = await runAction(
    () =>
      importIssues({
        text,
        date: state.date,
        keep_blocked_ids: keepBlockedIds,
        pin_blocked_ids: pinBlockedIds,
      }),
    'Importing...'
  );
  if (!res) return null;
  state.lastIssuesSummary = res.changes ?? [];
  applyMutation(res, state.date);
  showToast(res.message || 'Issues imported', 'accent');
  return res;
}

export async function doUpsertTruck(truck: Truck): Promise<boolean> {
  const res = await runAction(() => upsertTruck({ truck, date: state.date }), 'Saving...');
  if (!res) return false;
  applyMutation(res, state.date);
  showToast(res.message || `Saved ${truck.id}`, 'accent');
  return true;
}

export async function doDeleteTruck(truckId: string): Promise<boolean> {
  const res = await runAction(() => deleteTruck({ truck_id: truckId, date: state.date }), 'Saving...');
  if (!res) return false;
  state.selectedTruckIds.delete(truckId);
  applyMutation(res, state.date);
  showToast(res.message || `Removed ${truckId}`, 'default', {
    actionLabel: !isTeamWeb() || res.can_undo ? 'Undo' : undefined,
    onAction: () => {
      void doUndo();
    },
  });
  return true;
}

export async function doBulkStatus(input: BulkSetTruckStatusInput): Promise<boolean> {
  const res = await runAction(() => bulkSetTruckStatus({ ...input, date: state.date }), 'Updating...');
  if (!res) return false;
  state.selectedTruckIds.clear();
  applyMutation(res, state.date);
  showToast(res.message || 'Fleet updated', 'accent');
  return true;
}

export async function doUpdateSettings(
  settings: DispatchSettings,
  opts?: { silent?: boolean }
): Promise<boolean> {
  const res = await runAction(() => updateSettings({ settings, date: state.date }), 'Saving...');
  if (!res) return false;
  if (opts?.silent) {
    const dayRows = res.data.days[state.date]?.rows ?? [];
    const assignedSet = new Set(dayRows.map((r) => r.truck.trim().toUpperCase()).filter(Boolean));
    state.snapshot = {
      date: state.date,
      data: res.data,
      preferences_revision: res.preferences_revision,
      rows: dayRows,
      carryover_rows: res.carryover_rows ?? state.snapshot?.carryover_rows ?? [],
      issues: res.issues,
      spares: res.spares.filter((id) => !assignedSet.has(id.trim().toUpperCase())),
      spare_sleepers: res.spare_sleepers,
      can_undo: res.can_undo,
      preview_mode: !isTauriRuntime() && !isTeamWeb(),
    };
    state.savedLabel = 'Saved';
    emitStatus();
    return true;
  }
  applyMutation(res, state.date);
  showToast('Saved', 'accent');
  return true;
}

export async function doTestNtfy(serverUrl: string, topic: string, priority: number): Promise<boolean> {
  try {
    const msg = await testNtfyNotification({ server_url: serverUrl, topic, priority });
    showToast(msg || 'Test alert sent', 'accent');
    return true;
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'danger', { durationMs: 4500 });
    return false;
  }
}

export async function doLoadBackups(): Promise<void> {
  state.backupsLoading = true;
  notify();
  try {
    state.backups = await listBackups();
  } catch {
    state.backups = [];
  } finally {
    state.backupsLoading = false;
    notify();
  }
}

export async function doRestoreBackup(name: string): Promise<boolean> {
  const res = await runAction(() => restoreBackup({ name, date: state.date }), 'Restoring...');
  if (!res) return false;
  applyMutation(res, state.date);
  showToast(`Restored ${name}`, 'accent');
  await doLoadBackups();
  return true;
}

export async function doImportLegacyV05(json: string): Promise<boolean> {
  if (isTeamWeb()) {
    const preview = await runAction(
      () => webRead<{ trucks: number; days: number; rows: number; retention_days: number }>('preview_initial_import', { json }),
      'Reviewing import...'
    );
    if (!preview) return false;
    const message = `Import ${preview.trucks} trucks and ${preview.rows} assignments across ${preview.days} days into this empty team workspace? Everyone on the team will be able to see the imported data. Days outside the current ${preview.retention_days}-day retention period won’t be imported.`;
    if (!window.confirm(message)) {
      state.savedLabel = 'Saved';
      emitStatus();
      return false;
    }
  }
  const res = await runAction(() => importLegacyV05({ json, date: state.date }), 'Importing...');
  if (!res) return false;
  applyMutation(res, state.date);
  showToast(res.message || 'Legacy fleet imported', 'accent');
  return true;
}

// ── Sync actions ─────────────────────────────────────────────────────────────

export async function doLoadSyncStatus(): Promise<void> {
  try {
    state.syncStatus = await syncGetStatus();
    notify();
  } catch {
    // keep current state
  }
}

export async function doStartSyncServer(): Promise<void> {
  const status = await runAction(() => syncStartServer(), 'Starting sync...');
  if (!status) return;
  state.syncStatus = status;
  state.savedLabel = 'Saved';
  showToast('Sync server started', 'accent');
  notify();
}

export async function doStopSyncServer(): Promise<void> {
  const status = await runAction(() => syncStopServer(), 'Stopping sync...');
  if (!status) return;
  state.syncStatus = status;
  state.savedLabel = 'Saved';
  showToast('Sync server stopped', 'default');
  notify();
}

export async function doCreatePairingOffer(): Promise<PairingOffer | null> {
  const offer = await runAction(() => syncCreatePairingOffer());
  if (!offer) return null;
  state.pairingOffer = offer;
  notify();
  return offer;
}

export async function doPairDevice(qrJson: string, deviceName?: string): Promise<boolean> {
  const status = await runAction(() => syncPair({ qr_json: qrJson, device_name: deviceName }));
  if (!status) return false;
  state.syncStatus = status;
  showToast('Device paired', 'accent');
  notify();
  return true;
}

export async function doUnpairDevice(deviceId: string): Promise<void> {
  const status = await runAction(() => syncUnpair({ device_id: deviceId }));
  if (!status) return;
  state.syncStatus = status;
  showToast('Device unpaired', 'default');
  notify();
}

export async function doSyncNow(deviceId?: string): Promise<MergeSummary | null> {
  const summary = await runAction(() => syncNow({ device_id: deviceId }), 'Syncing...');
  if (!summary) return null;
  await doLoadSyncStatus();
  await loadBoard(state.date);
  if (summary.changed) {
    showToast(
      `Synced (${summary.trucks_added + summary.trucks_updated} trucks, ${summary.days_added + summary.days_updated} days)`,
      'accent'
    );
  } else {
    showToast('Already up to date', 'default');
  }
  return summary;
}

// ── Updates actions ──────────────────────────────────────────────────────────

export async function doCheckUpdates(): Promise<void> {
  state.updateBusy = true;
  notify();
  try {
    state.updateInfo = await checkForUpdates();
    if (state.updateInfo.available && state.updateInfo.latest_version) {
      showToast(`Update ${state.updateInfo.latest_version} available`, 'accent');
    } else {
      showToast('You are on the latest version', 'default');
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Update check failed', 'danger');
  } finally {
    state.updateBusy = false;
    notify();
  }
}

export async function doInstallUpdate(): Promise<void> {
  state.updateBusy = true;
  notify();
  try {
    const res = await installUpdate();
    showToast(res.message, res.started ? 'accent' : 'default');
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Update install failed', 'danger');
  } finally {
    state.updateBusy = false;
    notify();
  }
}

export async function runFix(fn: () => Promise<MutationResult>): Promise<void> {
  const res = await runAction(fn, 'Saving...');
  if (!res) return;
  applyMutation(res, state.date);
  showToast(res.message, 'accent', { actionLabel: res.can_undo ? 'Undo' : undefined, onAction: () => void doUndo() });
}
