import { escapeHtml, state } from '../state/store';
import { buildTruckHistory, filterTruckHistory, historyRangeForPreset } from '../truck-history';

type RangeChoice = 'week' | 'month' | 'year' | 'custom';

let lastQuery = '';
let lastRange: RangeChoice = 'year';
let customStart = '';
let customEnd = '';

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function renderRows(query: string, rangeChoice: RangeChoice, start: string, end: string): string {
  const data = state.snapshot?.data;
  if (!data || !query.trim()) {
    return '<tr><td colspan="4" style="text-align:center;color:var(--text-muted);padding:24px;">Enter a truck number to see its saved assignment history.</td></tr>';
  }
  const today = todayIso();
  const range = rangeChoice === 'custom'
    ? { start, end }
    : historyRangeForPreset(rangeChoice, today);
  if (!range.start || !range.end || range.start > range.end) {
    return '<tr><td colspan="4" style="text-align:center;color:var(--amber-warn);padding:24px;">Choose a valid start and end date.</td></tr>';
  }
  const rows = filterTruckHistory(buildTruckHistory(data, query), range);
  if (rows.length === 0) {
    return '<tr><td colspan="4" style="text-align:center;color:var(--text-muted);padding:24px;">No saved assignments for this truck in that date range.</td></tr>';
  }
  return rows.map((row) => `
    <tr>
      <td class="mono tabular">${escapeHtml(row.date)}${row.throughDate > row.date ? ` <span class="badge badge-violet" title="Tour spans both dates">through ${escapeHtml(row.throughDate)}</span>` : ''}</td>
      <td>${escapeHtml(row.driver)}</td>
      <td>${escapeHtml(row.route || '—')}</td>
      <td class="mono tabular">${escapeHtml(row.time || '—')}</td>
    </tr>`).join('');
}

export function renderTruckHistoryView(container: HTMLElement, onBack: () => void): void {
  container.innerHTML = `
    <section data-truck-history-shell>
      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;">
        <div>
          <h1 style="margin:0;font-size:24px;font-weight:700;letter-spacing:-0.02em;">Truck history</h1>
          <p style="margin:4px 0 0;font-size:13px;color:var(--text-muted);">Search saved assignments by truck. Solo 2 / priority tours count across both days.</p>
        </div>
        <button type="button" class="btn" data-history-back>Back to fleet</button>
      </div>
      <div class="card" style="display:flex;align-items:end;gap:10px;flex-wrap:wrap;margin-bottom:14px;padding:14px;">
        <label class="field" style="flex:1;min-width:190px;margin:0;">
          <span class="field-label">Truck number</span>
          <input class="input mono" type="search" data-history-truck placeholder="Enter truck number" value="${escapeHtml(lastQuery)}" aria-label="Search truck assignment history" />
        </label>
        <label class="field" style="min-width:155px;margin:0;">
          <span class="field-label">Date range</span>
          <select class="input" data-history-range aria-label="History date range">
            <option value="week"${lastRange === 'week' ? ' selected' : ''}>Last 7 days</option>
            <option value="month"${lastRange === 'month' ? ' selected' : ''}>Last 30 days</option>
            <option value="year"${lastRange === 'year' ? ' selected' : ''}>Last year</option>
            <option value="custom"${lastRange === 'custom' ? ' selected' : ''}>Custom dates</option>
          </select>
        </label>
        <label class="field" data-history-start-wrap style="min-width:145px;margin:0;${lastRange === 'custom' ? '' : 'display:none;'}">
          <span class="field-label">From</span>
          <input class="input" type="date" data-history-start value="${escapeHtml(customStart)}" />
        </label>
        <label class="field" data-history-end-wrap style="min-width:145px;margin:0;${lastRange === 'custom' ? '' : 'display:none;'}">
          <span class="field-label">To</span>
          <input class="input" type="date" data-history-end value="${escapeHtml(customEnd)}" />
        </label>
      </div>
      <section class="panel" aria-label="Truck assignment history">
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Date</th><th>Driver</th><th>Route / tour</th><th>Time</th></tr></thead>
            <tbody data-history-results>${renderRows(lastQuery, lastRange, customStart, customEnd)}</tbody>
          </table>
        </div>
      </section>
      <p style="margin:10px 2px;color:var(--text-muted);font-size:12px;">History only reflects schedule data still retained on this device or shared workspace. Changing retention does not restore already-pruned days.</p>
    </section>
  `;

  const shell = container.querySelector('[data-truck-history-shell]') as HTMLElement;
  shell.querySelector('[data-history-back]')?.addEventListener('click', onBack);
  const queryInput = shell.querySelector<HTMLInputElement>('[data-history-truck]')!;
  const rangeInput = shell.querySelector<HTMLSelectElement>('[data-history-range]')!;
  const startInput = shell.querySelector<HTMLInputElement>('[data-history-start]')!;
  const endInput = shell.querySelector<HTMLInputElement>('[data-history-end]')!;
  const results = shell.querySelector<HTMLElement>('[data-history-results]')!;
  const update = () => {
    lastQuery = queryInput.value;
    lastRange = rangeInput.value as RangeChoice;
    customStart = startInput.value;
    customEnd = endInput.value;
    shell.querySelector<HTMLElement>('[data-history-start-wrap]')!.style.display = lastRange === 'custom' ? '' : 'none';
    shell.querySelector<HTMLElement>('[data-history-end-wrap]')!.style.display = lastRange === 'custom' ? '' : 'none';
    results.innerHTML = renderRows(lastQuery, lastRange, customStart, customEnd);
  };
  queryInput.addEventListener('input', update);
  rangeInput.addEventListener('change', update);
  startInput.addEventListener('change', update);
  endInput.addEventListener('change', update);
}
