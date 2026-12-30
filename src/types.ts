// YardShift domain & IPC types — aligned with crates/yardshift-core and crates/yardshift-sync

export type TruckStatus = 'Active' | 'OnHold' | 'Down';

export interface Truck {
  id: string;
  make: string;
  is_sleeper: boolean;
  tags: string[];
  status: TruckStatus;
  flagged: boolean;
  note: string;
  pinned_status?: boolean;
  updated_rev: number;
}

export interface DriverRule {
  driver_name: string;
  allowed_makes: string[];
  preferred_unit: string | null;
  exclude_prefixes: string[];
  exclude_sleeper_on_primary: boolean;
  priority_rank: number;
}

export type AlertColorToken = 'red' | 'amber' | 'orange' | 'blue' | 'purple' | 'mint' | 'neutral';

export interface DispatchSettings {
  primary_tour_label: string;
  priority_tour_label: string;
  priority_tour_match_regex: string;
  priority_requires_sleeper: boolean;
  preferred_priority_tag_or_prefix: string;
  sleeper_reserve_count: number;
  issue_flag_label: string;
  reuse_hour_pairs: Array<[number, number]>;
  retention_days: number;
  driver_rules: DriverRule[];
  ntfy_enabled?: boolean;
  ntfy_server_url?: string;
  ntfy_topic?: string;
  ntfy_priority?: number;
  ntfy_lead_minutes?: number;
  ntfy_timezone?: string;
  hidden_issue_codes?: string[];
  alert_severity_order?: string[];
  alert_colors?: Record<string, string>;
}

export interface AssignmentRow {
  name: string;
  truck: string;
  time: string;
  cycle: string;
  route: string;
  priority_tour: boolean;
  locked: boolean;
  exception_stamp: string;
  alert_muted?: boolean;
}

export interface CarryoverRow {
  row: AssignmentRow;
  origin_date: string;
}

export interface DaySchedule {
  rows: AssignmentRow[];
  updated_rev: number;
  updated_at: string;
}

export interface FleetData {
  schema_version: number;
  revision: number;
  updated_by: string;
  updated_at: string;
  settings: DispatchSettings;
  fleet: Record<string, Truck>;
  days: Record<string, DaySchedule>;
  driver_names?: string[];
  issues_updated_at: string;
}

export type IssueSeverity = 'Error' | 'Warning' | 'Info';

export interface RowIssue {
  severity: IssueSeverity;
  code: string;
  message: string;
}

export type PasteMode = 'table' | 'names' | 'trucks' | 'refresh';

export interface BoardSnapshot {
  preferences_revision?: number;
  date: string;
  data: FleetData;
  rows: AssignmentRow[];
  carryover_rows: CarryoverRow[];
  issues: RowIssue[][];
  spares: string[];
  spare_sleepers: number;
  can_undo: boolean;
  preview_mode: boolean;
}

export interface MutationResult {
  preferences_revision?: number;
  data: FleetData;
  issues: RowIssue[][];
  spares: string[];
  spare_sleepers: number;
  can_undo: boolean;
  carryover_rows?: CarryoverRow[];
  message: string;
  changes?: string[];
}

// ── Tauri IPC Request Payloads ───────────────────────────────────────────────

export interface AddAssignmentRowInput {
  date: string;
  row: Partial<AssignmentRow>;
  index?: number;
}

export interface UpdateAssignmentRowInput {
  date: string;
  row_index: number;
  patch: Partial<AssignmentRow>;
  confirm_exception?: boolean;
}

export interface DeleteAssignmentRowInput {
  date: string;
  row_index: number;
}

export interface SetRowsAlertMutedInput {
  date: string;
  row_indices: number[];
  muted: boolean;
}

export interface SwapOrReplaceInput {
  date: string;
  target_row: number;
  source_row?: number | null;
  truck_id?: string | null;
  force?: boolean;
}

export interface AutoAssignInput {
  date: string;
  fill_empty_only?: boolean;
}

export interface ParseAndApplySheetInput {
  date: string;
  mode: PasteMode;
  text: string;
}

export interface ImportIssuesInput {
  text: string;
  date?: string;
  keep_blocked_ids?: string[];
  pin_blocked_ids?: string[];
}

export interface PendingReactivation {
  id: string;
  previous_status: TruckStatus;
  previous_note: string;
  make: string;
  is_sleeper: boolean;
}

export interface PreviewImportIssuesResult {
  reactivations: PendingReactivation[];
  changes_count: number;
  on_hold_count?: number;
  down_count?: number;
  flagged_count?: number;
  unknown_count?: number;
  pinned_kept_count?: number;
}

export interface BulkSetTruckStatusInput {
  truck_ids: string[];
  status: TruckStatus;
  flagged?: boolean | null;
  note?: string | null;
  date?: string;
}

export interface UpsertTruckInput {
  truck: Truck;
  date?: string;
}

export interface DeleteTruckInput {
  truck_id: string;
  date?: string;
}

export interface UpdateSettingsInput {
  settings: DispatchSettings;
  date?: string;
}

export interface CopyTrucksInput {
  date: string;
}

export interface CopySparesInput {
  date: string;
}

export interface RestoreBackupInput {
  name: string;
  date?: string;
}

export interface ImportLegacyV05Input {
  json: string;
  date?: string;
}

export interface SpareChoicesInput {
  date: string;
  row_index: number;
}

// ── Sync & Pairing (aligned with crates/yardshift-sync) ──────────────────────

export interface PairingOffer {
  version: number;
  device_id: string;
  device_name: string;
  endpoint_url: string;
  alt_endpoints?: string[];
  tailscale_hint: string | null;
  pubkey_b64: string;
  one_time_token: string;
  confirm_code_6digit: string;
  expires_at_unix: number;
}

export interface PeerRecord {
  device_id: string;
  name: string;
  pubkey_b64: string;
  endpoint_url: string;
  last_synced_at: string | null;
}

export interface MergeSummary {
  changed: boolean;
  trucks_added: number;
  trucks_updated: number;
  days_added: number;
  days_updated: number;
  settings_updated: boolean;
  new_revision: number;
}

export interface SyncStatus {
  enabled: boolean;
  running: boolean;
  device_id: string;
  device_name: string;
  endpoint_url: string;
  port: number | null;
  tailscale_ip: string | null;
  peers: PeerRecord[];
  last_error: string | null;
  last_synced_at: string | null;
}

export interface SyncPairInput {
  qr_json: string;
  device_name?: string;
}

export interface SyncUnpairInput {
  device_id: string;
}

export interface SyncNowInput {
  device_id?: string;
}

// ── Updates ──────────────────────────────────────────────────────────────────

export interface UpdateInfo {
  available: boolean;
  current_version: string;
  latest_version: string | null;
  notes: string | null;
  published_at: string | null;
  download_url: string | null;
}

export interface UpdateInstallResult {
  started: boolean;
  message: string;
}

// ── UI Motion & State Types ──────────────────────────────────────────────────

export type ViewId = 'board' | 'fleet' | 'rules';

export interface DragPillState {
  x: number;
  y: number;
  label: string;
  sublabel?: string;
  valid?: boolean;
}

export interface RectBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface UiPreferences {
  reduced_motion: boolean;
  last_view: ViewId;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: Record<string, unknown>;
  }
}
