import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ALERT_ORDER,
  addAssignmentRow,
  computePreviewIssues,
  deleteAssignmentRow,
  encodeCompactPairingOffer,
  getAlertColor,
  getAlertRank,
  getBoard,
  loadPreviewData,
  parsePairingPayload,
  setRowsAlertMuted,
  swapOrReplace,
  undo,
  updateAssignmentRow,
} from '../api';
import {
  addDaysIso,
  clearBoardRowSelection,
  doImportIssues,
  doReorderRow,
  doUpsertTruck,
  doUndo,
  selectRow,
  state,
  subscribe,
  computeBoardCounts,
  filterBoardRows,
  filterFleetTrucks,
  formatDateHeading,
  getCalendarWindow,
  getCarryoverDateLabel,
  isEmptyYard,
  matchesPriorityRegex,
  rankEligibleSpares,
  todayIso,
  toggleBoardRowSelection,
} from '../state/store';

describe('date helpers', () => {
  it('adds and subtracts days across month boundaries', () => {
    expect(addDaysIso('2026-01-31', 1)).toBe('2026-02-01');
    expect(addDaysIso('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('formats Today, Tomorrow, Yesterday labels', () => {
    const today = todayIso();
    expect(formatDateHeading(today, today)).toBe('Today');
    expect(formatDateHeading(addDaysIso(today, 1), today)).toBe('Tomorrow');
    expect(formatDateHeading(addDaysIso(today, -1), today)).toBe('Yesterday');
  });

  it('builds a 14-day calendar window', () => {
    const win = getCalendarWindow('2026-06-15', 14);
    expect(win).toHaveLength(14);
    expect(win.some((d) => d.iso === '2026-06-15')).toBe(true);
  });
});

describe('getCarryoverDateLabel', () => {
  it('returns M/D for routes dated 1..=7 days before the board date', () => {
    expect(getCarryoverDateLabel('Solo 2 12/29', '2026-12-30')).toBe('12/29');
    expect(getCarryoverDateLabel('Local 12/23 AM', '2026-12-30')).toBe('12/23');
    expect(getCarryoverDateLabel('Route 12/31', '2027-01-01')).toBe('12/31');
    expect(getCarryoverDateLabel('Route 12/28', '2027-01-04')).toBe('12/28');
  });

  it('returns null for same-day, older than 7 days, future, or undated routes', () => {
    expect(getCarryoverDateLabel('Solo 2 12/30', '2026-12-30')).toBeNull();
    expect(getCarryoverDateLabel('Solo 2 12/22', '2026-12-30')).toBeNull();
    expect(getCarryoverDateLabel('Solo 2 12/31', '2026-12-30')).toBeNull();
    expect(getCarryoverDateLabel('Route A1', '2026-12-30')).toBeNull();
    expect(getCarryoverDateLabel('Invalid 2/30', '2026-03-02')).toBeNull();
  });
});

describe('priority regex matching', () => {
  const rx = '(?i)solo\\s*2|long[- ]?haul|sleeper';

  it('matches case-insensitively with (?i) prefix', () => {
    expect(matchesPriorityRegex('Long-haul West', rx)).toBe(true);
    expect(matchesPriorityRegex('Sleeper North', rx)).toBe(true);
    expect(matchesPriorityRegex('Solo 2 East', rx)).toBe(true);
    expect(matchesPriorityRegex('Route A1', rx)).toBe(false);
  });

  it('handles invalid regex gracefully', () => {
    expect(matchesPriorityRegex('Route A1', '[unclosed')).toBe(false);
  });
});

describe('empty state, counts, filters, and ranking', () => {
  it('detects empty yard on fresh preview store', async () => {
    const snap = await getBoard(todayIso());
    expect(isEmptyYard(snap)).toBe(true);
    expect(computeBoardCounts(snap).total).toBe(0);
  });

  it('computes accurate counts and filters after loading fictional preview', () => {
    const snap = loadPreviewData(todayIso());
    expect(isEmptyYard(snap)).toBe(false);

    const counts = computeBoardCounts(snap);
    expect(counts.total).toBe(8);
    expect(counts.assigned).toBe(7);
    expect(counts.unassigned).toBe(1);
    expect(counts.priority).toBe(2);
    expect(counts.locked).toBe(1);
    expect(counts.flagged).toBe(1);
    expect(counts.spares).toBe(4);

    expect(filterBoardRows(snap, 'unassigned', '')).toHaveLength(1);
    expect(filterBoardRows(snap, 'priority', '')).toHaveLength(2);
    expect(filterBoardRows(snap, 'flagged', '')).toHaveLength(1);
    expect(filterBoardRows(snap, 'all', 'Maya')).toHaveLength(1);
    expect(filterBoardRows(snap, 'all', 'PRI-204')).toHaveLength(1);
  });

  it('filters fleet trucks by status, flag, cab type, and search', () => {
    const snap = loadPreviewData(todayIso());
    const fleet = snap.data.fleet;

    expect(filterFleetTrucks(fleet, 'OnHold', '')).toHaveLength(1);
    expect(filterFleetTrucks(fleet, 'Down', '')).toHaveLength(1);
    expect(filterFleetTrucks(fleet, 'flagged', '')).toHaveLength(1);
    expect(filterFleetTrucks(fleet, 'sleeper', '')).toHaveLength(4);
    expect(filterFleetTrucks(fleet, 'all', 'Peterbilt')).toHaveLength(2);
  });

  it('ranks sleeper spares higher for priority tours', () => {
    const snap = loadPreviewData(todayIso());
    const ranked = rankEligibleSpares(snap, {
      name: 'Taylor',
      priority_tour: true,
    });
    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked[0].truck.is_sleeper).toBe(true);
    expect(ranked[0].eligible).toBe(true);
  });
});

describe('browser-preview add/edit/delete row + undo', () => {
  it('adds, edits, deletes a row and undoes cleanly', async () => {
    const date = todayIso();
    loadPreviewData(date);

    const before = await getBoard(date);
    expect(before.rows).toHaveLength(8);

    const added = await addAssignmentRow({
      date,
      row: {
        name: 'Casey Morgan',
        truck: 'TRK-108',
        time: '07:30',
        cycle: 'Day',
        route: 'Long-haul South',
      },
    });
    expect(added.data.days[date].rows).toHaveLength(9);
    const inserted = added.data.days[date].rows[8];
    expect(inserted.name).toBe('Casey Morgan');
    expect(inserted.priority_tour).toBe(true);

    const updated = await updateAssignmentRow({
      date,
      row_index: 8,
      patch: { locked: true, time: '08:00' },
    });
    expect(updated.data.days[date].rows[8].locked).toBe(true);
    expect(updated.data.days[date].rows[8].time).toBe('08:00');

    const deleted = await deleteAssignmentRow({ date, row_index: 8 });
    expect(deleted.data.days[date].rows).toHaveLength(8);

    const undoneDelete = await undo(date);
    expect(undoneDelete.data.days[date].rows).toHaveLength(9);
    expect(undoneDelete.data.days[date].rows[8].name).toBe('Casey Morgan');
  });
});

describe('row reordering and selection', () => {
  const names = () => state.snapshot!.rows.map((r) => r.name);

  async function boot(): Promise<void> {
    const date = todayIso();
    loadPreviewData(date);
    state.date = date;
    state.snapshot = await getBoard(date);
  }

  it('moves a row down, up, and undo restores order', async () => {
    await boot();
    const original = names();

    expect(await doReorderRow(0, 2)).toBe(true);
    expect(names()).toEqual([original[1], original[2], original[0], ...original.slice(3)]);

    expect(await doReorderRow(2, 1)).toBe(true);
    expect(names()).toEqual([original[1], original[0], original[2], ...original.slice(3)]);

    expect(await doUndo()).toBe(true);
    expect(await doUndo()).toBe(true);
    expect(names()).toEqual(original);
  });

  it('rejects out-of-range and no-op moves', async () => {
    await boot();
    expect(await doReorderRow(0, 0)).toBe(false);
    expect(await doReorderRow(-1, 2)).toBe(false);
    expect(await doReorderRow(0, 99)).toBe(false);
  });

  it('selectRow updates selection without full subscribe notifications', () => {
    const listener = vi.fn();
    const unsub = subscribe(listener);
    selectRow(3);
    expect(state.selectedRowIndex).toBe(3);
    expect(listener).not.toHaveBeenCalled();
    unsub();
    selectRow(null);
  });
});

describe('fleet sorting and unavailable filter', () => {
  const mk = (
    id: string,
    make: string,
    is_sleeper: boolean,
    status: 'Active' | 'OnHold' | 'Down',
    flagged = false,
    note = ''
  ) => ({ id, make, is_sleeper, tags: [], status, flagged, note, updated_rev: 1 });
  const fleet = {
    A1: mk('A1', 'Volvo', true, 'Active', true, 'x'),
    B2: mk('B2', 'Freightliner', false, 'OnHold'),
    C3: mk('C3', 'Kenworth', false, 'Down', false, 'noted'),
    D4: mk('D4', 'Peterbilt', true, 'OnHold', true),
    E5: mk('E5', 'Mack', false, 'Active'),
  };
  const ids = (key: Parameters<typeof filterFleetTrucks>[3], dir: 'asc' | 'desc') =>
    filterFleetTrucks(fleet, 'all', '', key, dir).map((t) => t.id);

  it('pins OnHold trucks at the top for every key and direction', () => {
    for (const key of ['id', 'make', 'cab', 'status', 'flags'] as const) {
      for (const dir of ['asc', 'desc'] as const) {
        const out = filterFleetTrucks(fleet, 'all', '', key, dir);
        expect(out.slice(0, 2).every((t) => t.status === 'OnHold')).toBe(true);
        expect(out.slice(2).some((t) => t.status === 'OnHold')).toBe(false);
      }
    }
  });

  it('sorts by id, make, cab, status and flags', () => {
    expect(ids('id', 'asc')).toEqual(['B2', 'D4', 'A1', 'C3', 'E5']);
    expect(ids('id', 'desc')).toEqual(['D4', 'B2', 'E5', 'C3', 'A1']);
    expect(ids('make', 'asc')).toEqual(['B2', 'D4', 'C3', 'E5', 'A1']);
    expect(ids('make', 'desc')).toEqual(['D4', 'B2', 'A1', 'E5', 'C3']);
    expect(ids('cab', 'asc')).toEqual(['D4', 'B2', 'A1', 'C3', 'E5']);
    expect(ids('cab', 'desc')).toEqual(['B2', 'D4', 'C3', 'E5', 'A1']);
    expect(ids('status', 'asc')).toEqual(['B2', 'D4', 'C3', 'A1', 'E5']);
    expect(ids('status', 'desc')).toEqual(['B2', 'D4', 'A1', 'E5', 'C3']);
    expect(ids('flags', 'asc')).toEqual(['B2', 'D4', 'E5', 'C3', 'A1']);
    expect(ids('flags', 'desc')).toEqual(['D4', 'B2', 'A1', 'C3', 'E5']);
  });

  it('unavailable filter returns OnHold and Down only', () => {
    const out = filterFleetTrucks(fleet, 'unavailable', '').map((t) => t.id);
    expect(out.sort()).toEqual(['B2', 'C3', 'D4']);
  });
});

describe('compact QR pairing payload', () => {
  const sampleOffer = {
    version: 1,
    device_id: 'dev-1234567890',
    device_name: 'Dispatch Desk',
    endpoint_url: 'http://192.168.1.42:48120',
    tailscale_hint: null,
    pubkey_b64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    one_time_token: 'tok_0123456789abcdef0123456789abcdef',
    confirm_code_6digit: '482910',
    expires_at_unix: 1800000000,
  };

  it('round-trips compact ys2 multi-endpoint payload under 180 chars', () => {
    const multiOffer = {
      ...sampleOffer,
      endpoint_url: 'http://192.168.100.3:47931',
      alt_endpoints: [
        'http://100.125.208.15:47931',
        'http://192.168.100.3:47931',
        'http://10.0.0.5:47931',
        'http://10.0.0.9:47931',
      ],
    };
    const compact = encodeCompactPairingOffer(multiOffer);
    expect(compact.startsWith('ys2|47931|192.168.100.3,100.125.208.15,10.0.0.5|')).toBe(true);
    expect(compact.length).toBeLessThan(180);
    expect(parsePairingPayload(compact)).toEqual({
      endpoint_url: 'http://192.168.100.3:47931',
      alt_endpoints: ['http://100.125.208.15:47931', 'http://10.0.0.5:47931'],
      one_time_token: multiOffer.one_time_token,
      pubkey_b64: multiOffer.pubkey_b64,
      confirm_code_6digit: multiOffer.confirm_code_6digit,
    });
  });

  it('encodes single-endpoint http offer as compact ys2 and falls back to ys1 on mismatch', () => {
    const compact = encodeCompactPairingOffer(sampleOffer);
    expect(compact.startsWith('ys2|48120|192.168.1.42|')).toBe(true);
    expect(compact.length).toBeLessThan(180);
    expect(parsePairingPayload(compact)).toEqual({
      endpoint_url: sampleOffer.endpoint_url,
      alt_endpoints: [],
      one_time_token: sampleOffer.one_time_token,
      pubkey_b64: sampleOffer.pubkey_b64,
      confirm_code_6digit: sampleOffer.confirm_code_6digit,
    });

    const mismatched = encodeCompactPairingOffer({
      ...sampleOffer,
      alt_endpoints: ['http://100.125.208.15:9999'],
    });
    expect(mismatched.startsWith('ys1|')).toBe(true);
  });

  it('parses v0.1.3 compact ys1 payload with empty alt_endpoints', () => {
    const ys1 = `ys1|${sampleOffer.endpoint_url}|${sampleOffer.one_time_token}|${sampleOffer.pubkey_b64}|${sampleOffer.confirm_code_6digit}`;
    expect(parsePairingPayload(ys1)).toEqual({
      endpoint_url: sampleOffer.endpoint_url,
      alt_endpoints: [],
      one_time_token: sampleOffer.one_time_token,
      pubkey_b64: sampleOffer.pubkey_b64,
      confirm_code_6digit: sampleOffer.confirm_code_6digit,
    });
  });

  it('round-trips legacy JSON payload with and without alt_endpoints', () => {
    const json = JSON.stringify(sampleOffer);
    expect(parsePairingPayload(json)).toEqual({
      endpoint_url: sampleOffer.endpoint_url,
      alt_endpoints: [],
      one_time_token: sampleOffer.one_time_token,
      pubkey_b64: sampleOffer.pubkey_b64,
      confirm_code_6digit: sampleOffer.confirm_code_6digit,
    });

    const jsonWithAlts = JSON.stringify({
      ...sampleOffer,
      alt_endpoints: ['http://100.125.208.15:48120', '', 42],
    });
    expect(parsePairingPayload(jsonWithAlts)).toEqual({
      endpoint_url: sampleOffer.endpoint_url,
      alt_endpoints: ['http://100.125.208.15:48120'],
      one_time_token: sampleOffer.one_time_token,
      pubkey_b64: sampleOffer.pubkey_b64,
      confirm_code_6digit: sampleOffer.confirm_code_6digit,
    });
  });

  it('rejects malformed payloads cleanly', () => {
    expect(() => parsePairingPayload('')).toThrow();
    expect(() => parsePairingPayload('   ')).toThrow();
    expect(() => parsePairingPayload('ys1|http://127.0.0.1:48120|only-two')).toThrow();
    expect(() => parsePairingPayload('ys1||tok|pk|123456')).toThrow();
    expect(() => parsePairingPayload('ys2|47931|192.168.1.1|only-four')).toThrow();
    expect(() => parsePairingPayload('ys2|abc|192.168.1.1|tok|pk|123456')).toThrow();
    expect(() => parsePairingPayload('ys2|47931||tok|pk|123456')).toThrow();
    expect(() => parsePairingPayload('ys2|47931|192.168.1.1||pk|123456')).toThrow();
    expect(() => parsePairingPayload('not-json-at-all')).toThrow();
    expect(() => parsePairingPayload(JSON.stringify({ endpoint_url: 'http://127.0.0.1:48120' }))).toThrow();
  });
});

describe('viewing a non-today date', () => {
  it('never lists a truck assigned on the viewed date as spare', async () => {
    const today = todayIso();
    loadPreviewData(today);
    const other = addDaysIso(today, 3);
    state.date = other;
    state.snapshot = await getBoard(other);
    const added = await addAssignmentRow({ date: other, row: { name: 'Tess Lane', truck: 'TRK-108', time: '05:00', cycle: 'Day', route: 'R', priority_tour: false, locked: false, exception_stamp: '' } } as never);
    state.snapshot = await getBoard(other);
    expect(added).toBeTruthy();
    const assigned = () =>
      new Set(state.snapshot!.rows.map((r) => r.truck.trim().toUpperCase()).filter(Boolean));
    expect(assigned().has('TRK-108')).toBe(true);

    const truck = { ...state.snapshot!.data.fleet['TRK-108'], note: 'edited' };
    expect(await doUpsertTruck(truck)).toBe(true);
    for (const id of state.snapshot!.spares) expect(assigned().has(id.toUpperCase())).toBe(false);
    expect(state.snapshot!.spares).not.toContain('TRK-108');

    await doImportIssues('TRK-109 check engine');
    for (const id of state.snapshot!.spares) expect(assigned().has(id.toUpperCase())).toBe(false);
    expect(state.snapshot!.spares).not.toContain('TRK-108');
    expect(state.snapshot!.date).toBe(other);
  });
});

describe('alert muting and multi-select', () => {
  it('toggles single, multi, and range row selection cleanly', () => {
    clearBoardRowSelection();
    toggleBoardRowSelection(1);
    expect(Array.from(state.selectedRowIndices)).toEqual([1]);

    toggleBoardRowSelection(3, { multi: true });
    expect(Array.from(state.selectedRowIndices).sort()).toEqual([1, 3]);

    toggleBoardRowSelection(5, { range: true });
    expect(Array.from(state.selectedRowIndices).sort()).toEqual([1, 3, 4, 5]);

    toggleBoardRowSelection(3, { multi: true });
    expect(Array.from(state.selectedRowIndices).sort()).toEqual([1, 4, 5]);

    clearBoardRowSelection();
    expect(state.selectedRowIndices.size).toBe(0);
    expect(state.lastSelectedRowIndex).toBeNull();
  });

  it('mutes and restores arrival alerts in bulk and supports undo', async () => {
    const today = todayIso();
    loadPreviewData(today);
    const resMuted = await setRowsAlertMuted({ date: today, row_indices: [0, 2], muted: true });
    expect(resMuted.data.days[today].rows[0].alert_muted).toBe(true);
    expect(resMuted.data.days[today].rows[1].alert_muted).toBeFalsy();
    expect(resMuted.data.days[today].rows[2].alert_muted).toBe(true);

    const resRestored = await setRowsAlertMuted({ date: today, row_indices: [0], muted: false });
    expect(resRestored.data.days[today].rows[0].alert_muted).toBe(false);
    expect(resRestored.data.days[today].rows[2].alert_muted).toBe(true);

    const undone = await undo(today);
    expect(undone.data.days[today].rows[0].alert_muted).toBe(true);
  });
});

describe('force-assign swapOrReplace', () => {
  it('rejects unavailable units without force, allows them with force, and rejects unknown units', async () => {
    const today = todayIso();
    loadPreviewData(today);

    // TRK-106 is OnHold in the preview fixture
    await expect(
      swapOrReplace({ date: today, target_row: 0, truck_id: 'TRK-106', force: false })
    ).rejects.toThrow(/On hold/);

    const forced = await swapOrReplace({
      date: today,
      target_row: 0,
      truck_id: 'TRK-106',
      force: true,
    });
    expect(forced.data.days[today].rows[0].truck).toBe('TRK-106');

    // Unknown unit still rejected even with force
    await expect(
      swapOrReplace({ date: today, target_row: 0, truck_id: 'NOPE-999', force: true })
    ).rejects.toThrow(/Unknown truck/);
  });
});

describe('alert severity order, hiding, and custom colors', () => {
  it('exposes the 13 canonical alert codes and resolves ranks with user overrides', () => {
    expect(DEFAULT_ALERT_ORDER).toHaveLength(13);
    expect(getAlertRank('truck_unavailable', { alert_severity_order: [] })).toBe(0);
    expect(getAlertRank('flagged_unit', { alert_severity_order: [] })).toBeGreaterThan(
      getAlertRank('sleeper_required', { alert_severity_order: [] })
    );

    const custom = { alert_severity_order: ['flagged_unit', 'unassigned', 'duplicate_truck'] };
    expect(getAlertRank('flagged_unit', custom)).toBe(0);
    expect(getAlertRank('duplicate_outside_window', custom)).toBe(2);
    expect(getAlertRank('truck_unavailable', custom)).toBeGreaterThan(2);
  });

  it('resolves valid custom colors and falls back by severity', () => {
    expect(getAlertColor('truck_unavailable', 'Error', {})).toBe('red');
    expect(getAlertColor('flagged_unit', 'Warning', {})).toBe('amber');
    expect(getAlertColor('info_note', 'Info', {})).toBe('neutral');

    const settings = {
      alert_colors: {
        flagged_unit: 'purple',
        duplicate_truck: 'orange',
        invalid_color: 'neon-pink',
      },
    };
    expect(getAlertColor('flagged_unit', 'Warning', settings)).toBe('purple');
    expect(getAlertColor('duplicate_outside_window', 'Error', settings)).toBe('orange');
    expect(getAlertColor('invalid_color', 'Warning', settings)).toBe('amber');
  });

  it('sorts preview issues by alert_severity_order and hides any error or warning code', () => {
    const today = todayIso();
    const snap = loadPreviewData(today);
    const data = snap.data;
    // TRK-103 is active & flagged day cab in preview fixture
    const rows = [
      {
        name: 'Driver One',
        truck: 'TRK-103',
        time: '06:00',
        cycle: 'Day',
        route: 'Solo 2',
        priority_tour: true,
        locked: false,
        exception_stamp: '',
      },
      {
        name: 'Driver Two',
        truck: 'TRK-103',
        time: '10:00',
        cycle: 'Day',
        route: 'Standard',
        priority_tour: false,
        locked: false,
        exception_stamp: '',
      },
      {
        name: 'Driver Three',
        truck: 'NOPE-404',
        time: '12:00',
        cycle: 'Day',
        route: 'Standard',
        priority_tour: false,
        locked: false,
        exception_stamp: '',
      },
    ];

    data.settings.alert_severity_order = ['flagged_unit', 'sleeper_required', 'duplicate_truck'];
    const sorted = computePreviewIssues(rows, data);
    expect(sorted[0].map((i) => i.code)).toEqual([
      'flagged_unit',
      'sleeper_required',
      'duplicate_outside_window',
    ]);

    data.settings.hidden_issue_codes = ['sleeper_required', 'duplicate_truck', 'unknown_truck'];
    const filtered = computePreviewIssues(rows, data);
    expect(filtered[0].map((i) => i.code)).toEqual(['flagged_unit']);
    expect(filtered[1].map((i) => i.code)).toEqual(['flagged_unit']);
    expect(filtered[2]).toEqual([]);
  });
});
