import type { AssignmentRow, FleetData } from './types';

export type HistoryPreset = 'week' | 'month' | 'year' | 'custom';

export interface TruckHistoryEntry {
  /** Date on which the assignment began, not the date it was copied onto a board. */
  date: string;
  /** Inclusive last day the truck is occupied. Solo 2 / priority tours span two days. */
  throughDate: string;
  driver: string;
  truck: string;
  route: string;
  time: string;
}

export interface HistoryRange {
  start: string;
  end: string;
}

function utcDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date
    : null;
}

function iso(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function shiftDay(value: string, days: number): string {
  const date = utcDate(value);
  if (!date) return value;
  date.setUTCDate(date.getUTCDate() + days);
  return iso(date);
}

function normalize(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function routeIdentity(route: string): string {
  return normalize(route.replace(/(?:^|[^\d/])\d{1,2}\/\d{1,2}(?!\d|\/)/g, ' '));
}

/**
 * The board stores a tour on its start date. Some older/manual boards also contain a
 * copied carry-over row on the following day, sometimes with an M/D route marker.
 * Resolve that marker to its start day, then de-duplicate by the complete assignment
 * identity. Never treat a derived carryover display row as a second tour.
 */
function explicitCarryoverStart(route: string, boardDate: string): string | null {
  const match = route.match(/(?:^|[^\d/])(\d{1,2})\/(\d{1,2})(?!\d|\/)/);
  if (!match) return null;
  const board = utcDate(boardDate);
  if (!board) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const year = board.getUTCMonth() === 0 && month === 12 ? board.getUTCFullYear() - 1 : board.getUTCFullYear();
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) return null;

  const diff = Math.round((board.getTime() - candidate.getTime()) / 86_400_000);
  return diff >= 1 && diff <= 7 ? iso(candidate) : null;
}

function isTwoDayTour(row: AssignmentRow, data: FleetData): boolean {
  // A priority flag can represent other long-haul work. Only Solo 2 is guaranteed
  // to occupy two calendar days; do not extend every tour matched by the broad rule.
  if (/\\bsolo\\s*2\\b/i.test(row.route)) return true;
  return Boolean(row.priority_tour && /\\bsolo\\s*2\\b/i.test(data.settings.priority_tour_label ?? ''));
}

/** Build deduplicated assignment history from saved day schedules only. */
export function buildTruckHistory(data: FleetData, truckQuery: string): TruckHistoryEntry[] {
  const needle = normalize(truckQuery);
  if (!needle) return [];
  const found = new Map<string, TruckHistoryEntry>();

  for (const [boardDate, schedule] of Object.entries(data.days ?? {})) {
    if (!utcDate(boardDate)) continue;
    for (const row of schedule.rows ?? []) {
      if (!row.truck?.trim() || normalize(row.truck) !== needle || !row.name?.trim()) continue;

      const origin = explicitCarryoverStart(row.route ?? '', boardDate) ?? boardDate;
      const throughDate = isTwoDayTour(row, data) ? shiftDay(origin, 1) : origin;
      const entry: TruckHistoryEntry = {
        date: origin,
        throughDate,
        driver: row.name.trim(),
        truck: row.truck.trim(),
        route: row.route.trim(),
        time: row.time.trim(),
      };
      const key = [
        origin,
        normalize(entry.truck),
        normalize(entry.driver),
        routeIdentity(entry.route),
        normalize(entry.time),
      ].join('|');
      if (!found.has(key)) found.set(key, entry);
    }
  }

  return [...found.values()].sort((a, b) =>
    b.date.localeCompare(a.date) || a.time.localeCompare(b.time) || a.driver.localeCompare(b.driver)
  );
}

export function historyRangeForPreset(preset: Exclude<HistoryPreset, 'custom'>, today: string): HistoryRange {
  const anchor = utcDate(today);
  if (!anchor) return { start: today, end: today };
  const end = iso(anchor);
  const days = preset === 'week' ? 7 : preset === 'month' ? 30 : 365;
  return { start: shiftDay(end, -(days - 1)), end };
}

export function filterTruckHistory(
  entries: TruckHistoryEntry[],
  range: HistoryRange
): TruckHistoryEntry[] {
  if (!utcDate(range.start) || !utcDate(range.end) || range.start > range.end) return [];
  return entries.filter((entry) => entry.date <= range.end && entry.throughDate >= range.start);
}
