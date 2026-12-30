import { describe, expect, it } from 'vitest';
import { buildTruckHistory, filterTruckHistory, historyRangeForPreset } from '../truck-history';
import type { AssignmentRow, FleetData } from '../types';

function row(values: Partial<AssignmentRow>): AssignmentRow {
  return {
    name: '',
    truck: '',
    time: '',
    cycle: '',
    route: '',
    priority_tour: false,
    locked: false,
    exception_stamp: '',
    ...values,
  };
}

function data(rowsByDay: Record<string, AssignmentRow[]>): FleetData {
  return {
    schema_version: 1,
    revision: 1,
    updated_by: '',
    updated_at: '',
    settings: {
      primary_tour_label: 'Solo 1',
      priority_tour_label: 'Long-haul / Sleeper',
      priority_tour_match_regex: 'Solo\\s*2',
      priority_requires_sleeper: true,
      preferred_priority_tag_or_prefix: '',
      sleeper_reserve_count: 2,
      issue_flag_label: '',
      reuse_hour_pairs: [],
      retention_days: 365,
      driver_rules: [],
    },
    fleet: {},
    days: Object.fromEntries(
      Object.entries(rowsByDay).map(([date, rows]) => [date, { rows, updated_rev: 1, updated_at: '' }])
    ),
    issues_updated_at: '',
  };
}

describe('truck assignment history', () => {
  it('returns a year of saved assignment rows for one truck, newest first', () => {
    const history = buildTruckHistory(data({
      '2026-03-01': [row({ name: 'Avery', truck: ' 122031 ', time: '04:15', route: 'Local' })],
      '2026-12-29': [row({ name: 'Nathan', truck: '122031', time: '9:30', route: 'Solo 2' })],
      '2026-12-30': [row({ name: 'Other', truck: '900001', route: 'Local' })],
    }), '122031');

    expect(history.map((item) => item.driver)).toEqual(['Nathan', 'Avery']);
    expect(history[0].throughDate).toBe('2026-12-30');
  });

  it('collapses a copied legacy carryover into one two-day tour starting on its marked date', () => {
    const history = buildTruckHistory(data({
      '2026-12-29': [row({ name: 'Cesar', truck: '6811372', time: '9:30', route: 'Solo 2' })],
      '2026-12-30': [row({ name: 'Cesar', truck: '6811372', time: '9:30', route: 'Solo 2 12/29' })],
    }), '6811372');

    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ date: '2026-12-29', throughDate: '2026-12-30' });
  });

  it('includes a two-day Solo 2 tour when its second day overlaps the selected range', () => {
    const history = buildTruckHistory(data({
      '2026-12-29': [row({ name: 'Cesar', truck: '6811372', route: 'Solo 2' })],
    }), '6811372');

    expect(filterTruckHistory(history, { start: '2026-12-30', end: '2026-12-30' })).toHaveLength(1);
    expect(filterTruckHistory(history, { start: '2026-12-31', end: '2026-12-31' })).toHaveLength(0);
  });

  it('recognizes Solo 2 from the cycle when the route has no Solo 2 token', () => {
    const history = buildTruckHistory(data({
      '2026-12-29': [row({ name: 'Cesar', truck: '6811372', route: 'Long haul', cycle: 'Solo2' })],
    }), '6811372');

    expect(history[0].throughDate).toBe('2026-12-30');
  });

  it('does not extend other priority tours into a second day', () => {
    const history = buildTruckHistory(data({
      '2026-12-29': [row({ name: 'Jordan', truck: '500001', route: 'Long haul', priority_tour: true })],
    }), '500001');

    expect(history[0].throughDate).toBe('2026-12-29');
  });

  it('computes week, month, and year presets as inclusive calendar ranges', () => {
    expect(historyRangeForPreset('week', '2026-12-30')).toEqual({ start: '2026-12-24', end: '2026-12-30' });
    expect(historyRangeForPreset('month', '2026-12-30')).toEqual({ start: '2026-12-01', end: '2026-12-30' });
    expect(historyRangeForPreset('year', '2026-12-30')).toEqual({ start: '2025-12-31', end: '2026-12-30' });
  });
});
