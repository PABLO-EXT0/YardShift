import { isTeamWeb, webAction, webBoard, webRead } from './team-web-api';
import { getCarryoverDateLabel } from './carryover-date';
// Typed Tauri IPC API client for YardShift.
// Uses @tauri-apps/api/core invoke inside Tauri; falls back to a clean in-memory
// preview store in plain browsers (starts empty; optional fictional preview loader).

import { invoke } from '@tauri-apps/api/core';
import type {
  AddAssignmentRowInput,
  AlertColorToken,
  AssignmentRow,
  AutoAssignInput,
  BoardSnapshot,
  CarryoverRow,
  BulkSetTruckStatusInput,
  CopySparesInput,
  CopyTrucksInput,
  DeleteAssignmentRowInput,
  DeleteTruckInput,
  DispatchSettings,
  FleetData,
  ImportIssuesInput,
  ImportLegacyV05Input,
  IssueSeverity,
  PendingReactivation,
  PreviewImportIssuesResult,
  MergeSummary,
  MutationResult,
  PairingOffer,
  ParseAndApplySheetInput,
  RestoreBackupInput,
  RowIssue,
  SetRowsAlertMutedInput,
  SpareChoicesInput,
  SwapOrReplaceInput,
  SyncNowInput,
  SyncPairInput,
  SyncStatus,
  SyncUnpairInput,
  Truck,
  UpdateAssignmentRowInput,
  UpdateInfo,
  UpdateInstallResult,
  UpdateSettingsInput,
  UpsertTruckInput,
} from './types';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export const DEFAULT_ALERT_ORDER = [
  'truck_unavailable',
  'unknown_truck',
  'duplicate_carryover',
  'duplicate_truck',
  'sleeper_required',
  'rule_disallowed_make',
  'rule_excluded_prefix',
  'rule_day_cab_only',
  'unassigned',
  'sleeper_reserve_low',
  'flagged_unit',
  'preferred_unit_conflict',
  'duplicate_reuse_ok',
] as const;

export const ALERT_COLOR_TOKENS: readonly AlertColorToken[] = [
  'red',
  'amber',
  'orange',
  'blue',
  'purple',
  'mint',
  'neutral',
];

const VALID_ALERT_COLORS = new Set<string>(ALERT_COLOR_TOKENS);

function canonicalAlertCode(code: string): string {
  const lower = code.trim().toLowerCase();
  if (lower === 'duplicate_outside_window' || lower === 'duplicate_time_unknown') {
    return 'duplicate_truck';
  }
  if (lower === 'rule_no_sleeper_primary') {
    return 'rule_day_cab_only';
  }
  return lower;
}

export function getAlertRank(
  code: string,
  settings?: Pick<DispatchSettings, 'alert_severity_order'>
): number {
  const lower = code.trim().toLowerCase();
  const canon = canonicalAlertCode(lower);
  const order = settings?.alert_severity_order ?? [];
  if (order.length > 0) {
    const idx = order.findIndex((c) => {
      const entry = c.trim().toLowerCase();
      return entry === lower || entry === canon;
    });
    if (idx !== -1) return idx;
  }
  const fallbackIdx = (DEFAULT_ALERT_ORDER as readonly string[]).findIndex(
    (c) => c === lower || c === canon
  );
  return fallbackIdx === -1 ? Number.MAX_SAFE_INTEGER : order.length + fallbackIdx;
}

export function getAlertColor(
  code: string,
  severity: IssueSeverity,
  settings?: Pick<DispatchSettings, 'alert_colors'>
): AlertColorToken {
  const colors = settings?.alert_colors;
  if (colors) {
    const lower = code.trim().toLowerCase();
    const canon = canonicalAlertCode(lower);
    const raw = (colors[lower] ?? colors[canon] ?? '').trim().toLowerCase();
    if (VALID_ALERT_COLORS.has(raw)) {
      return raw as AlertColorToken;
    }
  }
  if (severity === 'Error') return 'red';
  if (severity === 'Warning') return 'amber';
  return 'neutral';
}

function defaultSettings(): DispatchSettings {
  return {
    primary_tour_label: 'Standard',
    priority_tour_label: 'Long-haul / Sleeper',
    priority_tour_match_regex: '(?i)solo\\s*2|long[- ]?haul|sleeper',
    priority_requires_sleeper: true,
    preferred_priority_tag_or_prefix: '',
    sleeper_reserve_count: 2,
    issue_flag_label: 'Telematics / ELD',
    reuse_hour_pairs: [
      [4, 19],
      [4, 21],
      [4, 23],
    ],
    retention_days: 14,
    driver_rules: [],
    ntfy_enabled: false,
    ntfy_server_url: 'https://ntfy.sh',
    ntfy_topic: '',
    ntfy_priority: 5,
    ntfy_lead_minutes: 0,
    ntfy_timezone: 'America/Chicago',
    hidden_issue_codes: [],
    alert_severity_order: [],
    alert_colors: {},
  };
}

function emptyFleetData(): FleetData {
  return {
    schema_version: 1,
    revision: 0,
    updated_by: 'browser-preview',
    updated_at: new Date().toISOString(),
    settings: defaultSettings(),
    fleet: {},
    days: {},
    issues_updated_at: '',
  };
}

// ── In-memory browser preview store (never used inside Tauri) ────────────────

const previewStore: {
  data: FleetData;
  undoStack: FleetData[];
  backups: Array<{ name: string; snapshot: FleetData }>;
  sync: SyncStatus;
} = {
  data: emptyFleetData(),
  undoStack: [],
  backups: [],
  sync: {
    enabled: false,
    running: false,
    device_id: 'preview-local-01',
    device_name: 'Browser preview',
    endpoint_url: 'http://127.0.0.1:0',
    port: null,
    tailscale_ip: null,
    peers: [],
    last_error: null,
    last_synced_at: null,
  },
};

function cloneData<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function pushUndo(): void {
  previewStore.undoStack.push(cloneData(previewStore.data));
  if (previewStore.undoStack.length > 30) {
    previewStore.undoStack.shift();
  }
}

function bumpRevision(): void {
  previewStore.data.revision += 1;
  previewStore.data.updated_at = new Date().toISOString();
}

function ensureDay(date: string): AssignmentRow[] {
  if (!previewStore.data.days[date]) {
    previewStore.data.days[date] = {
      rows: [],
      updated_rev: previewStore.data.revision,
      updated_at: new Date().toISOString(),
    };
  }
  return previewStore.data.days[date].rows;
}

function previewCarryovers(date: string, rows: AssignmentRow[]): CarryoverRow[] {
  const [year, month, day] = date.split('-').map(Number);
  const previousDate = new Date(Date.UTC(year, month - 1, day - 1));
  const origin = previousDate.toISOString().slice(0, 10);
  const previousRows = previewStore.data.days[origin]?.rows ?? [];
  const isSolo2 = (row: AssignmentRow): boolean => /(?:^|[^a-z0-9])solo\s*2(?:$|[^a-z0-9])/i.test(`${row.route} ${row.cycle}`);
  const originLabel = `${previousDate.getUTCMonth() + 1}/${previousDate.getUTCDate()}`;
  return previousRows.filter((row) => isSolo2(row) && row.truck.trim() && !getCarryoverDateLabel(row.route, origin)
    && !rows.some((today) => today.name.trim().toLowerCase() === row.name.trim().toLowerCase()
      && today.truck.trim().toLowerCase() === row.truck.trim().toLowerCase() && getCarryoverDateLabel(today.route, date) === originLabel))
    .map((row) => ({ row: cloneData(row), origin_date: origin }));
}

function matchesPriorityTour(route: string, settings: DispatchSettings): boolean {
  const raw = settings.priority_tour_match_regex.trim();
  if (!raw || !route.trim()) return false;
  try {
    const flags = raw.startsWith('(?i)') ? 'i' : '';
    const pattern = raw.replace(/^\(\?i\)/, '');
    return new RegExp(pattern, flags).test(route.trim());
  } catch {
    return false;
  }
}

function computePreviewSpares(rows: AssignmentRow[], fleet: Record<string, Truck>): string[] {
  const used = new Set(
    rows.map((r) => r.truck.trim().toUpperCase()).filter((id) => id.length > 0)
  );
  return Object.values(fleet)
    .filter((t) => t.status === 'Active' && !used.has(t.id.toUpperCase()))
    .map((t) => t.id)
    .sort();
}

export function computePreviewIssues(rows: AssignmentRow[], data: FleetData): RowIssue[][] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const id = r.truck.trim().toUpperCase();
    if (!id) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const spares = computePreviewSpares(rows, data.fleet);
  const spareSleepers = spares.filter((id) => data.fleet[id]?.is_sleeper).length;

  const hiddenCodes = new Set(
    (data.settings.hidden_issue_codes ?? [])
      .map((c) => c.trim().toLowerCase())
      .filter(Boolean)
  );
  const finalize = (items: RowIssue[]): RowIssue[] => {
    const visible =
      hiddenCodes.size === 0
        ? items
        : items.filter((item) => {
            const lower = item.code.trim().toLowerCase();
            const canon = canonicalAlertCode(lower);
            return !hiddenCodes.has(lower) && !hiddenCodes.has(canon);
          });
    return visible
      .map((item, idx) => ({ item, idx, rank: getAlertRank(item.code, data.settings) }))
      .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
      .map((entry) => entry.item);
  };

  return rows.map((row) => {
    const list: RowIssue[] = [];
    const id = row.truck.trim().toUpperCase();
    if (!id) {
      list.push({ severity: 'Warning', code: 'unassigned', message: 'Unassigned' });
      return finalize(list);
    }
    const truck = data.fleet[id];
    if (!truck) {
      list.push({ severity: 'Error', code: 'unknown_truck', message: 'Unknown truck' });
      return finalize(list);
    }
    if (truck.status !== 'Active') {
      const label = truck.status === 'OnHold' ? 'On hold' : 'Down';
      list.push({
        severity: 'Error',
        code: 'truck_unavailable',
        message: truck.note ? `${label} • ${truck.note}` : label,
      });
    }
    if (row.priority_tour && data.settings.priority_requires_sleeper && !truck.is_sleeper) {
      list.push({ severity: 'Error', code: 'sleeper_required', message: 'Sleeper required' });
    }
    if ((counts.get(id) ?? 0) > 1) {
      list.push({
        severity: 'Error',
        code: 'duplicate_outside_window',
        message: 'Duplicate assignment',
      });
    }
    if (truck.flagged) {
      list.push({
        severity: 'Warning',
        code: 'flagged_unit',
        message: `${data.settings.issue_flag_label} • send reminder`,
      });
    }
    if (truck.is_sleeper && !row.priority_tour && spareSleepers < data.settings.sleeper_reserve_count) {
      list.push({
        severity: 'Warning',
        code: 'sleeper_reserve_low',
        message: 'Check sleeper reserve',
      });
    }
    return finalize(list);
  });
}

function buildResult(date: string, message: string, changes?: string[]): MutationResult {
  const rows = ensureDay(date);
  const carryover_rows = previewCarryovers(date, rows);
  const spares = computePreviewSpares([...rows, ...carryover_rows.map((entry) => entry.row)], previewStore.data.fleet);
  const spareSleepers = spares.filter((id) => previewStore.data.fleet[id]?.is_sleeper).length;
  return {
    data: cloneData(previewStore.data),
    issues: computePreviewIssues(rows, previewStore.data),
    carryover_rows,
    spares,
    spare_sleepers: spareSleepers,
    can_undo: previewStore.undoStack.length > 0,
    message,
    changes,
  };
}

function buildPreviewFixture(): FleetData {
  const date = todayIso();
  const rev = 1;
  const fleetList: Truck[] = [
    { id: 'TRK-101', make: 'Kenworth', is_sleeper: false, tags: [], status: 'Active', flagged: false, note: '', updated_rev: rev },
    { id: 'TRK-102', make: 'Freightliner', is_sleeper: false, tags: [], status: 'Active', flagged: false, note: '', updated_rev: rev },
    { id: 'TRK-103', make: 'Volvo', is_sleeper: false, tags: [], status: 'Active', flagged: true, note: 'ELD check requested', updated_rev: rev },
    { id: 'TRK-104', make: 'Kenworth', is_sleeper: false, tags: [], status: 'Active', flagged: false, note: '', updated_rev: rev },
    { id: 'TRK-105', make: 'Peterbilt', is_sleeper: false, tags: [], status: 'Active', flagged: false, note: '', updated_rev: rev },
    { id: 'TRK-106', make: 'Freightliner', is_sleeper: false, tags: [], status: 'OnHold', flagged: false, note: 'Scheduled tire swap', updated_rev: rev },
    { id: 'TRK-107', make: 'Volvo', is_sleeper: false, tags: [], status: 'Down', flagged: false, note: 'Coolant sensor fault', updated_rev: rev },
    { id: 'TRK-108', make: 'Kenworth', is_sleeper: false, tags: [], status: 'Active', flagged: false, note: '', updated_rev: rev },
    { id: 'TRK-109', make: 'Freightliner', is_sleeper: false, tags: [], status: 'Active', flagged: false, note: '', updated_rev: rev },
    { id: 'PRI-201', make: 'Volvo', is_sleeper: true, tags: ['sleeper'], status: 'Active', flagged: false, note: '', updated_rev: rev },
    { id: 'PRI-204', make: 'Kenworth', is_sleeper: true, tags: ['sleeper'], status: 'Active', flagged: false, note: '', updated_rev: rev },
    { id: 'PRI-209', make: 'Peterbilt', is_sleeper: true, tags: ['sleeper'], status: 'Active', flagged: false, note: '', updated_rev: rev },
    { id: 'PRI-212', make: 'Freightliner', is_sleeper: true, tags: ['sleeper'], status: 'Active', flagged: false, note: '', updated_rev: rev },
  ];

  const fleet: Record<string, Truck> = {};
  for (const t of fleetList) {
    fleet[t.id] = t;
  }

  const rows: AssignmentRow[] = [
    { name: 'Maya Brooks', truck: 'TRK-101', time: '04:30', cycle: 'Day', route: 'Route A1', priority_tour: false, locked: false, exception_stamp: '' },
    { name: 'Elliot Hayes', truck: 'TRK-102', time: '06:00', cycle: 'Day', route: 'Route A2', priority_tour: false, locked: true, exception_stamp: '' },
    { name: 'Adam Walker', truck: 'PRI-204', time: '08:15', cycle: 'LH', route: 'Long-haul West', priority_tour: true, locked: false, exception_stamp: '' },
    { name: 'Reese Wilson', truck: 'TRK-103', time: '09:00', cycle: 'Day', route: 'Route B4', priority_tour: false, locked: false, exception_stamp: '' },
    { name: 'Jules Foster', truck: 'TRK-104', time: '11:30', cycle: 'Day', route: 'Route C1', priority_tour: false, locked: false, exception_stamp: '' },
    { name: 'Sam Carter', truck: 'PRI-201', time: '14:00', cycle: 'LH', route: 'Sleeper North', priority_tour: true, locked: false, exception_stamp: '' },
    { name: 'Alex Parker', truck: 'TRK-105', time: '16:30', cycle: 'Eve', route: 'Route D2', priority_tour: false, locked: false, exception_stamp: '' },
    { name: 'Jamie Vega', truck: '', time: '19:00', cycle: 'Eve', route: 'Route E1', priority_tour: false, locked: false, exception_stamp: '' },
  ];

  return {
    schema_version: 1,
    revision: 1,
    updated_by: 'browser-preview',
    updated_at: new Date().toISOString(),
    settings: defaultSettings(),
    fleet,
    days: {
      [date]: {
        rows,
        updated_rev: rev,
        updated_at: new Date().toISOString(),
      },
    },
    issues_updated_at: new Date().toISOString(),
  };
}

/**
 * Loads strictly fictional demo data into the browser preview store.
 * No-op when running inside Tauri so real local data is never overwritten.
 */
export function loadPreviewData(date = todayIso()): BoardSnapshot {
  if (!isTauriRuntime()) {
    pushUndo();
    previewStore.data = buildPreviewFixture();
    if (!previewStore.data.days[date]) {
      const todayRows = previewStore.data.days[todayIso()]?.rows ?? [];
      previewStore.data.days[date] = {
        rows: cloneData(todayRows),
        updated_rev: previewStore.data.revision,
        updated_at: new Date().toISOString(),
      };
    }
  }
  const rows = ensureDay(date);
  const carryover_rows = previewCarryovers(date, rows);
  const spares = computePreviewSpares([...rows, ...carryover_rows.map((entry) => entry.row)], previewStore.data.fleet);
  return {
    date,
    data: cloneData(previewStore.data),
    rows: cloneData(rows),
    carryover_rows,
    issues: computePreviewIssues(rows, previewStore.data),
    spares,
    spare_sleepers: spares.filter((id) => previewStore.data.fleet[id]?.is_sleeper).length,
    can_undo: previewStore.undoStack.length > 0,
    preview_mode: !isTauriRuntime(),
  };
}

// ── Tauri IPC Response Shapes (src-tauri/src/commands.rs) ────────────────────

interface TauriLoadStateResponse {
  data: FleetData;
  data_dir: string;
  platform: string;
  version: string;
  has_legacy_v05: boolean;
  can_undo: boolean;
}

interface TauriDayViewCounts {
  total_rows: number;
  assigned: number;
  unassigned: number;
  errors: number;
  warnings: number;
  spare_total: number;
  spare_sleepers: number;
}

interface TauriDayViewResponse {
  date: string;
  rows: AssignmentRow[];
  carryover_rows: CarryoverRow[];
  issues: RowIssue[][];
  free_spares: string[];
  counts: TauriDayViewCounts;
  can_undo: boolean;
}

interface TauriSwapOrReplaceResult {
  applied: boolean;
  needs_confirmation: boolean;
  confirmation_kind: string | null;
  reason: string | null;
  message: string;
  day: TauriDayViewResponse;
}

interface TauriImportIssuesResult {
  data: FleetData;
  changes: string[];
  can_undo: boolean;
}

interface TauriSyncStatusResponse {
  running: boolean;
  device_id: string;
  device_name: string;
  endpoint_url: string;
  port: number | null;
  tailscale_ip: string | null;
  peers: SyncStatus['peers'];
  last_error: string | null;
  last_synced_at: string | null;
}

interface TauriSyncNowResponse {
  summaries: Array<[string, MergeSummary]>;
  data: FleetData;
  message: string;
}

async function dayViewToMutationResult(
  day: TauriDayViewResponse,
  message: string,
  changes?: string[]
): Promise<MutationResult> {
  const state = await invoke<TauriLoadStateResponse>('load_state');
  return {
    data: state.data,
    issues: day.issues,
    carryover_rows: day.carryover_rows,
    spares: day.free_spares,
    spare_sleepers: day.counts.spare_sleepers,
    can_undo: day.can_undo,
    message,
    changes,
  };
}

async function fleetDataToMutationResult(
  data: FleetData,
  date: string,
  message: string,
  changes?: string[]
): Promise<MutationResult> {
  const day = await invoke<TauriDayViewResponse>('get_day_view', { date });
  return {
    data,
    issues: day.issues,
    carryover_rows: day.carryover_rows,
    spares: day.free_spares,
    spare_sleepers: day.counts.spare_sleepers,
    can_undo: day.can_undo,
    message,
    changes,
  };
}

// ── Public API ───────────────────────────────────────────────────────────────

export async function getBoard(date = todayIso()): Promise<BoardSnapshot> {
  if (isTeamWeb()) return webBoard(date);
  if (isTauriRuntime()) {
    const [state, day] = await Promise.all([
      invoke<TauriLoadStateResponse>('load_state'),
      invoke<TauriDayViewResponse>('get_day_view', { date }),
    ]);
    return {
      date: day.date,
      data: state.data,
      rows: day.rows,
      carryover_rows: day.carryover_rows,
      issues: day.issues,
      spares: day.free_spares,
      spare_sleepers: day.counts.spare_sleepers,
      can_undo: day.can_undo,
      preview_mode: false,
    };
  }
  const rows = ensureDay(date);
  const carryover_rows = previewCarryovers(date, rows);
  const spares = computePreviewSpares([...rows, ...carryover_rows.map((entry) => entry.row)], previewStore.data.fleet);
  return {
    date,
    data: cloneData(previewStore.data),
    rows: cloneData(rows),
    carryover_rows,
    issues: computePreviewIssues(rows, previewStore.data),
    spares,
    spare_sleepers: spares.filter((id) => previewStore.data.fleet[id]?.is_sleeper).length,
    can_undo: previewStore.undoStack.length > 0,
    preview_mode: true,
  };
}

export async function addAssignmentRow(input: AddAssignmentRowInput): Promise<MutationResult> {
  if (isTeamWeb()) return webAction('add_assignment_row', input.date, { ...input, row: { ...input.row, exception_stamp: undefined } });
  if (isTauriRuntime()) {
    const row: AssignmentRow = {
      name: input.row.name ?? '',
      truck: (input.row.truck ?? '').trim().toUpperCase(),
      time: input.row.time ?? '',
      cycle: input.row.cycle ?? '',
      route: input.row.route ?? '',
      priority_tour: input.row.priority_tour ?? false,
      locked: input.row.locked ?? false,
      exception_stamp: input.row.exception_stamp ?? '',
      alert_muted: input.row.alert_muted ?? false,
    };
    const day = await invoke<TauriDayViewResponse>('add_assignment_row', {
      date: input.date,
      row,
      insertIndex: input.index ?? null,
    });
    return dayViewToMutationResult(day, 'Row added');
  }
  pushUndo();
  const rows = ensureDay(input.date);
  const route = input.row.route ?? '';
  const row: AssignmentRow = {
    name: input.row.name ?? '',
    truck: (input.row.truck ?? '').trim().toUpperCase(),
    time: input.row.time ?? '',
    cycle: input.row.cycle ?? '',
    route,
    priority_tour:
      input.row.priority_tour ?? matchesPriorityTour(route, previewStore.data.settings),
    locked: input.row.locked ?? false,
    exception_stamp: input.row.exception_stamp ?? '',
    alert_muted: input.row.alert_muted ?? false,
  };
  if (typeof input.index === 'number' && input.index >= 0 && input.index <= rows.length) {
    rows.splice(input.index, 0, row);
  } else {
    rows.push(row);
  }
  bumpRevision();
  return buildResult(input.date, 'Row added');
}

export async function updateAssignmentRow(input: UpdateAssignmentRowInput): Promise<MutationResult> {
  if (isTeamWeb()) return webAction('update_assignment_row', input.date, { ...input, patch: { ...input.patch, exception_stamp: undefined } });
  if (isTauriRuntime()) {
    const current = await invoke<TauriDayViewResponse>('get_day_view', { date: input.date });
    const existing = current.rows[input.row_index];
    if (!existing) {
      throw new Error('Row not found');
    }
    const merged: AssignmentRow = {
      ...existing,
      ...input.patch,
    };
    if (input.patch.truck !== undefined) {
      merged.truck = input.patch.truck.trim().toUpperCase();
    }
    const day = await invoke<TauriDayViewResponse>('update_assignment_row', {
      date: input.date,
      index: input.row_index,
      row: merged,
    });
    return dayViewToMutationResult(day, 'Row updated');
  }
  pushUndo();
  const rows = ensureDay(input.date);
  const row = rows[input.row_index];
  if (!row) {
    throw new Error('Row not found');
  }
  Object.assign(row, input.patch);
  if (input.patch.truck !== undefined) {
    row.truck = input.patch.truck.trim().toUpperCase();
  }
  if (input.patch.route !== undefined && input.patch.priority_tour === undefined) {
    row.priority_tour = matchesPriorityTour(row.route, previewStore.data.settings);
  }
  if (input.confirm_exception) {
    row.exception_stamp = JSON.stringify([
      row.name,
      row.truck,
      row.time,
      row.route,
      row.priority_tour,
    ]);
  }
  bumpRevision();
  return buildResult(input.date, 'Row updated');
}

export async function deleteAssignmentRow(input: DeleteAssignmentRowInput): Promise<MutationResult> {
  if (isTeamWeb()) return webAction('delete_assignment_row', input.date, input);
  if (isTauriRuntime()) {
    const day = await invoke<TauriDayViewResponse>('delete_assignment_row', {
      date: input.date,
      index: input.row_index,
    });
    return dayViewToMutationResult(day, 'Row removed');
  }
  pushUndo();
  const rows = ensureDay(input.date);
  if (input.row_index >= 0 && input.row_index < rows.length) {
    rows.splice(input.row_index, 1);
  }
  bumpRevision();
  return buildResult(input.date, 'Row removed');
}

export async function setRowsAlertMuted(input: SetRowsAlertMutedInput): Promise<MutationResult> {
  if (isTeamWeb()) return webAction('set_rows_alert_muted', input.date, input);
  if (isTauriRuntime()) {
    const day = await invoke<TauriDayViewResponse>('set_rows_alert_muted', {
      date: input.date,
      rowIndices: input.row_indices,
      muted: input.muted,
    });
    const count = input.row_indices.length;
    const msg = input.muted
      ? count === 1
        ? 'Arrival alert muted'
        : `Muted ${count} arrival alerts`
      : count === 1
        ? 'Arrival alert restored'
        : `Restored ${count} arrival alerts`;
    return dayViewToMutationResult(day, msg);
  }
  const rows = ensureDay(input.date);
  const valid = input.row_indices.filter((i) => i >= 0 && i < rows.length);
  const anyChange = valid.some((i) => Boolean(rows[i].alert_muted) !== input.muted);
  if (anyChange) {
    pushUndo();
    for (const i of valid) {
      rows[i].alert_muted = input.muted;
    }
    bumpRevision();
  }
  const count = valid.length;
  const msg = input.muted
    ? count === 1
      ? 'Arrival alert muted'
      : `Muted ${count} arrival alerts`
    : count === 1
      ? 'Arrival alert restored'
      : `Restored ${count} arrival alerts`;
  return buildResult(input.date, msg);
}

export async function writeClipboardText(text: string): Promise<void> {
  if (isTauriRuntime()) {
    return invoke<void>('write_clipboard_text', { text });
  }
  if (typeof navigator === 'undefined' || !navigator.clipboard) {
    throw new Error('Clipboard API is not available in this browser context');
  }
  await navigator.clipboard.writeText(text);
}

export async function reorderAssignmentRow(input: {
  date: string;
  from_index: number;
  to_index: number;
}): Promise<MutationResult> {
  if (isTeamWeb()) return webAction('reorder_assignment_row', input.date, input);
  if (isTauriRuntime()) {
    const data = await invoke<FleetData>('reorder_assignment_row', {
      date: input.date,
      fromIndex: input.from_index,
      toIndex: input.to_index,
    });
    return fleetDataToMutationResult(data, input.date, 'Row moved');
  }
  pushUndo();
  const rows = ensureDay(input.date);
  if (
    input.from_index >= 0 && input.from_index < rows.length &&
    input.to_index >= 0 && input.to_index < rows.length
  ) {
    const [moved] = rows.splice(input.from_index, 1);
    rows.splice(input.to_index, 0, moved);
  }
  bumpRevision();
  return buildResult(input.date, 'Row moved');
}

/** Gives every driver who needs one a truck, as one change. */
export async function fixTrucks(date: string): Promise<MutationResult> {
  if (isTeamWeb()) return webAction('fix_problems', date, {});
  return autoAssign({ date, fill_empty_only: true });
}

export async function swapOrReplace(input: SwapOrReplaceInput): Promise<MutationResult> {
  if (isTeamWeb()) return webAction('swap_or_replace', input.date, input);
  if (isTauriRuntime()) {
    let unitId = input.truck_id ?? '';
    if (typeof input.source_row === 'number' && !input.truck_id) {
      const current = await invoke<TauriDayViewResponse>('get_day_view', { date: input.date });
      unitId = current.rows[input.source_row]?.truck ?? '';
    }
    const res = await invoke<TauriSwapOrReplaceResult>('swap_or_replace', {
      date: input.date,
      targetRowIndex: input.target_row,
      unitId,
      sourceRowIndex: input.source_row ?? null,
      allowException: input.force ?? false,
    });
    return dayViewToMutationResult(res.day, res.message);
  }
  pushUndo();
  const rows = ensureDay(input.date);
  const target = rows[input.target_row];
  if (!target) {
    throw new Error('Target row not found');
  }

  let message = 'Assignment updated';
  if (typeof input.source_row === 'number') {
    const source = rows[input.source_row];
    if (!source) {
      throw new Error('Source row not found');
    }
    const prevTarget = target.truck;
    target.truck = source.truck;
    source.truck = prevTarget;
    target.exception_stamp = '';
    source.exception_stamp = '';
    message = `Swapped ${target.truck || 'empty'} and ${source.truck || 'empty'}`;
  } else {
    const nextTruck = (input.truck_id ?? '').trim().toUpperCase();
    if (nextTruck && !previewStore.data.fleet[nextTruck]) {
      throw new Error(`${nextTruck}: Unknown truck`);
    }
    const truck = nextTruck ? previewStore.data.fleet[nextTruck] : undefined;
    if (truck && !input.force && truck.status !== 'Active') {
      const label = truck.status === 'OnHold' ? 'On hold' : 'Down';
      throw new Error(`${nextTruck}: ${truck.note ? `${label} • ${truck.note}` : label}`);
    }
    target.truck = nextTruck;
    if (
      input.force &&
      truck &&
      target.priority_tour &&
      previewStore.data.settings.priority_requires_sleeper &&
      !truck.is_sleeper
    ) {
      target.exception_stamp = JSON.stringify([
        target.name,
        target.truck,
        target.time,
        target.route,
        target.priority_tour,
      ]);
    } else {
      target.exception_stamp = '';
    }
    message = nextTruck
      ? input.force
        ? `Force-assigned ${nextTruck}`
        : `${nextTruck} assigned to ${target.name || 'row'}`
      : 'Unassigned truck';
  }
  bumpRevision();
  return buildResult(input.date, message);
}

export async function autoAssign(input: AutoAssignInput): Promise<MutationResult> {
  if (isTeamWeb()) return webAction('auto_assign', input.date, input);
  if (isTauriRuntime()) {
    const day = await invoke<TauriDayViewResponse>('auto_assign', {
      date: input.date,
      fillGaps: input.fill_empty_only ?? false,
    });
    return dayViewToMutationResult(day, 'Auto-assign complete');
  }
  pushUndo();
  const rows = ensureDay(input.date);
  const carryovers = previewCarryovers(input.date, rows);
  const spares = computePreviewSpares([...rows, ...carryovers.map((entry) => entry.row)], previewStore.data.fleet);
  let assigned = 0;

  for (const row of rows) {
    if (row.locked) continue;
    if (input.fill_empty_only && row.truck.trim().length > 0) continue;
    if (row.truck.trim().length > 0) continue;
    const candidateIdx = spares.findIndex((id) => {
      const t = previewStore.data.fleet[id];
      if (!t || t.status !== 'Active') return false;
      if (row.priority_tour && previewStore.data.settings.priority_requires_sleeper) {
        return t.is_sleeper;
      }
      return true;
    });
    if (candidateIdx >= 0) {
      const [chosen] = spares.splice(candidateIdx, 1);
      row.truck = chosen;
      assigned += 1;
    }
  }
  bumpRevision();
  return buildResult(
    input.date,
    assigned > 0 ? `Assigned ${assigned} truck${assigned === 1 ? '' : 's'}` : 'No eligible trucks left'
  );
}

export async function spareChoices(input: SpareChoicesInput): Promise<string[]> {
  if (isTeamWeb()) return webRead('spare_choices', input);
  if (isTauriRuntime()) {
    return invoke<string[]>('spare_choices', {
      date: input.date,
      rowIndex: input.row_index,
    });
  }
  const rows = ensureDay(input.date);
  const carryovers = previewCarryovers(input.date, rows);
  return computePreviewSpares([...rows, ...carryovers.map((entry) => entry.row)], previewStore.data.fleet);
}

export async function parseAndApplySheet(input: ParseAndApplySheetInput): Promise<MutationResult> {
  if (isTeamWeb()) return webAction('parse_and_apply_sheet', input.date, input);
  if (isTauriRuntime()) {
    const day = await invoke<TauriDayViewResponse>('parse_and_apply_sheet', {
      date: input.date,
      text: input.text,
      mode: input.mode,
    });
    return dayViewToMutationResult(day, 'Sheet imported');
  }
  pushUndo();
  const lines = input.text
    .split(/\r?\n/)
    .map((l) => l.split('\t').map((c) => c.trim()))
    .filter((cols) => cols.some((c) => c.length > 0));

  const rows = ensureDay(input.date);
  if (input.mode === 'names') {
    previewStore.data.days[input.date].rows = lines.map((cols) => ({
      name: cols[0] ?? '',
      truck: '',
      time: '',
      cycle: '',
      route: '',
      priority_tour: false,
      locked: false,
      exception_stamp: '',
      alert_muted: false,
    }));
  } else if (input.mode === 'trucks') {
    lines.forEach((cols, idx) => {
      if (rows[idx]) {
        rows[idx].truck = (cols[0] ?? '').toUpperCase();
      }
    });
  } else {
    previewStore.data.days[input.date].rows = lines.map((cols) => {
      const route = cols[4] ?? cols[3] ?? '';
      return {
        name: cols[0] ?? '',
        truck: (cols[1] ?? '').toUpperCase(),
        time: cols[2] ?? '',
        cycle: cols[3] ?? '',
        route,
        priority_tour: matchesPriorityTour(route, previewStore.data.settings),
        locked: false,
        exception_stamp: '',
        alert_muted: false,
      };
    });
  }
  bumpRevision();
  return buildResult(input.date, `Imported ${lines.length} row${lines.length === 1 ? '' : 's'}`);
}

function parsePreviewIssueSections(text: string): {
  onHold: Set<string>;
  down: Set<string>;
  flagged: Set<string>;
  unknownCount: number;
} {
  const onHold = new Set<string>();
  const down = new Set<string>();
  const flagged = new Set<string>();
  let unknownCount = 0;
  let section: 'onHold' | 'down' | 'flagged' = 'flagged';

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const lower = line.toLowerCase();
    if (lower.includes('out of assignment')) {
      section = 'onHold';
      continue;
    }
    if (lower.includes('down trucks') || lower === 'down:') {
      section = 'down';
      continue;
    }
    if (lower.includes('geotab')) {
      section = 'flagged';
      continue;
    }
    const id = line.split(/\s+/)[0]?.replace(/[:,;]+$/, '').toUpperCase();
    if (!id) continue;
    if (!previewStore.data.fleet[id]) {
      unknownCount += 1;
      continue;
    }
    if (section === 'onHold') onHold.add(id);
    else if (section === 'down') down.add(id);
    else flagged.add(id);
  }

  return { onHold, down, flagged, unknownCount };
}

function computePreviewReactivations(text: string): PendingReactivation[] {
  const { onHold, down } = parsePreviewIssueSections(text);
  const mentioned = new Set(
    text
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/)[0]?.replace(/[:,;]+$/, '').toUpperCase())
      .filter(Boolean)
  );
  return Object.values(previewStore.data.fleet)
    .filter(
      (t) =>
        t.status !== 'Active' &&
        !t.pinned_status &&
        !onHold.has(t.id) &&
        !down.has(t.id) &&
        !mentioned.has(t.id)
    )
    .map((t) => ({
      id: t.id,
      previous_status: t.status,
      previous_note: t.note,
      make: t.make,
      is_sleeper: t.is_sleeper,
    }));
}

export async function previewImportIssues(text: string): Promise<PreviewImportIssuesResult> {
  if (isTeamWeb()) return webRead('preview_import_issues', { text });
  if (isTauriRuntime()) {
    return invoke<PreviewImportIssuesResult>('preview_import_issues', { text });
  }
  const { onHold, down, flagged, unknownCount } = parsePreviewIssueSections(text);
  const reactivations = computePreviewReactivations(text);
  const pinnedKeptCount = Object.values(previewStore.data.fleet).filter(
    (t) => t.status !== 'Active' && Boolean(t.pinned_status)
  ).length;
  const changes_count = onHold.size + down.size + flagged.size + reactivations.length;
  return {
    reactivations,
    changes_count,
    on_hold_count: onHold.size,
    down_count: down.size,
    flagged_count: flagged.size,
    unknown_count: unknownCount,
    pinned_kept_count: pinnedKeptCount,
  };
}

export async function importIssues(input: ImportIssuesInput): Promise<MutationResult> {
  const date = input.date || todayIso();
  if (isTeamWeb()) return webAction('import_issues', date, input);
  if (isTauriRuntime()) {
    const res = await invoke<TauriImportIssuesResult>('import_issues', {
      text: input.text,
      keepBlockedIds: input.keep_blocked_ids ?? [],
      pinBlockedIds: input.pin_blocked_ids ?? [],
    });
    const day = await invoke<TauriDayViewResponse>('get_day_view', { date: date });
    return {
      data: res.data,
      issues: day.issues,
      spares: day.free_spares,
      spare_sleepers: day.counts.spare_sleepers,
      can_undo: res.can_undo,
      message: `Processed ${res.changes.length} issue update${res.changes.length === 1 ? '' : 's'}`,
      changes: res.changes,
    };
  }
  pushUndo();
  const keep = new Set((input.keep_blocked_ids ?? []).map((x) => x.trim().toUpperCase()));
  const pin = new Set((input.pin_blocked_ids ?? []).map((x) => x.trim().toUpperCase()));
  const changes: string[] = [];
  for (const r of computePreviewReactivations(input.text)) {
    const t = previewStore.data.fleet[r.id];
    if (!t) continue;
    if (pin.has(r.id)) {
      t.pinned_status = true;
      changes.push(`${r.id} locked blocked`);
      continue;
    }
    if (keep.has(r.id)) {
      changes.push(`${r.id} kept blocked`);
      continue;
    }
    t.status = 'Active';
    t.flagged = false;
    changes.push(`${r.id} returned to Active`);
  }
  const { onHold, down, flagged } = parsePreviewIssueSections(input.text);
  for (const id of onHold) {
    const t = previewStore.data.fleet[id];
    if (t) {
      t.status = 'OnHold';
      changes.push(`${id} On hold`);
    }
  }
  for (const id of down) {
    const t = previewStore.data.fleet[id];
    if (t) {
      t.status = 'Down';
      changes.push(`${id} Down`);
    }
  }
  for (const id of flagged) {
    const t = previewStore.data.fleet[id];
    if (t) {
      t.flagged = true;
      changes.push(`${id} flagged`);
    }
  }
  previewStore.data.issues_updated_at = new Date().toISOString();
  bumpRevision();
  return buildResult(date, `Processed ${changes.length} issue update${changes.length === 1 ? '' : 's'}`, changes);
}

export async function upsertTruck(input: UpsertTruckInput): Promise<MutationResult> {
  const date = input.date || todayIso();
  if (isTeamWeb()) return webAction('upsert_truck', date, input);
  if (isTauriRuntime()) {
    const data = await invoke<FleetData>('upsert_truck', {
      truck: input.truck,
    });
    return fleetDataToMutationResult(data, date, `Saved ${input.truck.id.trim().toUpperCase()}`);
  }
  pushUndo();
  const id = input.truck.id.trim().toUpperCase();
  previewStore.data.fleet[id] = {
    ...input.truck,
    id,
    updated_rev: previewStore.data.revision + 1,
  };
  bumpRevision();
  return buildResult(date, `Saved ${id}`);
}

export async function deleteTruck(input: DeleteTruckInput): Promise<MutationResult> {
  const date = input.date || todayIso();
  if (isTeamWeb()) return webAction('delete_truck', date, input);
  if (isTauriRuntime()) {
    const data = await invoke<FleetData>('delete_truck', {
      id: input.truck_id,
    });
    return fleetDataToMutationResult(data, date, `Removed ${input.truck_id.trim().toUpperCase()}`);
  }
  pushUndo();
  const id = input.truck_id.trim().toUpperCase();
  delete previewStore.data.fleet[id];
  bumpRevision();
  return buildResult(date, `Removed ${id}`);
}

export async function bulkSetTruckStatus(input: BulkSetTruckStatusInput): Promise<MutationResult> {
  const date = input.date || todayIso();
  if (isTeamWeb()) return webAction('bulk_set_truck_status', date, input);
  if (isTauriRuntime()) {
    const data = await invoke<FleetData>('bulk_set_truck_status', {
      ids: input.truck_ids,
      status: input.status,
      note: input.note ?? '',
    });
    return fleetDataToMutationResult(
      data,
      date,
      `Updated ${input.truck_ids.length} truck${input.truck_ids.length === 1 ? '' : 's'}`
    );
  }
  pushUndo();
  for (const raw of input.truck_ids) {
    const id = raw.trim().toUpperCase();
    const truck = previewStore.data.fleet[id];
    if (!truck) continue;
    truck.status = input.status;
    if (typeof input.flagged === 'boolean') truck.flagged = input.flagged;
    if (typeof input.note === 'string') truck.note = input.note;
    truck.updated_rev = previewStore.data.revision + 1;
  }
  bumpRevision();
  return buildResult(date, `Updated ${input.truck_ids.length} truck${input.truck_ids.length === 1 ? '' : 's'}`);
}

export async function updateSettings(input: UpdateSettingsInput): Promise<MutationResult> {
  const date = input.date || todayIso();
  if (isTeamWeb()) return webAction('update_settings', date, input);
  if (isTauriRuntime()) {
    const data = await invoke<FleetData>('save_settings', {
      settings: input.settings,
    });
    return fleetDataToMutationResult(data, date, 'Settings saved');
  }
  pushUndo();
  previewStore.data.settings = cloneData(input.settings);
  bumpRevision();
  return buildResult(date, 'Settings saved');
}

export async function testNtfyNotification(input: {
  server_url: string;
  topic: string;
  priority: number;
}): Promise<string> {
  if (isTeamWeb()) throw new Error('Personal arrival alerts are not available in the team pilot.');
  if (isTauriRuntime()) {
    return invoke<string>('test_ntfy_notification', {
      serverUrl: input.server_url,
      topic: input.topic,
      priority: input.priority,
    });
  }
  return 'Preview mode: test alerts are only sent from the YardShift desktop app.';
}

export async function copyTrucks(input: CopyTrucksInput): Promise<string> {
  if (isTeamWeb()) return webRead('copy_trucks', input);
  if (isTauriRuntime()) {
    return invoke<string>('copy_trucks', { date: input.date });
  }
  const rows = ensureDay(input.date);
  return rows.map((r) => r.truck).join('\n');
}

export async function copySpares(input: CopySparesInput): Promise<string> {
  if (isTeamWeb()) return webRead('copy_spares', input);
  if (isTauriRuntime()) {
    return invoke<string>('copy_spares', { date: input.date });
  }
  const rows = ensureDay(input.date);
  const carryovers = previewCarryovers(input.date, rows);
  return computePreviewSpares([...rows, ...carryovers.map((entry) => entry.row)], previewStore.data.fleet).join('\n');
}

export async function undo(date = todayIso()): Promise<MutationResult> {
  if (isTeamWeb()) return webAction('undo', date, {});
  if (isTauriRuntime()) {
    const state = await invoke<TauriLoadStateResponse>('undo');
    const day = await invoke<TauriDayViewResponse>('get_day_view', { date });
    return {
      data: state.data,
      issues: day.issues,
      carryover_rows: day.carryover_rows,
      spares: day.free_spares,
      spare_sleepers: day.counts.spare_sleepers,
      can_undo: state.can_undo,
      message: 'Change undone',
    };
  }
  const prev = previewStore.undoStack.pop();
  if (!prev) {
    return buildResult(date, 'Nothing to undo');
  }
  previewStore.data = prev;
  return buildResult(date, 'Change undone');
}

export async function listBackups(): Promise<string[]> {
  if (isTeamWeb()) return [];
  if (isTauriRuntime()) {
    return invoke<string[]>('list_backups');
  }
  return previewStore.backups.map((b) => b.name);
}

export async function restoreBackup(input: RestoreBackupInput): Promise<MutationResult> {
  const date = input.date || todayIso();
  if (isTeamWeb()) throw new Error('Shared backups are managed on the team server.');
  if (isTauriRuntime()) {
    const data = await invoke<FleetData>('restore_backup', {
      name: input.name,
    });
    return fleetDataToMutationResult(data, date, `Restored ${input.name}`);
  }
  const found = previewStore.backups.find((b) => b.name === input.name);
  if (!found) {
    throw new Error(`Backup not found: ${input.name}`);
  }
  pushUndo();
  previewStore.data = cloneData(found.snapshot);
  return buildResult(date, `Restored ${input.name}`);
}

export async function importLegacyV05(input: ImportLegacyV05Input): Promise<MutationResult> {
  const date = input.date || todayIso();
  if (isTeamWeb()) return webAction('import_initial', input.date ?? todayIso(), { json: input.json, confirmed: true });
  if (isTauriRuntime()) {
    const data = await invoke<FleetData>('import_legacy_v05', {
      jsonOrPath: input.json || null,
    });
    return fleetDataToMutationResult(data, date, 'Imported legacy v0.5 data');
  }
  throw new Error('Legacy v0.5 import is available in the desktop app.');
}

// ── Sync & Pairing IPC ───────────────────────────────────────────────────────

export async function syncGetStatus(): Promise<SyncStatus> {
  if (isTauriRuntime()) {
    const status = await invoke<TauriSyncStatusResponse>('sync_status');
    return {
      enabled: true,
      ...status,
    };
  }
  return cloneData(previewStore.sync);
}

export async function syncStartServer(): Promise<SyncStatus> {
  if (isTauriRuntime()) {
    // Sync server starts automatically during Tauri app setup.
    return syncGetStatus();
  }
  previewStore.sync.running = true;
  previewStore.sync.enabled = true;
  previewStore.sync.port = 48120;
  previewStore.sync.endpoint_url = 'http://127.0.0.1:48120';
  return cloneData(previewStore.sync);
}

export async function syncStopServer(): Promise<SyncStatus> {
  if (isTauriRuntime()) {
    // Sync server lifecycle is managed by Tauri app setup.
    return syncGetStatus();
  }
  previewStore.sync.running = false;
  previewStore.sync.port = null;
  return cloneData(previewStore.sync);
}

export async function syncCreatePairingOffer(): Promise<PairingOffer> {
  if (isTauriRuntime()) {
    return invoke<PairingOffer>('sync_start_pairing', { tailscaleHint: null });
  }
  return {
    version: 1,
    device_id: previewStore.sync.device_id,
    device_name: previewStore.sync.device_name,
    endpoint_url: previewStore.sync.endpoint_url,
    tailscale_hint: null,
    pubkey_b64: 'PREVIEW_KEY_NOT_FOR_PRODUCTION',
    one_time_token: 'preview-token',
    confirm_code_6digit: '482910',
    expires_at_unix: Math.floor(Date.now() / 1000) + 180,
  };
}

export interface ParsedPairingPayload {
  endpoint_url: string;
  alt_endpoints: string[];
  one_time_token: string;
  pubkey_b64: string;
  confirm_code_6digit: string;
}

const COMPACT_ENDPOINT_RE = /^http:\/\/([^/:]+):(\d+)\/?$/;

export function encodeCompactPairingOffer(offer: PairingOffer): string {
  const candidates: string[] = [];
  for (const raw of [offer.endpoint_url, ...(offer.alt_endpoints ?? [])]) {
    const trimmed = raw.trim();
    if (trimmed && !candidates.includes(trimmed)) {
      candidates.push(trimmed);
      if (candidates.length >= 3) break;
    }
  }

  if (candidates.length > 0) {
    const parsed = candidates.map((url) => COMPACT_ENDPOINT_RE.exec(url));
    if (parsed.every((m): m is RegExpExecArray => m !== null)) {
      const port = parsed[0][2];
      if (parsed.every((m) => m[2] === port)) {
        const hosts = parsed.map((m) => m[1]);
        return `ys2|${port}|${hosts.join(',')}|${offer.one_time_token}|${offer.pubkey_b64}|${offer.confirm_code_6digit}`;
      }
    }
  }

  return `ys1|${offer.endpoint_url}|${offer.one_time_token}|${offer.pubkey_b64}|${offer.confirm_code_6digit}`;
}

export function parsePairingPayload(raw: string): ParsedPairingPayload {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Pairing code is empty. Please scan a valid YardShift QR code.');
  }

  if (trimmed.startsWith('ys2|')) {
    const parts = trimmed.split('|');
    if (parts.length !== 6) {
      throw new Error('Invalid pairing code format. Please generate a new QR code and try again.');
    }
    const [, portRaw, hostsRaw, one_time_token, pubkey_b64, confirm_code_6digit] = parts;
    const port = portRaw.trim();
    const hosts = hostsRaw
      .split(',')
      .map((h) => h.trim())
      .filter((h) => h.length > 0);
    if (!/^\d+$/.test(port) || hosts.length === 0 || !one_time_token.trim()) {
      throw new Error('Invalid pairing code: missing connection address or token.');
    }
    return {
      endpoint_url: `http://${hosts[0]}:${port}`,
      alt_endpoints: hosts.slice(1).map((h) => `http://${h}:${port}`),
      one_time_token: one_time_token.trim(),
      pubkey_b64: pubkey_b64.trim(),
      confirm_code_6digit: confirm_code_6digit.trim(),
    };
  }

  if (trimmed.startsWith('ys1|')) {
    const parts = trimmed.split('|');
    if (parts.length !== 5) {
      throw new Error('Invalid pairing code format. Please generate a new QR code and try again.');
    }
    const [, endpoint_url, one_time_token, pubkey_b64, confirm_code_6digit] = parts;
    if (!endpoint_url.trim() || !one_time_token.trim()) {
      throw new Error('Invalid pairing code: missing connection address or token.');
    }
    return {
      endpoint_url: endpoint_url.trim(),
      alt_endpoints: [],
      one_time_token: one_time_token.trim(),
      pubkey_b64: pubkey_b64.trim(),
      confirm_code_6digit: confirm_code_6digit.trim(),
    };
  }

  let parsed: Partial<PairingOffer>;
  try {
    parsed = JSON.parse(trimmed) as Partial<PairingOffer>;
  } catch {
    throw new Error('Invalid pairing code. Please scan a valid YardShift QR code.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid pairing code. Please scan a valid YardShift QR code.');
  }
  if (!parsed.endpoint_url?.trim() || !parsed.one_time_token?.trim()) {
    throw new Error('Invalid pairing code: missing connection address or token.');
  }

  const alt_endpoints = Array.isArray(parsed.alt_endpoints)
    ? parsed.alt_endpoints
        .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        .map((u) => u.trim())
    : [];

  return {
    endpoint_url: parsed.endpoint_url.trim(),
    alt_endpoints,
    one_time_token: parsed.one_time_token.trim(),
    pubkey_b64: (parsed.pubkey_b64 ?? '').trim(),
    confirm_code_6digit: (parsed.confirm_code_6digit ?? '').trim(),
  };
}

export async function syncPair(input: SyncPairInput): Promise<SyncStatus> {
  if (isTauriRuntime()) {
    const offer = parsePairingPayload(input.qr_json);
    await invoke('sync_pair_with_offer', {
      endpointUrl: offer.endpoint_url,
      altEndpoints: offer.alt_endpoints,
      token: offer.one_time_token,
      deviceName: input.device_name ?? '',
      expectedPubkeyB64: offer.pubkey_b64 || null,
      confirmCode6digit: offer.confirm_code_6digit || null,
    });
    return syncGetStatus();
  }
  throw new Error('Device pairing requires the YardShift desktop or Android app.');
}

export async function syncUnpair(input: SyncUnpairInput): Promise<SyncStatus> {
  if (isTauriRuntime()) {
    await invoke('sync_unpair', { deviceId: input.device_id });
    return syncGetStatus();
  }
  previewStore.sync.peers = previewStore.sync.peers.filter((p) => p.device_id !== input.device_id);
  return cloneData(previewStore.sync);
}

export async function syncNow(input: SyncNowInput = {}): Promise<MergeSummary> {
  if (isTauriRuntime()) {
    const res = await invoke<TauriSyncNowResponse>('sync_now', {
      peerId: input.device_id ?? null,
    });
    const merged: MergeSummary = {
      changed: false,
      trucks_added: 0,
      trucks_updated: 0,
      days_added: 0,
      days_updated: 0,
      settings_updated: false,
      new_revision: res.data.revision,
    };
    for (const [, s] of res.summaries) {
      merged.changed = merged.changed || s.changed;
      merged.trucks_added += s.trucks_added;
      merged.trucks_updated += s.trucks_updated;
      merged.days_added += s.days_added;
      merged.days_updated += s.days_updated;
      merged.settings_updated = merged.settings_updated || s.settings_updated;
      merged.new_revision = Math.max(merged.new_revision, s.new_revision);
    }
    return merged;
  }
  previewStore.sync.last_synced_at = new Date().toISOString();
  return {
    changed: false,
    trucks_added: 0,
    trucks_updated: 0,
    days_added: 0,
    days_updated: 0,
    settings_updated: false,
    new_revision: previewStore.data.revision,
  };
}

// ── Updates IPC ──────────────────────────────────────────────────────────────

export async function checkForUpdates(): Promise<UpdateInfo> {
  if (isTauriRuntime()) {
    return invoke<UpdateInfo>('check_for_updates');
  }
  return {
    available: false,
    current_version: '0.1.0',
    latest_version: null,
    notes: null,
    published_at: null,
    download_url: null,
  };
}

export async function installUpdate(): Promise<UpdateInstallResult> {
  if (isTauriRuntime()) {
    return invoke<UpdateInstallResult>('install_update');
  }
  return {
    started: false,
    message: 'Automatic updates are available in the installed desktop app.',
  };
}
