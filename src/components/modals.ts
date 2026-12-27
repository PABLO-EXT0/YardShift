// Modals, popovers, and context menus for YardShift (zero emojis).

import jsQR from 'jsqr';
import qrcode from 'qrcode-generator';
import { encodeCompactPairingOffer, previewImportIssues } from '../api';
import { icon } from '../icons';
import {
  changeDate,
  doAddRow,
  doCreatePairingOffer,
  doDeleteRow,
  doImportIssues,
  doPairDevice,
  doPasteSheet,
  doReorderRow,
  doSwapOrReplace,
  doUpdateRow,
  doUpsertTruck,
  escapeHtml,
  getCalendarWindow,
  matchesPriorityRegex,
  rankEligibleSpares,
  showToast,
  state,
  stepDate,
} from '../state/store';
import type { AssignmentRow, PasteMode, PendingReactivation, Truck, TruckStatus } from '../types';

let activeCleanup: (() => void) | null = null;

function getOverlayRoot(): HTMLElement {
  let root = document.getElementById('overlay-root');
  if (!root) {
    root = document.createElement('div');
    root.id = 'overlay-root';
    document.body.appendChild(root);
  }
  return root;
}

export function closeOverlay(): void {
  if (activeCleanup) {
    const fn = activeCleanup;
    activeCleanup = null;
    fn();
  }
  const root = document.getElementById('overlay-root');
  if (root) root.innerHTML = '';
}

function mountOverlay(html: string, onMount: (root: HTMLElement) => void): void {
  closeOverlay();
  const root = getOverlayRoot();
  root.innerHTML = html;

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeOverlay();
    }
  };
  document.addEventListener('keydown', onKeyDown);
  activeCleanup = () => {
    document.removeEventListener('keydown', onKeyDown);
  };

  onMount(root);
}

// ── QR SVG helper (shared with sync view) ────────────────────────────────────

export function renderQrSvg(payload: string, cellSize = 6): string {
  const qr = qrcode(0, 'L');
  qr.addData(payload);
  qr.make();
  const svg = qr.createSvgTag({ cellSize, margin: 4, scalable: true });
  // Explicit pixel size so the SVG never collapses to 0x0 inside .qr-box.
  return svg.replace(/<svg\b/, '<svg width="184" height="184"');
}

export async function decodeQrFromImageFile(file: File): Promise<string | null> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Could not read image'));
    });
    const maxSrc = Math.max(img.width, img.height, 1);
    const targets = [1400, 900, 520];
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    for (const target of targets) {
      const scale = Math.min(1, target / maxSrc);
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const decoded = jsQR(imgData.data, imgData.width, imgData.height, {
        inversionAttempts: 'attemptBoth',
      });
      if (decoded?.data) return decoded.data;
    }
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ── 1. Add / Edit Assignment Row Composer ────────────────────────────────────

export interface RowComposerOptions {
  mode: 'add' | 'edit';
  rowIndex?: number;
  initialRow?: Partial<AssignmentRow>;
  insertAfterIndex?: number | null;
}

export function openRowComposerModal(options: RowComposerOptions): void {
  const snap = state.snapshot;
  if (!snap) return;

  const isEdit = options.mode === 'edit' && typeof options.rowIndex === 'number';
  const existing = isEdit ? snap.rows[options.rowIndex!] : undefined;
  const base: Partial<AssignmentRow> = existing ?? options.initialRow ?? {};

  const buildTruckOptions = (selectedTruck: string, priority: boolean, driverName: string): string => {
    const current = selectedTruck.trim().toUpperCase();
    const ranked = rankEligibleSpares(snap, { name: driverName, priority_tour: priority });
    const spareIds = new Set(ranked.map((r) => r.id.toUpperCase()));
    const fleet = snap.data.fleet;

    const opts: string[] = [`<option value=""${!current ? ' selected' : ''}>Unassigned (blank)</option>`];

    if (current && !spareIds.has(current)) {
      const t = fleet[current];
      const meta = t ? `${t.make || 'Unit'}${t.is_sleeper ? ' · Sleeper' : ''}` : 'Current';
      opts.push(
        `<option value="${escapeHtml(current)}" selected>${escapeHtml(current)} — ${escapeHtml(meta)} (current)</option>`
      );
    }

    if (ranked.length > 0) {
      opts.push('<optgroup label="Spare trucks (ranked)">');
      for (const item of ranked) {
        const sel = current === item.id.toUpperCase() ? ' selected' : '';
        opts.push(
          `<option value="${escapeHtml(item.id)}"${sel}>${escapeHtml(item.id)} — ${escapeHtml(item.truck.make || 'Unit')} · ${escapeHtml(item.hint)}</option>`
        );
      }
      opts.push('</optgroup>');
    }

    const others = Object.values(fleet)
      .filter((t) => !spareIds.has(t.id.toUpperCase()) && t.id.toUpperCase() !== current)
      .sort((a, b) => a.id.localeCompare(b.id));

    if (others.length > 0) {
      opts.push('<optgroup label="Other fleet units">');
      for (const t of others) {
        const status = t.status === 'Active' ? 'In use' : t.status === 'OnHold' ? 'On hold' : 'Down';
        const sel = current === t.id.toUpperCase() ? ' selected' : '';
        opts.push(
          `<option value="${escapeHtml(t.id)}"${sel}>${escapeHtml(t.id)} — ${escapeHtml(t.make || 'Unit')}${t.is_sleeper ? ' · Sleeper' : ''} (${status})</option>`
        );
      }
      opts.push('</optgroup>');
    }

    return opts.join('');
  };

  const hasSelectedAfter =
    !isEdit &&
    typeof (options.insertAfterIndex ?? state.selectedRowIndex) === 'number' &&
    (options.insertAfterIndex ?? state.selectedRowIndex)! >= 0 &&
    (options.insertAfterIndex ?? state.selectedRowIndex)! < snap.rows.length;

  const afterIdx = (options.insertAfterIndex ?? state.selectedRowIndex) ?? snap.rows.length - 1;
  const afterName = hasSelectedAfter ? snap.rows[afterIdx]?.name || `Row ${afterIdx + 1}` : '';

  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="row-modal-title">
        <div class="modal-header">
          <h2 class="modal-title" id="row-modal-title">${isEdit ? 'Edit assignment row' : 'Add assignment row'}</h2>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" data-close-modal aria-label="Close modal">${icon('x', 16)}</button>
        </div>
        <form id="row-composer-form">
          <div class="modal-body">
            <div class="form-grid">
              <label class="field">
                <span class="field-label">Driver name</span>
                <input class="input" name="name" type="text" placeholder="e.g. Jordan Rivera" value="${escapeHtml(base.name ?? '')}" autocomplete="off" required />
              </label>
              <label class="field">
                <span class="field-label">Arrival time</span>
                <input class="input tabular" name="time" type="text" placeholder="06:00" value="${escapeHtml(base.time ?? '')}" autocomplete="off" />
              </label>
            </div>

            <div class="form-grid">
              <label class="field">
                <span class="field-label">Route</span>
                <input class="input" name="route" type="text" placeholder="e.g. Route A1 or Long-haul West" value="${escapeHtml(base.route ?? '')}" autocomplete="off" />
                <span class="field-hint" id="route-priority-hint">Priority tour updates automatically when route matches rules.</span>
              </label>
              <label class="field">
                <span class="field-label">Cycle check</span>
                <input class="input tabular" name="cycle" type="text" placeholder="Day / LH / Eve" value="${escapeHtml(base.cycle ?? '')}" autocomplete="off" />
              </label>
            </div>

            <label class="field">
              <span class="field-label">Truck assignment</span>
              <select class="select mono" name="truck" id="row-truck-select">
                ${buildTruckOptions(base.truck ?? '', Boolean(base.priority_tour), base.name ?? '')}
              </select>
            </label>

            <div style="display:flex;flex-wrap:wrap;gap:16px;align-items:center;">
              <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
                <input type="checkbox" name="priority_tour" ${base.priority_tour ? 'checked' : ''} />
                <span>${escapeHtml(snap.data.settings.priority_tour_label || 'Priority tour')}</span>
              </label>
              <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
                <input type="checkbox" name="locked" ${base.locked ? 'checked' : ''} />
                <span>Lock row</span>
              </label>
            </div>

            ${
              !isEdit
                ? `
            <label class="field">
              <span class="field-label">Insert position</span>
              <select class="select" name="position">
                <option value="append" selected>Append to bottom of board</option>
                ${
                  hasSelectedAfter
                    ? `<option value="after">Insert after ${escapeHtml(afterName)} (row ${afterIdx + 1})</option>`
                    : ''
                }
              </select>
            </label>`
                : ''
            }
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
            ${
              !isEdit
                ? `<button type="submit" class="btn" data-add-another="true">${icon('plus', 14)} Add &amp; add another</button>`
                : ''
            }
            <button type="submit" class="btn btn-primary">${isEdit ? 'Save changes' : 'Add row'}</button>
          </div>
        </form>
      </div>
    </div>
  `;

  mountOverlay(html, (root) => {
    root.querySelector('[data-close-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeOverlay();
    });
    root.querySelectorAll('[data-close-modal]').forEach((btn) =>
      btn.addEventListener('click', () => closeOverlay())
    );

    const form = root.querySelector('#row-composer-form') as HTMLFormElement;
    const nameInput = form.querySelector('input[name="name"]') as HTMLInputElement;
    const routeInput = form.querySelector('input[name="route"]') as HTMLInputElement;
    const priorityCheckbox = form.querySelector('input[name="priority_tour"]') as HTMLInputElement;
    const truckSelect = form.querySelector('#row-truck-select') as HTMLSelectElement;
    const priorityHint = form.querySelector('#route-priority-hint') as HTMLElement;

    let priorityTouched = Boolean(base.priority_tour);
    const refreshTruckChoices = (): void => {
      const currentVal = truckSelect.value;
      truckSelect.innerHTML = buildTruckOptions(
        currentVal,
        priorityCheckbox.checked,
        nameInput.value
      );
      if ([...truckSelect.options].some((o) => o.value === currentVal)) {
        truckSelect.value = currentVal;
      }
    };

    priorityCheckbox.addEventListener('change', () => {
      priorityTouched = true;
      refreshTruckChoices();
    });

    nameInput.addEventListener('change', refreshTruckChoices);

    routeInput.addEventListener('input', () => {
      const matches = matchesPriorityRegex(
        routeInput.value,
        snap.data.settings.priority_tour_match_regex
      );
      if (!priorityTouched) {
        priorityCheckbox.checked = matches;
        refreshTruckChoices();
      }
      priorityHint.textContent = matches
        ? `Matches ${snap.data.settings.priority_tour_label} rule.`
        : 'Priority tour updates automatically when route matches rules.';
    });

    let addAnother = false;
    form.querySelector('[data-add-another]')?.addEventListener('click', () => {
      addAnother = true;
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const payload: Partial<AssignmentRow> = {
        name: String(fd.get('name') ?? '').trim(),
        time: String(fd.get('time') ?? '').trim(),
        route: String(fd.get('route') ?? '').trim(),
        cycle: String(fd.get('cycle') ?? '').trim(),
        truck: String(fd.get('truck') ?? '').trim().toUpperCase(),
        priority_tour: priorityCheckbox.checked,
        locked: (form.querySelector('input[name="locked"]') as HTMLInputElement).checked,
      };

      if (!payload.name) {
        nameInput.focus();
        return;
      }

      if (isEdit) {
        const ok = await doUpdateRow(options.rowIndex!, payload);
        if (ok) closeOverlay();
      } else {
        const pos = String(fd.get('position') ?? 'append');
        const idx = pos === 'after' && hasSelectedAfter ? afterIdx + 1 : undefined;
        const ok = await doAddRow(payload, idx);
        if (!ok) {
          addAnother = false;
          return;
        }
        if (addAnother) {
          addAnother = false;
          openRowComposerModal({ mode: 'add', insertAfterIndex: state.selectedRowIndex });
        } else {
          closeOverlay();
        }
      }
    });

    nameInput.focus();
    nameInput.select();
  });
}

// ── 2. Paste Sheet Modal ─────────────────────────────────────────────────────

export function openPasteSheetModal(initialMode: PasteMode = 'table'): void {
  let mode: PasteMode = initialMode;
  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="paste-modal-title">
        <div class="modal-header">
          <h2 class="modal-title" id="paste-modal-title">Paste schedule sheet</h2>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" data-close-modal aria-label="Close modal">${icon('x', 16)}</button>
        </div>
        <form id="paste-sheet-form">
          <div class="modal-body">
            <div style="display:flex;gap:8px;flex-wrap:wrap;" role="tablist" aria-label="Paste mode">
              ${(
                [
                  ['table', 'Full table'],
                  ['names', 'Names only'],
                  ['trucks', 'Trucks column'],
                  ['refresh', 'Refresh'],
                ] as Array<[PasteMode, string]>
              )
                .map(
                  ([id, label]) =>
                    `<button type="button" class="btn btn-sm${id === mode ? ' btn-primary' : ''}" data-paste-mode="${id}">${label}</button>`
                )
                .join('')}
            </div>

            <label class="field">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <span class="field-label">Spreadsheet rows (tab-separated)</span>
                <button type="button" class="btn btn-ghost btn-sm" id="btn-read-clipboard">${icon('paste', 14)} Read clipboard</button>
              </div>
              <textarea class="textarea" name="text" rows="8" placeholder="Driver Name&#9;TRK-101&#9;06:00&#9;Day&#9;Route A1"></textarea>
              <span class="field-hint">Tip: copy directly from Excel, Google Sheets, or LibreOffice Calc.</span>
            </label>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
            <button type="submit" class="btn btn-primary">${icon('check', 14)} Apply sheet</button>
          </div>
        </form>
      </div>
    </div>
  `;

  mountOverlay(html, (root) => {
    root.querySelector('[data-close-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeOverlay();
    });
    root.querySelectorAll('[data-close-modal]').forEach((btn) =>
      btn.addEventListener('click', () => closeOverlay())
    );

    const textarea = root.querySelector('textarea[name="text"]') as HTMLTextAreaElement;
    root.querySelectorAll('[data-paste-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        mode = (btn as HTMLElement).dataset.pasteMode as PasteMode;
        root.querySelectorAll('[data-paste-mode]').forEach((b) => {
          b.classList.toggle('btn-primary', (b as HTMLElement).dataset.pasteMode === mode);
        });
      });
    });

    root.querySelector('#btn-read-clipboard')?.addEventListener('click', async () => {
      try {
        const text = await navigator.clipboard.readText();
        textarea.value = text;
        textarea.focus();
      } catch {
        showToast('Clipboard access blocked — paste with Ctrl+V', 'danger');
      }
    });

    root.querySelector('#paste-sheet-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = textarea.value;
      if (!text.trim()) {
        textarea.focus();
        return;
      }
      const ok = await doPasteSheet(mode, text);
      if (ok) closeOverlay();
    });

    textarea.focus();
  });
}

// ── 3. Import Issues Modal ───────────────────────────────────────────────────

function showReactivationStep(
  root: HTMLElement,
  text: string,
  items: PendingReactivation[],
  _originalBody: string
): void {
  const modal = root.querySelector('.modal') as HTMLElement;
  const rows = items
    .map((r) => {
      const status = r.previous_status === 'Down' ? 'Down' : 'On hold';
      const cab = r.is_sleeper ? 'Sleeper' : 'Day cab';
      return `
        <label class="field" style="display:flex;align-items:flex-start;gap:10px;padding:8px 0;border-bottom:1px solid var(--border, rgba(128,128,128,.25));">
          <input type="checkbox" data-reactivate="${escapeHtml(r.id)}" checked />
          <span style="flex:1;min-width:0;">
            <strong class="tabular">${escapeHtml(r.id)}</strong>
            <span class="field-hint"> ${escapeHtml(r.make || 'Unit')} · ${cab}</span>
            <span class="badge">${status}</span>
            <span class="field-hint" style="display:block;">${r.previous_note ? escapeHtml(r.previous_note) : 'No note'}</span>
          </span>
          <span class="field-label">Return to Active</span>
        </label>`;
    })
    .join('');
  modal.innerHTML = `
    <div class="modal-header">
      <h2 class="modal-title" id="issues-modal-title">Confirm trucks returning to Active</h2>
      <button type="button" class="btn btn-ghost btn-icon btn-sm" data-close-modal aria-label="Close modal">${icon('x', 16)}</button>
    </div>
    <div class="modal-body">
      <p class="field-hint">These trucks are not in the report and would return to Active. Uncheck a truck to keep it On hold / Down.</p>
      ${rows}
    </div>
    <div class="modal-footer">
      <button type="button" class="btn btn-ghost" data-back>Back</button>
      <button type="button" class="btn btn-primary" data-apply>Apply changes</button>
    </div>`;
  modal.querySelector('[data-close-modal]')?.addEventListener('click', () => closeOverlay());
  modal.querySelector('[data-back]')?.addEventListener('click', () => {
    closeOverlay();
    openImportIssuesModal();
    const ta = document.querySelector('#overlay-root textarea[name="text"]') as HTMLTextAreaElement | null;
    if (ta) ta.value = text;
  });
  modal.querySelector('[data-apply]')?.addEventListener('click', async () => {
    const keep = Array.from(modal.querySelectorAll<HTMLInputElement>('input[data-reactivate]'))
      .filter((c) => !c.checked)
      .map((c) => c.dataset.reactivate as string);
    const res = await doImportIssues(text, keep);
    if (res) closeOverlay();
  });
}

export function openImportIssuesModal(): void {
  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="issues-modal-title">
        <div class="modal-header">
          <h2 class="modal-title" id="issues-modal-title">Import issue report</h2>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" data-close-modal aria-label="Close modal">${icon('x', 16)}</button>
        </div>
        <form id="import-issues-form">
          <div class="modal-body">
            <label class="field">
              <span class="field-label">Paste telematics, ELD, or shop report</span>
              <textarea class="textarea" name="text" rows="8" placeholder="TRK-103 ELD sensor check needed&#10;TRK-107 Coolant fault — down"></textarea>
              <span class="field-hint">Units listed in the report will be flagged with your configured issue label.</span>
            </label>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
            <button type="submit" class="btn btn-primary">${icon('upload', 14)} Import issues</button>
          </div>
        </form>
      </div>
    </div>
  `;

  mountOverlay(html, (root) => {
    root.querySelector('[data-close-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeOverlay();
    });
    root.querySelectorAll('[data-close-modal]').forEach((btn) =>
      btn.addEventListener('click', () => closeOverlay())
    );
    const textarea = root.querySelector('textarea[name="text"]') as HTMLTextAreaElement;
    const originalBody = root.querySelector('.modal')?.innerHTML ?? '';
    root.querySelector('#import-issues-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!textarea.value.trim()) {
        textarea.focus();
        return;
      }
      const text = textarea.value;
      let reactivations: PendingReactivation[];
      try {
        reactivations = (await previewImportIssues(text)).reactivations;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'danger', { durationMs: 4500 });
        return;
      }
      if (reactivations.length === 0) {
        const res = await doImportIssues(text, []);
        if (res) closeOverlay();
        return;
      }
      showReactivationStep(root, text, reactivations, originalBody);
    });
    textarea.focus();
  });
}

// ── 4. Add / Edit Truck Modal ────────────────────────────────────────────────

export function openTruckModal(existing?: Truck): void {
  const isEdit = Boolean(existing);
  const t: Truck = existing ?? {
    id: '',
    make: '',
    is_sleeper: false,
    tags: [],
    status: 'Active',
    flagged: false,
    note: '',
    updated_rev: state.snapshot?.data.revision ?? 0,
  };

  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="truck-modal-title">
        <div class="modal-header">
          <h2 class="modal-title" id="truck-modal-title">${isEdit ? `Edit ${escapeHtml(t.id)}` : 'Add truck'}</h2>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" data-close-modal aria-label="Close modal">${icon('x', 16)}</button>
        </div>
        <form id="truck-form">
          <div class="modal-body">
            <div class="form-grid">
              <label class="field">
                <span class="field-label">Unit ID</span>
                <input class="input mono" name="id" type="text" placeholder="TRK-110" value="${escapeHtml(t.id)}" ${isEdit ? 'readonly' : ''} required />
              </label>
              <label class="field">
                <span class="field-label">Make</span>
                <input class="input" name="make" type="text" placeholder="Kenworth / Volvo / Freightliner" value="${escapeHtml(t.make)}" />
              </label>
            </div>
            <div class="form-grid">
              <label class="field">
                <span class="field-label">Status</span>
                <select class="select" name="status">
                  <option value="Active"${t.status === 'Active' ? ' selected' : ''}>Active</option>
                  <option value="OnHold"${t.status === 'OnHold' ? ' selected' : ''}>On hold</option>
                  <option value="Down"${t.status === 'Down' ? ' selected' : ''}>Down</option>
                </select>
              </label>
              <label class="field">
                <span class="field-label">Tags (comma-separated)</span>
                <input class="input" name="tags" type="text" placeholder="sleeper, east" value="${escapeHtml(t.tags.join(', '))}" />
              </label>
            </div>
            <div style="display:flex;gap:16px;flex-wrap:wrap;">
              <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
                <input type="checkbox" name="is_sleeper" ${t.is_sleeper ? 'checked' : ''} />
                <span>Sleeper cab</span>
              </label>
              <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
                <input type="checkbox" name="flagged" ${t.flagged ? 'checked' : ''} />
                <span>Flagged (${escapeHtml(state.snapshot?.data.settings.issue_flag_label || 'Issue')})</span>
              </label>
            </div>
            <label class="field">
              <span class="field-label">Note</span>
              <input class="input" name="note" type="text" placeholder="Optional shop or inspection note" value="${escapeHtml(t.note)}" />
            </label>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
            <button type="submit" class="btn btn-primary">${isEdit ? 'Save truck' : 'Add truck'}</button>
          </div>
        </form>
      </div>
    </div>
  `;

  mountOverlay(html, (root) => {
    root.querySelector('[data-close-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeOverlay();
    });
    root.querySelectorAll('[data-close-modal]').forEach((btn) =>
      btn.addEventListener('click', () => closeOverlay())
    );
    const form = root.querySelector('#truck-form') as HTMLFormElement;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const id = String(fd.get('id') ?? '').trim().toUpperCase();
      if (!id) return;
      const tags = String(fd.get('tags') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const truck: Truck = {
        id,
        make: String(fd.get('make') ?? '').trim(),
        is_sleeper: (form.querySelector('input[name="is_sleeper"]') as HTMLInputElement).checked,
        tags,
        status: String(fd.get('status') ?? 'Active') as TruckStatus,
        flagged: (form.querySelector('input[name="flagged"]') as HTMLInputElement).checked,
        note: String(fd.get('note') ?? '').trim(),
        updated_rev: t.updated_rev,
      };
      const ok = await doUpsertTruck(truck);
      if (ok) closeOverlay();
    });
    const focusEl = form.querySelector(isEdit ? 'input[name="make"]' : 'input[name="id"]') as HTMLInputElement;
    focusEl?.focus();
  });
}

// ── 5. Bulk Paste Trucks Modal ───────────────────────────────────────────────

export function openBulkPasteTrucksModal(): void {
  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="bulk-trucks-title">
        <div class="modal-header">
          <h2 class="modal-title" id="bulk-trucks-title">Paste fleet trucks</h2>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" data-close-modal aria-label="Close modal">${icon('x', 16)}</button>
        </div>
        <form id="bulk-trucks-form">
          <div class="modal-body">
            <label class="field">
              <span class="field-label">One truck per line (ID, optional Make, optional sleeper)</span>
              <textarea class="textarea" name="text" rows="8" placeholder="TRK-101, Kenworth&#10;TRK-102, Freightliner&#10;PRI-201, Volvo, sleeper"></textarea>
              <span class="field-hint">Accepts comma or tab-separated values. Existing IDs are updated cleanly.</span>
            </label>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
            <button type="submit" class="btn btn-primary">${icon('plus', 14)} Add trucks</button>
          </div>
        </form>
      </div>
    </div>
  `;

  mountOverlay(html, (root) => {
    root.querySelector('[data-close-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeOverlay();
    });
    root.querySelectorAll('[data-close-modal]').forEach((btn) =>
      btn.addEventListener('click', () => closeOverlay())
    );
    const textarea = root.querySelector('textarea[name="text"]') as HTMLTextAreaElement;
    root.querySelector('#bulk-trucks-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const lines = textarea.value
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length === 0) {
        textarea.focus();
        return;
      }
      let saved = 0;
      for (const line of lines) {
        const parts = line.split(/[\t,]+/).map((p) => p.trim());
        const id = (parts[0] ?? '').toUpperCase();
        if (!id) continue;
        const make = parts[1] ?? '';
        const isSleeper =
          (parts[2] ?? '').toLowerCase().includes('sleep') ||
          id.startsWith('PRI') ||
          line.toLowerCase().includes('sleeper');
        const ok = await doUpsertTruck({
          id,
          make,
          is_sleeper: isSleeper,
          tags: isSleeper ? ['sleeper'] : [],
          status: 'Active',
          flagged: false,
          note: '',
          updated_rev: state.snapshot?.data.revision ?? 0,
        });
        if (ok) saved += 1;
      }
      showToast(`Added ${saved} truck${saved === 1 ? '' : 's'}`, 'accent');
      closeOverlay();
    });
    textarea.focus();
  });
}

// ── 6. Confirm Exception Modal ───────────────────────────────────────────────

export function openConfirmExceptionModal(options: {
  rowIndex: number;
  title?: string;
  message: string;
  onConfirm: () => Promise<void> | void;
}): void {
  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal" style="max-width:440px;" role="dialog" aria-modal="true" aria-labelledby="exc-modal-title">
        <div class="modal-header">
          <h2 class="modal-title" id="exc-modal-title">${escapeHtml(options.title ?? 'Confirm dispatch exception')}</h2>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" data-close-modal aria-label="Close modal">${icon('x', 16)}</button>
        </div>
        <div class="modal-body">
          <div style="display:flex;gap:12px;align-items:flex-start;">
            <span style="color:var(--amber-warn);margin-top:2px;">${icon('alert', 18)}</span>
            <p style="margin:0;color:var(--text-secondary);font-size:13px;">${escapeHtml(options.message)}</p>
          </div>
          <p class="field-hint" style="margin:0;">Confirming records an exception stamp on this row until it changes.</p>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
          <button type="button" class="btn btn-primary" id="btn-confirm-exc">${icon('check', 14)} Confirm exception</button>
        </div>
      </div>
    </div>
  `;

  mountOverlay(html, (root) => {
    root.querySelector('[data-close-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeOverlay();
    });
    root.querySelectorAll('[data-close-modal]').forEach((btn) =>
      btn.addEventListener('click', () => closeOverlay())
    );
    root.querySelector('#btn-confirm-exc')?.addEventListener('click', async () => {
      await options.onConfirm();
      closeOverlay();
    });
  });
}

// ── 7. 14-day Calendar Popover ───────────────────────────────────────────────

export function openCalendarPopover(anchor: HTMLElement): void {
  const rect = anchor.getBoundingClientRect();
  const days = getCalendarWindow(state.date, 14);
  const top = Math.min(window.innerHeight - 210, rect.bottom + 8);
  const left = Math.max(12, Math.min(window.innerWidth - 292, rect.left));

  const html = `
    <div style="position:fixed;inset:0;z-index:390;" data-close-cal></div>
    <div class="menu-popover" style="top:${top}px;left:${left}px;width:280px;padding:12px;" role="dialog" aria-label="Choose schedule date">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
        <button type="button" class="btn btn-ghost btn-icon btn-sm" data-shift="-7" aria-label="Previous week">${icon('chevronLeft', 14)}</button>
        <span style="font-size:13px;font-weight:600;">14-day picker</span>
        <button type="button" class="btn btn-ghost btn-icon btn-sm" data-shift="7" aria-label="Next week">${icon('chevronRight', 14)}</button>
      </div>
      <div class="calendar-grid">
        ${days
          .map(
            (d) => `
          <button
            type="button"
            class="calendar-day${d.iso === state.date ? ' is-selected' : ''}"
            data-pick-date="${d.iso}"
            title="${d.iso}${d.isToday ? ' (Today)' : ''}"
            style="${d.isToday && d.iso !== state.date ? 'box-shadow:inset 0 0 0 1px var(--accent);color:var(--text-primary);' : ''}"
          >
            <div style="font-size:9px;line-height:1;opacity:.75;">${d.dayLabel}</div>
            <div style="font-size:12px;line-height:1.2;">${d.dateNum}</div>
          </button>`
          )
          .join('')}
      </div>
    </div>
  `;

  mountOverlay(html, (root) => {
    root.querySelector('[data-close-cal]')?.addEventListener('click', () => closeOverlay());
    root.querySelectorAll('[data-pick-date]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const iso = (btn as HTMLElement).dataset.pickDate!;
        closeOverlay();
        void changeDate(iso);
      });
    });
    root.querySelectorAll('[data-shift]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const delta = Number((btn as HTMLElement).dataset.shift ?? 0);
        await stepDate(delta);
        openCalendarPopover(anchor);
      });
    });
  });
}

// ── 8. Quick Replace Right-click / ⋮ Context Menu ────────────────────────────

export function openQuickReplaceMenu(x: number, y: number, rowIndex: number): void {
  const snap = state.snapshot;
  const row = snap?.rows[rowIndex];
  if (!snap || !row) return;

  const ranked = rankEligibleSpares(snap, row).slice(0, 6);
  const issues = snap.issues[rowIndex] ?? [];
  const hasUnconfirmedIssue = issues.some((i) => i.severity === 'Error' || i.severity === 'Warning');

  const menuW = 228;
  const estH = 260 + ranked.length * 34;
  const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, x));
  const top = Math.max(8, Math.min(window.innerHeight - estH - 8, y));

  const html = `
    <div style="position:fixed;inset:0;z-index:390;" data-close-menu></div>
    <div class="menu-popover" style="top:${top}px;left:${left}px;width:${menuW}px;" role="menu">
      <div style="padding:6px 10px 4px;font-size:11px;font-weight:600;color:var(--text-muted);">${escapeHtml(row.name || `Row ${rowIndex + 1}`)}</div>
      <button type="button" class="menu-item" role="menuitem" data-act="edit">${icon('edit', 14)} Edit row</button>
      <button type="button" class="menu-item" role="menuitem" data-act="up"${rowIndex <= 0 ? ' disabled' : ''}>${icon('arrowUp', 14)} Move up <span style="margin-left:auto;color:var(--text-muted);">&uarr;</span></button>
      <button type="button" class="menu-item" role="menuitem" data-act="down"${rowIndex >= (snap?.rows.length ?? 0) - 1 ? ' disabled' : ''}>${icon('arrowDown', 14)} Move down <span style="margin-left:auto;color:var(--text-muted);">&darr;</span></button>
      <button type="button" class="menu-item" role="menuitem" data-act="lock">${icon(row.locked ? 'unlock' : 'lock', 14)} ${row.locked ? 'Unlock row' : 'Lock row'}</button>
      ${
        hasUnconfirmedIssue
          ? `<button type="button" class="menu-item" role="menuitem" data-act="confirm">${icon('shield', 14)} Confirm exception</button>`
          : ''
      }
      ${
        row.truck
          ? `<button type="button" class="menu-item" role="menuitem" data-act="clear">${icon('x', 14)} Clear truck (${escapeHtml(row.truck)})</button>`
          : ''
      }
      ${
        ranked.length > 0
          ? `<div class="menu-sep"></div>
             <div style="padding:4px 10px;font-size:11px;color:var(--text-muted);">Quick replace</div>
             ${ranked
               .map(
                 (item) =>
                   `<button type="button" class="menu-item" role="menuitem" data-replace="${escapeHtml(item.id)}">
                     <span class="mono" style="color:var(--accent);font-weight:600;">${escapeHtml(item.id)}</span>
                     <span style="margin-left:auto;font-size:11px;color:var(--text-muted);">${escapeHtml(item.truck.is_sleeper ? 'Sleeper' : 'Day')}</span>
                   </button>`
               )
               .join('')}`
          : ''
      }
      <div class="menu-sep"></div>
      <button type="button" class="menu-item is-danger" role="menuitem" data-act="delete">${icon('trash', 14)} Delete row</button>
    </div>
  `;

  mountOverlay(html, (root) => {
    root.querySelector('[data-close-menu]')?.addEventListener('click', () => closeOverlay());
    root.querySelector('[data-act="edit"]')?.addEventListener('click', () => {
      closeOverlay();
      openRowComposerModal({ mode: 'edit', rowIndex });
    });
    root.querySelector('[data-act="up"]')?.addEventListener('click', () => {
      closeOverlay();
      void doReorderRow(rowIndex, rowIndex - 1);
    });
    root.querySelector('[data-act="down"]')?.addEventListener('click', () => {
      closeOverlay();
      void doReorderRow(rowIndex, rowIndex + 1);
    });
    root.querySelector('[data-act="lock"]')?.addEventListener('click', () => {
      closeOverlay();
      void doUpdateRow(rowIndex, { locked: !row.locked });
    });
    root.querySelector('[data-act="confirm"]')?.addEventListener('click', () => {
      closeOverlay();
      openConfirmExceptionModal({
        rowIndex,
        message: `Confirm "${issues.map((i) => i.message).join(', ')}" for ${row.name || 'this row'}?`,
        onConfirm: async () => {
          await doUpdateRow(rowIndex, {}, true);
        },
      });
    });
    root.querySelector('[data-act="clear"]')?.addEventListener('click', () => {
      closeOverlay();
      void doSwapOrReplace(rowIndex, { truckId: '' });
    });
    root.querySelector('[data-act="delete"]')?.addEventListener('click', () => {
      closeOverlay();
      void doDeleteRow(rowIndex);
    });
    root.querySelectorAll('[data-replace]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const truckId = (btn as HTMLElement).dataset.replace!;
        closeOverlay();
        void doSwapOrReplace(rowIndex, { truckId });
      });
    });
  });
}

// ── 9. Quick QR Sync Modal ───────────────────────────────────────────────────

export function openQrSyncModal(): void {
  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal" style="max-width:460px;" role="dialog" aria-modal="true" aria-labelledby="qr-modal-title">
        <div class="modal-header">
          <h2 class="modal-title" id="qr-modal-title">Pair phone remote</h2>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" data-close-modal aria-label="Close modal">${icon('x', 16)}</button>
        </div>
        <div class="modal-body" id="qr-modal-body">
          <p class="field-hint" style="margin:0;">Generating pairing code...</p>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-ghost" data-close-modal>Close</button>
          <button type="button" class="btn btn-primary" id="btn-qr-open-full">Open Sync view</button>
        </div>
      </div>
    </div>
  `;

  mountOverlay(html, (root) => {
    root.querySelector('[data-close-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeOverlay();
    });
    root.querySelectorAll('[data-close-modal]').forEach((btn) =>
      btn.addEventListener('click', () => closeOverlay())
    );
    root.querySelector('#btn-qr-open-full')?.addEventListener('click', () => {
      closeOverlay();
      window.dispatchEvent(new CustomEvent('ys:navigate', { detail: 'sync' }));
    });

    const body = root.querySelector('#qr-modal-body') as HTMLElement;
    void (async () => {
      const offer = await doCreatePairingOffer();
      if (!offer) {
        body.innerHTML = `<p class="field-hint" style="margin:0;color:var(--danger);">Could not generate pairing offer.</p>`;
        return;
      }
      const payload = encodeCompactPairingOffer(offer);
      body.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center;">
          <div class="qr-box">${renderQrSvg(payload)}</div>
          <p class="field-hint" style="margin:0;">Scan this QR code from YardShift on your other device.</p>
          <label class="btn btn-sm" style="cursor:pointer;">
            ${icon('upload', 14)} Scan QR image
            <input type="file" accept="image/*" id="qr-modal-file" class="sr-only" />
          </label>
        </div>
      `;
      body.querySelector('#qr-modal-file')?.addEventListener('change', async (e) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (!file) return;
        const decoded = await decodeQrFromImageFile(file);
        if (!decoded) {
          showToast('No QR code found in image', 'danger');
          return;
        }
        const ok = await doPairDevice(decoded);
        if (ok) closeOverlay();
      });
    })();
  });
}

// ── 10. Copy fallback modal (shown when the clipboard write fails) ───────────

export function openCopyFallbackModal(title: string, text: string, reason: string): void {
  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal modal-card" style="max-width:480px;" role="dialog" aria-modal="true" aria-labelledby="copy-fb-title">
        <div class="modal-header">
          <h2 class="modal-title" id="copy-fb-title">${escapeHtml(title)}</h2>
          <button type="button" class="btn btn-ghost btn-icon btn-sm" data-close-modal aria-label="Close modal">${icon('x', 16)}</button>
        </div>
        <div class="modal-body">
          <div style="display:flex;gap:12px;align-items:flex-start;">
            <span style="color:var(--amber-warn);margin-top:2px;">${icon('alert', 18)}</span>
            <p style="margin:0;color:var(--text-secondary);font-size:13px;">Could not copy to the clipboard: ${escapeHtml(reason)}. Select the text below and copy it manually.</p>
          </div>
          <textarea class="input" id="copy-fb-text" readonly rows="8" style="width:100%;height:auto;font-family:var(--font-mono);font-size:12px;padding:10px;resize:vertical;">${escapeHtml(text)}</textarea>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-ghost" data-close-modal>Close</button>
          <button type="button" class="btn btn-primary" id="btn-copy-fb-select">Select all</button>
        </div>
      </div>
    </div>
  `;

  mountOverlay(html, (root) => {
    root.querySelector('[data-close-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeOverlay();
    });
    root.querySelectorAll('[data-close-modal]').forEach((btn) =>
      btn.addEventListener('click', () => closeOverlay())
    );
    const ta = root.querySelector('#copy-fb-text') as HTMLTextAreaElement | null;
    const selectAll = (): void => {
      ta?.focus();
      ta?.select();
    };
    root.querySelector('#btn-copy-fb-select')?.addEventListener('click', selectAll);
    selectAll();
  });
}
