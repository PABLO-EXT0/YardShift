// Modals, popovers, and context menus for YardShift (zero emojis).

import jsQR from 'jsqr';
import qrcode from 'qrcode-generator';
import { encodeCompactPairingOffer, previewImportIssues } from '../api';
import { icon, type IconName } from '../icons';
import {
  changeDate,
  doAddRow,
  doCreatePairingOffer,
  doDeleteRow,
  doImportIssues,
  doLoadSyncStatus,
  doPairDevice,
  doPasteSheet,
  doReorderRow,
  doSetRowsAlertMuted,
  doSwapOrReplace,
  doUnpairDevice,
  doUpdateRow,
  doUpsertTruck,
  escapeHtml,
  formatRelativeTime,
  getCalendarWindow,
  matchesPriorityRegex,
  rankEligibleSpares,
  showToast,
  state,
  stepDate,
} from '../state/store';
import type {
  AssignmentRow,
  PasteMode,
  PendingReactivation,
  PreviewImportIssuesResult,
  Truck,
  TruckStatus,
} from '../types';

let activeCleanup: (() => void) | null = null;
const extraCleanups: Array<() => void> = [];

function registerOverlayCleanup(fn: () => void): void {
  extraCleanups.push(fn);
}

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
  while (extraCleanups.length > 0) {
    const fn = extraCleanups.pop()!;
    try {
      fn();
    } catch {
      // ignore cleanup errors
    }
  }
  if (activeCleanup) {
    const fn = activeCleanup;
    activeCleanup = null;
    fn();
  }
  const root = document.getElementById('overlay-root');
  if (root) root.innerHTML = '';
}

export function mountOverlay(html: string, onMount: (root: HTMLElement) => void): void {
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

type ModalIconTone = 'sky' | 'amber' | 'danger' | 'mint';

export function modalHeaderHtml(opts: {
  id: string;
  title: string;
  subtitle?: string;
  iconName: IconName;
  tone?: ModalIconTone;
}): string {
  const toneClass = opts.tone && opts.tone !== 'sky' ? ` is-${opts.tone}` : '';
  return `
    <div class="modal-header">
      <div class="modal-header-left">
        <span class="modal-header-icon${toneClass}">${icon(opts.iconName, 17)}</span>
        <div style="min-width:0;">
          <h2 class="modal-title" id="${escapeHtml(opts.id)}">${opts.title}</h2>
          ${opts.subtitle ? `<p class="modal-subtitle">${opts.subtitle}</p>` : ''}
        </div>
      </div>
      <button type="button" class="btn btn-ghost btn-icon btn-sm" data-close-modal aria-label="Close modal">${icon('x', 16)}</button>
    </div>`;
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

  // The driver rules and assignment history are workspace-shared. Reuse those
  // names here so everyone gets the same lightweight profile suggestions.
  const knownDrivers = new Map<string, string>();
  const rememberDriver = (name: string): void => {
    const trimmed = name.trim().replace(/\s+/g, ' ');
    if (!trimmed) return;
    const key = trimmed.normalize('NFKC').toLocaleLowerCase();
    if (!knownDrivers.has(key)) knownDrivers.set(key, trimmed);
  };
  for (const rule of snap.data.settings.driver_rules) rememberDriver(rule.driver_name);
  for (const name of snap.data.driver_names ?? []) rememberDriver(name);
  for (const day of Object.values(snap.data.days)) {
    for (const row of day.rows) rememberDriver(row.name);
  }
  for (const row of snap.rows) rememberDriver(row.name);
  for (const carryover of snap.carryover_rows) rememberDriver(carryover.row.name);
  const driverNames = [...knownDrivers.values()].sort((a, b) => a.localeCompare(b));

  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="row-modal-title">
        ${modalHeaderHtml({
          id: 'row-modal-title',
          title: isEdit ? 'Edit assignment row' : 'Add assignment row',
          subtitle: isEdit
            ? escapeHtml(base.name ? `Updating schedule row for ${base.name}.` : 'Update driver, route, or assigned unit.')
            : 'Schedule a driver and pick the best available truck.',
          iconName: isEdit ? 'edit' : 'board',
        })}
        <form id="row-composer-form">
          <div class="modal-body">
            <div class="form-grid">
              <label class="field ys-driver-autocomplete">
                <span class="field-label">Driver name</span>
                <input class="input" name="name" type="text" placeholder="e.g. Jordan Rivera" value="${escapeHtml(base.name ?? '')}" autocomplete="off" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="driver-name-options" required />
                <ul class="ys-driver-options" id="driver-name-options" role="listbox" aria-label="Matching drivers" hidden></ul>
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
    const nameOptions = form.querySelector<HTMLUListElement>('#driver-name-options')!;
    const routeInput = form.querySelector('input[name="route"]') as HTMLInputElement;
    const priorityCheckbox = form.querySelector('input[name="priority_tour"]') as HTMLInputElement;
    const truckSelect = form.querySelector('#row-truck-select') as HTMLSelectElement;
    const priorityHint = form.querySelector('#route-priority-hint') as HTMLElement;

    let activeDriverOption = -1;
    const closeDriverOptions = (): void => {
      nameOptions.hidden = true;
      nameOptions.replaceChildren();
      nameInput.setAttribute('aria-expanded', 'false');
      nameInput.removeAttribute('aria-activedescendant');
      activeDriverOption = -1;
    };
    const chooseDriver = (name: string): void => {
      nameInput.value = name;
      closeDriverOptions();
      refreshTruckChoices();
    };
    const renderDriverOptions = (): void => {
      const query = nameInput.value.trim().replace(/\s+/g, ' ').normalize('NFKC').toLocaleLowerCase();
      activeDriverOption = -1;
      if (!query) {
        closeDriverOptions();
        return;
      }
      const matches = driverNames
        .filter((name) => name.normalize('NFKC').toLocaleLowerCase().includes(query))
        .slice(0, 8);
      if (!matches.length) {
        closeDriverOptions();
        return;
      }
      nameOptions.innerHTML = matches.map((name, index) =>
        `<li class="ys-driver-option" id="driver-name-option-${index}" role="option" aria-selected="false" data-driver-name="${escapeHtml(name)}">${escapeHtml(name)}</li>`
      ).join('');
      nameOptions.hidden = false;
      nameInput.setAttribute('aria-expanded', 'true');
      nameInput.removeAttribute('aria-activedescendant');
    };
    const setActiveDriverOption = (index: number): void => {
      const options = [...nameOptions.querySelectorAll<HTMLElement>('[role="option"]')];
      if (!options.length) return;
      activeDriverOption = (index + options.length) % options.length;
      options.forEach((option, i) => {
        const active = i === activeDriverOption;
        option.setAttribute('aria-selected', String(active));
        option.classList.toggle('is-active', active);
      });
      nameInput.setAttribute('aria-activedescendant', options[activeDriverOption].id);
      options[activeDriverOption].scrollIntoView({ block: 'nearest' });
    };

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

    nameInput.addEventListener('input', () => {
      renderDriverOptions();
      refreshTruckChoices();
    });
    nameInput.addEventListener('change', refreshTruckChoices);
    nameInput.addEventListener('keydown', (event) => {
      if (nameOptions.hidden) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveDriverOption(activeDriverOption + 1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveDriverOption(activeDriverOption < 0 ? 0 : activeDriverOption - 1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        const active = nameOptions.querySelector<HTMLElement>(`#driver-name-option-${Math.max(activeDriverOption, 0)}`);
        if (active?.dataset.driverName) chooseDriver(active.dataset.driverName);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeDriverOptions();
      }
    });
    nameOptions.addEventListener('pointerdown', (event) => {
      const option = (event.target as HTMLElement).closest<HTMLElement>('[data-driver-name]');
      if (!option?.dataset.driverName) return;
      event.preventDefault();
      chooseDriver(option.dataset.driverName);
    });
    nameInput.addEventListener('blur', () => window.setTimeout(closeDriverOptions, 120));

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
        ${modalHeaderHtml({
          id: 'paste-modal-title',
          title: 'Paste schedule sheet',
          subtitle: 'Copy rows directly from Excel, Google Sheets, or LibreOffice Calc.',
          iconName: 'paste',
        })}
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

type ReactivationChoice = 'active' | 'keep' | 'pin';

function detectIssueSections(text: string): {
  outOfAssignment: boolean;
  geotab: boolean;
  downTrucks: boolean;
} {
  const lower = text.toLowerCase();
  return {
    outOfAssignment: /out\s+of\s+assignment/.test(lower),
    geotab: /geotab/.test(lower),
    downTrucks: /down\s+trucks/.test(lower),
  };
}

function showReactivationStep(
  root: HTMLElement,
  text: string,
  preview: PreviewImportIssuesResult
): void {
  const modal = root.querySelector('.modal') as HTMLElement;
  modal.classList.add('modal-wide');
  const items: PendingReactivation[] = preview.reactivations;
  const choices = new Map<string, ReactivationChoice>(items.map((r) => [r.id, 'active']));

  const onHoldCount = preview.on_hold_count ?? 0;
  const downCount = preview.down_count ?? 0;
  const flaggedCount = preview.flagged_count ?? 0;
  const unknownCount = preview.unknown_count ?? 0;
  const pinnedKeptCount = preview.pinned_kept_count ?? 0;

  const summaryPills = [
    `<span class="badge badge-amber">${onHoldCount} On hold</span>`,
    `<span class="badge badge-danger">${downCount} Down</span>`,
    `<span class="badge badge-neutral">${flaggedCount} Geotab</span>`,
    `<span class="badge badge-mint" data-sum-returning>${items.length} returning to Active</span>`,
    ...(pinnedKeptCount > 0
      ? [`<span class="badge badge-locked">${icon('lock', 10)} ${pinnedKeptCount} locked kept</span>`]
      : []),
    ...(unknownCount > 0
      ? [`<span class="badge badge-neutral">${unknownCount} unknown skipped</span>`]
      : []),
  ].join('');

  const cardsHtml = items
    .map((r) => {
      const statusBadge =
        r.previous_status === 'Down'
          ? '<span class="badge badge-danger badge-xs">Down</span>'
          : '<span class="badge badge-amber badge-xs">On hold</span>';
      const cab = r.is_sleeper ? 'Sleeper' : 'Day cab';
      const note = r.previous_note ? escapeHtml(r.previous_note) : 'No previous note';
      return `
        <div class="reactivation-card" data-unit-card="${escapeHtml(r.id)}">
          <div class="reactivation-info">
            <div class="reactivation-top">
              <span class="mono reactivation-unit">${escapeHtml(r.id)}</span>
              <span class="reactivation-meta">${escapeHtml(r.make || 'Unit')} · ${cab}</span>
              ${statusBadge}
            </div>
            <div class="reactivation-note">${note}</div>
          </div>
          <div class="seg-group" role="radiogroup" aria-label="Action for ${escapeHtml(r.id)}">
            <button type="button" class="seg-btn is-active-mint" data-choice="active" data-unit="${escapeHtml(r.id)}" aria-checked="true" role="radio">
              Mark Active
            </button>
            <button type="button" class="seg-btn" data-choice="keep" data-unit="${escapeHtml(r.id)}" aria-checked="false" role="radio">
              Keep today
            </button>
            <button type="button" class="seg-btn" data-choice="pin" data-unit="${escapeHtml(r.id)}" aria-checked="false" role="radio">
              ${icon('lock', 11)}
              <span>Lock blocked</span>
            </button>
          </div>
        </div>`;
    })
    .join('');

  modal.innerHTML = `
    ${modalHeaderHtml({
      id: 'issues-modal-title',
      title: 'Review &amp; confirm reactivations',
      subtitle: 'These units were previously blocked and do not appear in today&#39;s report.',
      iconName: 'shield',
      tone: 'mint',
    })}
    <div class="modal-body" style="gap:14px;">
      <div class="issues-summary-strip">${summaryPills}</div>
      <div class="reactivation-bulk-bar">
        <span class="reactivation-bulk-summary tabular" data-bulk-summary></span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm" data-bulk-all="active">Mark all Active</button>
          <button type="button" class="btn btn-sm" data-bulk-all="keep">Keep all today</button>
        </div>
      </div>
      <div class="reactivation-list" role="list">
        ${cardsHtml}
      </div>
    </div>
    <div class="modal-footer">
      <button type="button" class="btn btn-ghost" data-back>Back</button>
      <button type="button" class="btn btn-primary" data-apply>Apply</button>
    </div>`;

  const applyBtn = modal.querySelector('[data-apply]') as HTMLButtonElement;
  const returningPill = modal.querySelector('[data-sum-returning]') as HTMLElement | null;
  const bulkSummary = modal.querySelector('[data-bulk-summary]') as HTMLElement | null;

  const syncUi = (): void => {
    let activeCount = 0;
    let keepCount = 0;
    let pinCount = 0;

    for (const r of items) {
      const choice = choices.get(r.id) ?? 'active';
      if (choice === 'active') activeCount += 1;
      else if (choice === 'keep') keepCount += 1;
      else pinCount += 1;

      const card = modal.querySelector(`[data-unit-card="${CSS.escape(r.id)}"]`);
      if (!card) continue;
      card.querySelectorAll<HTMLButtonElement>('.seg-btn').forEach((btn) => {
        const btnChoice = btn.dataset.choice as ReactivationChoice;
        const selected = btnChoice === choice;
        btn.setAttribute('aria-checked', selected ? 'true' : 'false');
        btn.classList.toggle('is-active-mint', selected && btnChoice === 'active');
        btn.classList.toggle('is-active-amber', selected && btnChoice === 'keep');
        btn.classList.toggle('is-active-danger', selected && btnChoice === 'pin');
      });
    }

    if (returningPill) {
      returningPill.textContent = `${activeCount} returning to Active`;
    }
    const parts: string[] = [];
    if (activeCount > 0) parts.push(`${activeCount} Active`);
    if (keepCount > 0) parts.push(`${keepCount} kept`);
    if (pinCount > 0) parts.push(`${pinCount} locked`);
    const summaryText = parts.length > 0 ? parts.join(' · ') : '0 changes';
    if (bulkSummary) {
      bulkSummary.textContent = `${items.length} unit${items.length === 1 ? '' : 's'} to review · ${summaryText}`;
    }
    applyBtn.textContent = `Apply (${summaryText})`;
  };

  modal.querySelectorAll<HTMLButtonElement>('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const unit = btn.dataset.unit;
      const choice = btn.dataset.choice as ReactivationChoice;
      if (!unit) return;
      choices.set(unit, choice);
      syncUi();
    });
  });

  modal.querySelectorAll<HTMLButtonElement>('[data-bulk-all]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.bulkAll as ReactivationChoice;
      for (const r of items) choices.set(r.id, next);
      syncUi();
    });
  });

  modal.querySelector('[data-close-modal]')?.addEventListener('click', () => closeOverlay());
  modal.querySelector('[data-back]')?.addEventListener('click', () => {
    closeOverlay();
    openImportIssuesModal(text);
  });
  applyBtn.addEventListener('click', async () => {
    const keepIds: string[] = [];
    const pinIds: string[] = [];
    for (const r of items) {
      const choice = choices.get(r.id) ?? 'active';
      if (choice === 'keep') keepIds.push(r.id);
      else if (choice === 'pin') pinIds.push(r.id);
    }
    const res = await doImportIssues(text, keepIds, pinIds);
    if (res) closeOverlay();
  });

  syncUi();
}

export function openImportIssuesModal(initialText = ''): void {
  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="issues-modal-title">
        ${modalHeaderHtml({
          id: 'issues-modal-title',
          title: 'Import issue report',
          subtitle: 'Supports <strong>Out of assignment</strong>, <strong>Geotab issues</strong>, and <strong>Down Trucks</strong>.',
          iconName: 'upload',
          tone: 'amber',
        })}
        <form id="import-issues-form">
          <div class="modal-body" style="gap:12px;">
            <div class="issues-paste-bar">
              <span class="field-label">Report text</span>
              <button type="button" class="btn btn-sm" id="btn-paste-issues-clipboard">
                ${icon('paste', 14)}
                <span>Paste from clipboard</span>
              </button>
            </div>
            <textarea
              class="textarea issues-textarea"
              name="text"
              rows="9"
              placeholder="Out of assignment&#10;TRK-106 Scheduled tire swap&#10;&#10;Geotab issues&#10;TRK-103 ELD sensor check needed&#10;&#10;Down Trucks&#10;TRK-107 Coolant fault"
            >${escapeHtml(initialText)}</textarea>
            <div class="issues-detect-strip" aria-live="polite">
              <span class="detect-pill" data-detect="outOfAssignment">
                ${icon('check', 11)}
                <span>Out of assignment</span>
              </span>
              <span class="detect-pill" data-detect="geotab">
                ${icon('check', 11)}
                <span>Geotab issues</span>
              </span>
              <span class="detect-pill" data-detect="downTrucks">
                ${icon('check', 11)}
                <span>Down Trucks</span>
              </span>
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
            <button type="submit" class="btn btn-primary">${icon('upload', 14)} Review &amp; import</button>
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

    const updateDetection = (): void => {
      const found = detectIssueSections(textarea.value);
      root.querySelector('[data-detect="outOfAssignment"]')?.classList.toggle('is-detected', found.outOfAssignment);
      root.querySelector('[data-detect="geotab"]')?.classList.toggle('is-detected', found.geotab);
      root.querySelector('[data-detect="downTrucks"]')?.classList.toggle('is-detected', found.downTrucks);
    };

    textarea.addEventListener('input', updateDetection);
    updateDetection();

    root.querySelector('#btn-paste-issues-clipboard')?.addEventListener('click', async () => {
      try {
        const clip = await navigator.clipboard.readText();
        textarea.value = clip;
        updateDetection();
        textarea.focus();
      } catch {
        showToast('Clipboard access blocked — paste with Ctrl+V', 'danger');
      }
    });

    root.querySelector('#import-issues-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!textarea.value.trim()) {
        textarea.focus();
        return;
      }
      const text = textarea.value;
      let preview: PreviewImportIssuesResult;
      try {
        preview = await previewImportIssues(text);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'danger', { durationMs: 4500 });
        return;
      }
      if (preview.reactivations.length === 0) {
        const res = await doImportIssues(text, [], []);
        if (res) closeOverlay();
        return;
      }
      showReactivationStep(root, text, preview);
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
        ${modalHeaderHtml({
          id: 'truck-modal-title',
          title: isEdit ? `Edit <span class="mono">${escapeHtml(t.id)}</span>` : 'Add truck',
          subtitle: isEdit
            ? escapeHtml(`${t.make || 'Unit'} · ${t.is_sleeper ? 'Sleeper cab' : 'Day cab'}`)
            : 'Add a new tractor to your fleet roster.',
          iconName: 'truck',
          tone: isEdit && t.status === 'Down' ? 'danger' : isEdit && t.status === 'OnHold' ? 'amber' : 'sky',
        })}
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
            <label class="field" style="gap:4px;">
              <span style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
                <input type="checkbox" name="pinned_status" ${t.pinned_status ? 'checked' : ''} />
                <span>Keep status locked during issue imports</span>
              </span>
              <span class="field-hint">Stays On hold / Down across daily issue imports until you change it here.</span>
            </label>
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
        pinned_status: (form.querySelector('input[name="pinned_status"]') as HTMLInputElement).checked,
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
        ${modalHeaderHtml({
          id: 'bulk-trucks-title',
          title: 'Paste fleet trucks',
          subtitle: 'Add or update multiple fleet units in one step.',
          iconName: 'paste',
        })}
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
        ${modalHeaderHtml({
          id: 'exc-modal-title',
          title: escapeHtml(options.title ?? 'Confirm dispatch exception'),
          subtitle: 'Records an exception stamp on this row until it changes.',
          iconName: 'alert',
          tone: 'amber',
        })}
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
  const multiSelected =
    state.selectedRowIndices.size > 1 && state.selectedRowIndices.has(rowIndex);
  const selectedCount = state.selectedRowIndices.size;

  const menuW = 248;
  const estH = 310 + ranked.length * 34 + (multiSelected ? 68 : 0);
  const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, x));
  const top = Math.max(8, Math.min(window.innerHeight - estH - 8, y));

  const html = `
    <div style="position:fixed;inset:0;z-index:390;" data-close-menu></div>
    <div class="menu-popover" style="top:${top}px;left:${left}px;width:${menuW}px;" role="menu">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px 6px;border-bottom:1px solid rgba(125,211,252,0.1);margin-bottom:4px;">
        <span style="font-size:11.5px;font-weight:700;color:var(--text-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(row.name || `Row ${rowIndex + 1}`)}</span>
        ${row.truck ? `<span class="mono" style="font-size:10.5px;font-weight:600;color:var(--accent);flex-shrink:0;">${escapeHtml(row.truck)}</span>` : `<span style="font-size:10.5px;color:var(--text-muted);flex-shrink:0;">Unassigned</span>`}
      </div>
      <button type="button" class="menu-item" role="menuitem" data-act="edit">${icon('edit', 14)} Edit row</button>
      <button type="button" class="menu-item" role="menuitem" data-act="force-assign">${icon('truck', 14)} Pick / force-assign truck</button>
      <button type="button" class="menu-item" role="menuitem" data-act="up"${rowIndex <= 0 ? ' disabled' : ''}>${icon('arrowUp', 14)} Move up <span style="margin-left:auto;color:var(--text-muted);">&uarr;</span></button>
      <button type="button" class="menu-item" role="menuitem" data-act="down"${rowIndex >= (snap?.rows.length ?? 0) - 1 ? ' disabled' : ''}>${icon('arrowDown', 14)} Move down <span style="margin-left:auto;color:var(--text-muted);">&darr;</span></button>
      <button type="button" class="menu-item" role="menuitem" data-act="lock">${icon(row.locked ? 'unlock' : 'lock', 14)} ${row.locked ? 'Unlock row' : 'Lock row'}</button>
      <button type="button" class="menu-item" role="menuitem" data-act="toggle-alert">${icon(row.alert_muted ? 'bell' : 'bellOff', 14)} ${row.alert_muted ? 'Restore arrival alert' : 'Mute arrival alert (arrived)'}</button>
      ${
        multiSelected
          ? `<button type="button" class="menu-item" role="menuitem" data-act="mute-selected">${icon('bellOff', 14)} Mute ${selectedCount} selected arrival alerts</button>
             <button type="button" class="menu-item" role="menuitem" data-act="restore-selected">${icon('bell', 14)} Restore ${selectedCount} selected alerts</button>`
          : ''
      }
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
    root.querySelector('[data-act="force-assign"]')?.addEventListener('click', () => {
      closeOverlay();
      openForceAssignAssetModal(rowIndex);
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
    root.querySelector('[data-act="toggle-alert"]')?.addEventListener('click', () => {
      closeOverlay();
      void doSetRowsAlertMuted([rowIndex], !row.alert_muted);
    });
    root.querySelector('[data-act="mute-selected"]')?.addEventListener('click', () => {
      const indices = Array.from(state.selectedRowIndices);
      closeOverlay();
      void doSetRowsAlertMuted(indices, true);
    });
    root.querySelector('[data-act="restore-selected"]')?.addEventListener('click', () => {
      const indices = Array.from(state.selectedRowIndices);
      closeOverlay();
      void doSetRowsAlertMuted(indices, false);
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

// ── 9. Paired Devices & Auto-Sync Modal ──────────────────────────────────────

export function openQrSyncModal(): void {
  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal" style="max-width:480px;" role="dialog" aria-modal="true" aria-labelledby="qr-modal-title">
        ${modalHeaderHtml({
          id: 'qr-modal-title',
          title: 'Paired devices &amp; auto-sync',
          subtitle: 'Automatic sync active — edits sync automatically between paired devices.',
          iconName: 'wifi',
          tone: 'mint',
        })}
        <div class="modal-body" id="qr-modal-body" style="gap:14px;">
          <div class="sync-status-summary" style="display:flex;align-items:center;gap:8px;padding:10px 12px;border-radius:var(--r-control);background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.22);font-size:12.5px;color:var(--text-primary);">
            <span class="dot" style="background:var(--mint);width:8px;height:8px;border-radius:999px;flex-shrink:0;"></span>
            <span>Automatic sync active — edits sync automatically between paired devices</span>
          </div>

          <div>
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
              <span class="field-label" style="margin:0;">Paired devices</span>
              <span class="badge badge-neutral badge-xs tabular" id="qr-peer-count">0</span>
            </div>
            <div id="qr-peers-list" style="display:flex;flex-direction:column;gap:8px;"></div>
          </div>

          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-primary btn-sm" id="btn-qr-show-code">
              ${icon('wifi', 14)} Show QR code
            </button>
            <button type="button" class="btn btn-sm" id="btn-qr-scan-camera">
              ${icon('search', 14)} Scan QR camera
            </button>
            <label class="btn btn-sm" style="cursor:pointer;">
              ${icon('upload', 14)} Choose QR image
              <input type="file" accept="image/*" id="qr-modal-file" class="sr-only" />
            </label>
          </div>

          <div id="qr-action-panel" hidden></div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-sm" id="btn-open-team-sync">Team Sync</button>
          <button type="button" class="btn btn-ghost" data-close-modal>Close</button>
        </div>
      </div>
    </div>
  `;

  mountOverlay(html, (root) => {
    root.querySelector('#btn-open-team-sync')?.addEventListener('click', () =>
      window.dispatchEvent(new Event('yardshift:open-team')),
    );
    let mediaStream: MediaStream | null = null;
    let scanRaf: number | null = null;
    let pollTimer: number | null = null;
    let scanning = false;

    const stopCamera = (): void => {
      scanning = false;
      if (scanRaf !== null) {
        cancelAnimationFrame(scanRaf);
        scanRaf = null;
      }
      if (mediaStream) {
        mediaStream.getTracks().forEach((t) => t.stop());
        mediaStream = null;
      }
    };

    const stopPolling = (): void => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const onPeerPaired = (): void => {
      void doLoadSyncStatus().then(() => {
        renderPeersList();
        const panel = root.querySelector('#qr-action-panel') as HTMLElement | null;
        if (panel && !panel.hidden) {
          panel.innerHTML = `<p class="field-hint" style="margin:0;color:var(--mint);text-align:center;">Device paired! Automatic sync is now active.</p>`;
        }
        stopPolling();
        stopCamera();
      });
    };

    window.addEventListener('ys:peer-paired', onPeerPaired);

    registerOverlayCleanup(() => {
      stopCamera();
      stopPolling();
      window.removeEventListener('ys:peer-paired', onPeerPaired);
    });

    root.querySelector('[data-close-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeOverlay();
    });
    root.querySelectorAll('[data-close-modal]').forEach((btn) =>
      btn.addEventListener('click', () => closeOverlay())
    );

    const peersListEl = root.querySelector('#qr-peers-list') as HTMLElement;
    const peerCountEl = root.querySelector('#qr-peer-count') as HTMLElement;
    const actionPanel = root.querySelector('#qr-action-panel') as HTMLElement;

    const renderPeersList = (): void => {
      const peers = state.syncStatus?.peers ?? [];
      peerCountEl.textContent = String(peers.length);
      if (peers.length === 0) {
        peersListEl.innerHTML = `<p class="field-hint" style="margin:0;padding:12px;text-align:center;border-radius:var(--r-control);border:1px dashed rgba(148,163,184,0.2);">No paired devices yet. Show a QR code or scan another device to pair.</p>`;
        return;
      }
      peersListEl.innerHTML = peers
        .map(
          (peer) => `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:var(--r-control);background:rgba(10,16,25,0.58);border:1px solid rgba(125,211,252,0.12);">
          <div style="min-width:0;">
            <div style="font-size:13px;font-weight:600;color:var(--text-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(peer.name || peer.device_id)}</div>
            <div style="font-size:11.5px;color:var(--text-muted);margin-top:2px;">Last synced ${escapeHtml(formatRelativeTime(peer.last_synced_at))}</div>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" data-unpair-peer="${escapeHtml(peer.device_id)}">Remove</button>
        </div>`
        )
        .join('');
    };

    peersListEl.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest('[data-unpair-peer]') as HTMLElement | null;
      if (!btn) return;
      const id = btn.dataset.unpairPeer!;
      await doUnpairDevice(id);
      renderPeersList();
    });

    root.querySelector('#btn-qr-show-code')?.addEventListener('click', async () => {
      stopCamera();
      stopPolling();
      actionPanel.hidden = false;
      actionPanel.innerHTML = `<p class="field-hint" style="margin:0;text-align:center;">Generating pairing code...</p>`;
      const offer = await doCreatePairingOffer();
      if (!offer) {
        actionPanel.innerHTML = `<p class="field-hint" style="margin:0;color:var(--danger);text-align:center;">Could not generate pairing offer.</p>`;
        return;
      }
      const payload = encodeCompactPairingOffer(offer);
      actionPanel.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center;padding:8px 0;">
          <div class="qr-box">${renderQrSvg(payload)}</div>
          <p class="field-hint" style="margin:0;">Scan this QR code from YardShift on your other device.</p>
          <p class="field-hint mono" style="margin:0;font-size:11px;">Confirm code: <strong>${escapeHtml(offer.confirm_code_6digit)}</strong></p>
        </div>
      `;
      const prevCount = state.syncStatus?.peers.length ?? 0;
      pollTimer = window.setInterval(async () => {
        await doLoadSyncStatus();
        renderPeersList();
        if ((state.syncStatus?.peers.length ?? 0) > prevCount) {
          stopPolling();
        }
      }, 2500);
    });

    root.querySelector('#btn-qr-scan-camera')?.addEventListener('click', async () => {
      stopCamera();
      stopPolling();
      actionPanel.hidden = false;
      if (!navigator.mediaDevices?.getUserMedia) {
        actionPanel.innerHTML = `<p class="field-hint" style="margin:0;color:var(--danger);text-align:center;">Camera access is unavailable on this device. Use "Choose QR image" instead.</p>`;
        return;
      }
      actionPanel.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;gap:8px;">
          <video id="qr-camera-video" autoplay playsinline muted style="width:100%;max-height:240px;border-radius:10px;background:#000;object-fit:cover;"></video>
          <p class="field-hint" style="margin:0;">Point camera at the QR code on the other device.</p>
        </div>
      `;
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
        });
        const video = actionPanel.querySelector('#qr-camera-video') as HTMLVideoElement | null;
        if (!video) {
          stopCamera();
          return;
        }
        video.srcObject = mediaStream;
        await video.play();
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        scanning = true;

        const tick = (): void => {
          if (!scanning || !video || !ctx) return;
          if (video.readyState === video.HAVE_ENOUGH_DATA && video.videoWidth > 0) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const decoded = jsQR(imgData.data, imgData.width, imgData.height, {
              inversionAttempts: 'attemptBoth',
            });
            if (decoded?.data) {
              stopCamera();
              void (async () => {
                const ok = await doPairDevice(decoded.data);
                if (ok) {
                  await doLoadSyncStatus();
                  renderPeersList();
                  actionPanel.innerHTML = `<p class="field-hint" style="margin:0;color:var(--mint);text-align:center;">Device paired! Automatic sync is now active.</p>`;
                } else {
                  actionPanel.innerHTML = `<p class="field-hint" style="margin:0;color:var(--danger);text-align:center;">Pairing failed. Try scanning again.</p>`;
                }
              })();
              return;
            }
          }
          scanRaf = requestAnimationFrame(tick);
        };
        scanRaf = requestAnimationFrame(tick);
      } catch (err) {
        stopCamera();
        const msg = err instanceof Error ? err.message : 'Camera permission denied';
        actionPanel.innerHTML = `<p class="field-hint" style="margin:0;color:var(--danger);text-align:center;">${escapeHtml(msg)}</p>`;
      }
    });

    root.querySelector('#qr-modal-file')?.addEventListener('change', async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      const decoded = await decodeQrFromImageFile(file);
      if (!decoded) {
        showToast('No QR code found in image', 'danger');
        return;
      }
      const ok = await doPairDevice(decoded);
      if (ok) {
        await doLoadSyncStatus();
        renderPeersList();
        actionPanel.hidden = false;
        actionPanel.innerHTML = `<p class="field-hint" style="margin:0;color:var(--mint);text-align:center;">Device paired! Automatic sync is now active.</p>`;
      }
    });

    // Initial render + refresh peer list
    renderPeersList();
    void doLoadSyncStatus().then(() => renderPeersList());
  });
}

// ── 10. Copy fallback modal (shown when the clipboard write fails) ───────────

export function openCopyFallbackModal(title: string, text: string, reason: string): void {
  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal modal-card" style="max-width:480px;" role="dialog" aria-modal="true" aria-labelledby="copy-fb-title">
        ${modalHeaderHtml({
          id: 'copy-fb-title',
          title: escapeHtml(title),
          subtitle: 'Clipboard write blocked — copy manually below.',
          iconName: 'copy',
          tone: 'amber',
        })}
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

// ── 11. Searchable Asset Picker & Force-Assign Modal ─────────────────────────

export function openForceAssignAssetModal(rowIndex: number): void {
  const snap = state.snapshot;
  const row = snap?.rows[rowIndex];
  if (!snap || !row) return;

  const currentTruck = row.truck.trim().toUpperCase();
  const fleet = snap.data.fleet;
  const settings = snap.data.settings;
  const needsSleeper = Boolean(row.priority_tour && settings.priority_requires_sleeper);

  // Build map of assigned unit -> array of { driver, rowIndex }
  const assignedMap = new Map<string, Array<{ name: string; index: number }>>();
  snap.rows.forEach((r, idx) => {
    const id = r.truck.trim().toUpperCase();
    if (!id) return;
    const list = assignedMap.get(id) ?? [];
    list.push({ name: r.name || `Row ${idx + 1}`, index: idx });
    assignedMap.set(id, list);
  });

  const allTrucks = Object.values(fleet).sort((a, b) => a.id.localeCompare(b.id));

  const renderAssetCard = (
    truck: Truck,
    section: 'spare' | 'assigned' | 'unavailable',
    assignedTo: Array<{ name: string; index: number }>
  ): string => {
    const isCurrent = truck.id.toUpperCase() === currentTruck;
    const isDayCabOnPriority = needsSleeper && !truck.is_sleeper;
    const requiresForce = section !== 'spare' || isDayCabOnPriority;
    const cabLabel = truck.is_sleeper ? 'Sleeper' : 'Day cab';
    const statusLabel =
      truck.status === 'OnHold' ? 'On hold' : truck.status === 'Down' ? 'Down' : 'Active';
    const statusBadge =
      truck.status === 'Down'
        ? '<span class="badge badge-danger badge-xs">Down</span>'
        : truck.status === 'OnHold'
          ? '<span class="badge badge-amber badge-xs">On hold</span>'
          : truck.flagged
            ? '<span class="badge badge-amber badge-xs">Flagged</span>'
            : '';

    const subParts: string[] = [truck.make || 'Unit', cabLabel];
    if (section === 'assigned' && assignedTo.length > 0) {
      const others = assignedTo.filter((a) => a.index !== rowIndex);
      if (others.length > 0) {
        subParts.push(`Assigned to ${others.map((a) => `${a.name} (#${a.index + 1})`).join(', ')}`);
      } else if (isCurrent) {
        subParts.push('Currently on this row');
      }
    }
    if (isDayCabOnPriority) {
      subParts.push('Day cab on priority tour');
    }

    const btnLabel = isCurrent
      ? 'Current'
      : requiresForce
        ? 'Force assign'
        : 'Assign';

    return `
      <div
        class="asset-picker-item${section === 'unavailable' ? ' is-unavailable' : ''}${section === 'assigned' ? ' is-assigned' : ''}${isCurrent ? ' is-current' : ''}"
        data-asset-card="${escapeHtml(truck.id)}"
        data-asset-force="${requiresForce ? '1' : '0'}"
        role="button"
        tabindex="0"
      >
        <div class="asset-picker-main">
          <div class="asset-picker-top">
            <span class="mono asset-picker-id">${escapeHtml(truck.id)}</span>
            ${statusBadge}
            ${isDayCabOnPriority ? '<span class="badge badge-violet badge-xs">Exception</span>' : ''}
            ${isCurrent ? '<span class="badge badge-mint badge-xs">Current</span>' : ''}
          </div>
          <div class="asset-picker-meta">${escapeHtml(subParts.join(' · '))}</div>
          ${
            truck.note
              ? `<div class="asset-picker-note">${escapeHtml(truck.note)}</div>`
              : ''
          }
          <span class="sr-only">${escapeHtml(statusLabel)}</span>
        </div>
        <button
          type="button"
          class="btn btn-sm${requiresForce && !isCurrent ? ' btn-force-assign' : isCurrent ? ' btn-ghost' : ' btn-primary'}"
          data-pick-asset="${escapeHtml(truck.id)}"
          data-pick-force="${requiresForce ? '1' : '0'}"
          ${isCurrent ? 'disabled' : ''}
        >${btnLabel}</button>
      </div>`;
  };

  const buildSectionsHtml = (query: string): string => {
    const q = query.trim().toLowerCase();
    const matches = (t: Truck, assignedTo: Array<{ name: string; index: number }>): boolean => {
      if (!q) return true;
      const statusText = t.status === 'OnHold' ? 'on hold' : t.status.toLowerCase();
      const cabText = t.is_sleeper ? 'sleeper' : 'day cab';
      const drivers = assignedTo.map((a) => a.name).join(' ');
      const hay = `${t.id} ${t.make} ${cabText} ${statusText} ${t.note} ${t.tags.join(' ')} ${drivers}`.toLowerCase();
      return hay.includes(q);
    };

    const spares: Truck[] = [];
    const assigned: Array<{ truck: Truck; assignedTo: Array<{ name: string; index: number }> }> = [];
    const unavailable: Array<{ truck: Truck; assignedTo: Array<{ name: string; index: number }> }> = [];

    for (const truck of allTrucks) {
      const assignedTo = assignedMap.get(truck.id.toUpperCase()) ?? [];
      if (!matches(truck, assignedTo)) continue;
      if (truck.status !== 'Active') {
        unavailable.push({ truck, assignedTo });
      } else if (assignedTo.length > 0) {
        assigned.push({ truck, assignedTo });
      } else {
        spares.push(truck);
      }
    }

    if (spares.length === 0 && assigned.length === 0 && unavailable.length === 0) {
      return `<div class="empty-state" style="padding:28px 16px;"><p class="empty-desc">No fleet assets match "${escapeHtml(query)}".</p></div>`;
    }

    const parts: string[] = [];
    if (spares.length > 0) {
      parts.push(`
        <section class="asset-section">
          <div class="asset-section-head">
            <span>Available spares</span>
            <span class="badge badge-mint badge-xs tabular">${spares.length}</span>
          </div>
          <div class="asset-section-list">
            ${spares.map((t) => renderAssetCard(t, 'spare', [])).join('')}
          </div>
        </section>`);
    }
    if (assigned.length > 0) {
      parts.push(`
        <section class="asset-section">
          <div class="asset-section-head">
            <span>Assigned today</span>
            <span class="badge badge-amber badge-xs tabular">${assigned.length}</span>
          </div>
          <div class="asset-section-list">
            ${assigned.map(({ truck, assignedTo }) => renderAssetCard(truck, 'assigned', assignedTo)).join('')}
          </div>
        </section>`);
    }
    if (unavailable.length > 0) {
      parts.push(`
        <section class="asset-section">
          <div class="asset-section-head">
            <span>Unavailable (On hold / Down)</span>
            <span class="badge badge-danger badge-xs tabular">${unavailable.length}</span>
          </div>
          <div class="asset-section-list">
            ${unavailable.map(({ truck, assignedTo }) => renderAssetCard(truck, 'unavailable', assignedTo)).join('')}
          </div>
        </section>`);
    }
    return parts.join('');
  };

  const modalTitleDriver = row.name || `Row ${rowIndex + 1}`;
  const priorityLabel = settings.priority_tour_label || 'Priority tour';

  const contextMeta = [
    row.time || 'No time',
    row.route || 'No route',
    row.priority_tour ? priorityLabel : settings.primary_tour_label || 'Standard',
  ].join(' · ');

  const html = `
    <div class="modal-backdrop" data-close-backdrop>
      <div class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="force-assign-title">
        ${modalHeaderHtml({
          id: 'force-assign-title',
          title: `Assign truck — ${escapeHtml(modalTitleDriver)}`,
          subtitle: `${escapeHtml(contextMeta)}${currentTruck ? ` · Current: <span class="mono" style="color:var(--accent);">${escapeHtml(currentTruck)}</span>` : ' · Unassigned'}`,
          iconName: 'truck',
        })}
        <div class="modal-body" id="force-assign-body" style="gap:12px;"></div>
        <div class="modal-footer" id="force-assign-footer" style="justify-content:space-between;flex-wrap:wrap;gap:8px;"></div>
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

    const modalEl = root.querySelector('.modal') as HTMLElement;
    const headerIconEl = root.querySelector('.modal-header-icon') as HTMLElement | null;
    const bodyEl = root.querySelector('#force-assign-body') as HTMLElement;
    const footerEl = root.querySelector('#force-assign-footer') as HTMLElement;

    const setHeaderTone = (tone: ModalIconTone): void => {
      if (!headerIconEl) return;
      headerIconEl.classList.remove('is-amber', 'is-danger', 'is-mint');
      if (tone !== 'sky') headerIconEl.classList.add(`is-${tone}`);
    };

    let currentQuery = '';

    const assignUnit = async (truckId: string, force: boolean): Promise<boolean> => {
      const res = await doSwapOrReplace(rowIndex, { truckId, force });
      if (res) {
        closeOverlay();
        return true;
      }
      return false;
    };

    const getForceMeta = (truck: Truck): {
      reasonTitle: string;
      reasonDetail: string;
      statusBadgeHtml: string;
      pillClass: string;
      noteText: string;
      assignedText: string;
    } => {
      const assignedTo = assignedMap.get(truck.id.toUpperCase()) ?? [];
      const others = assignedTo.filter((a) => a.index !== rowIndex);
      const isDayCabOnPriority = needsSleeper && !truck.is_sleeper;
      const cabLabel = truck.is_sleeper ? 'Sleeper' : 'Day cab';
      const unitDesc = `${truck.make || 'Unit'} · ${cabLabel}`;
      const statusBadgeHtml =
        truck.status === 'Down'
          ? '<span class="badge badge-danger badge-xs">Down</span>'
          : truck.status === 'OnHold'
            ? '<span class="badge badge-amber badge-xs">On hold</span>'
            : truck.flagged
              ? '<span class="badge badge-amber badge-xs">Flagged</span>'
              : '';

      const assignedText =
        others.length > 0
          ? `Currently assigned to ${others.map((a) => `${a.name} (#${a.index + 1})`).join(', ')}`
          : '';
      const noteText = truck.note ? truck.note : '';

      if (truck.status === 'Down') {
        const extraParts: string[] = [];
        if (others.length > 0) extraParts.push(assignedText.toLowerCase());
        if (isDayCabOnPriority) extraParts.push(`is a day cab on ${priorityLabel}`);
        const extra = extraParts.length > 0 ? ` It is also ${extraParts.join(' and ')}.` : '';
        return {
          reasonTitle: 'Down override',
          reasonDetail: `${truck.id} (${unitDesc}) is marked Down.${extra} Confirming overrides this block and records an exception on ${modalTitleDriver}'s row.`,
          statusBadgeHtml,
          pillClass: 'badge-danger',
          noteText,
          assignedText,
        };
      }

      if (truck.status === 'OnHold') {
        const extraParts: string[] = [];
        if (others.length > 0) extraParts.push(assignedText.toLowerCase());
        if (isDayCabOnPriority) extraParts.push(`is a day cab on ${priorityLabel}`);
        const extra = extraParts.length > 0 ? ` It is also ${extraParts.join(' and ')}.` : '';
        return {
          reasonTitle: 'On hold override',
          reasonDetail: `${truck.id} (${unitDesc}) is currently On hold.${extra} Confirming overrides the hold status and records an exception on ${modalTitleDriver}'s row.`,
          statusBadgeHtml,
          pillClass: 'badge-amber',
          noteText,
          assignedText,
        };
      }

      if (others.length > 0) {
        const driverList = others.map((a) => a.name).join(', ');
        const dayCabExtra = isDayCabOnPriority
          ? ` It is also a day cab on a ${priorityLabel} route requiring a sleeper.`
          : '';
        return {
          reasonTitle: `Reassign from ${driverList}`,
          reasonDetail: `${truck.id} (${unitDesc}) is already assigned today to ${others.map((a) => `${a.name} (#${a.index + 1})`).join(', ')}.${dayCabExtra} Confirming will reassign this unit to ${modalTitleDriver} and record an exception.`,
          statusBadgeHtml,
          pillClass: 'badge-amber',
          noteText,
          assignedText,
        };
      }

      if (isDayCabOnPriority) {
        return {
          reasonTitle: `Day cab on ${priorityLabel}`,
          reasonDetail: `${truck.id} (${unitDesc}) is a day cab, but ${modalTitleDriver}'s route is flagged as ${priorityLabel} requiring a sleeper cab. Confirming records an exception on this row.`,
          statusBadgeHtml,
          pillClass: 'badge-violet',
          noteText,
          assignedText,
        };
      }

      return {
        reasonTitle: 'Override required',
        reasonDetail: `${truck.id} (${unitDesc}) requires confirmation before force-assigning to ${modalTitleDriver}.`,
        statusBadgeHtml,
        pillClass: 'badge-amber',
        noteText,
        assignedText,
      };
    };

    const renderConfirmForceView = (
      truck: Truck,
      reasonTitle: string,
      reasonDetail: string,
      statusBadgeHtml: string,
      pillClass = 'badge-amber',
      noteText = '',
      assignedText = ''
    ): void => {
      const cabLabel = truck.is_sleeper ? 'Sleeper' : 'Day cab';
      const statusLabel =
        truck.status === 'OnHold' ? 'On hold' : truck.status === 'Down' ? 'Down' : 'Active';

      setHeaderTone(pillClass === 'badge-danger' ? 'danger' : 'amber');
      bodyEl.style.gap = '16px';
      bodyEl.innerHTML = `
        <div class="force-override-card">
          <div class="force-override-banner">
            <span class="badge ${pillClass}" style="display:inline-flex;align-items:center;gap:6px;padding:4px 10px;font-size:12px;">
              ${icon('alert', 13)}
              <span>${escapeHtml(reasonTitle)}</span>
            </span>
          </div>
          <div>
            <h3 style="margin:0 0 6px;font-size:18px;font-weight:700;color:var(--text-primary);line-height:1.3;letter-spacing:-0.015em;">
              Force-assign <span class="mono" style="color:var(--accent);">${escapeHtml(truck.id)}</span> to ${escapeHtml(modalTitleDriver)}?
            </h3>
            <p style="margin:0;font-size:13px;line-height:1.55;color:var(--text-secondary);">
              ${escapeHtml(reasonDetail)}
            </p>
          </div>
          <div class="force-override-detail">
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;">
              <div>
                <div style="font-size:10.5px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;color:var(--text-muted);margin-bottom:3px;">Unit</div>
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <span class="mono" style="font-size:13.5px;font-weight:700;color:var(--text-primary);">${escapeHtml(truck.id)}</span>
                  ${statusBadgeHtml}
                </div>
              </div>
              <div>
                <div style="font-size:10.5px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;color:var(--text-muted);margin-bottom:3px;">Make</div>
                <div style="font-size:13px;font-weight:500;color:var(--text-primary);">${escapeHtml(truck.make || 'Unit')}</div>
              </div>
              <div>
                <div style="font-size:10.5px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;color:var(--text-muted);margin-bottom:3px;">Cab</div>
                <div style="font-size:13px;font-weight:500;color:var(--text-primary);">${escapeHtml(cabLabel)}</div>
              </div>
              <div>
                <div style="font-size:10.5px;font-weight:600;letter-spacing:0.05em;text-transform:uppercase;color:var(--text-muted);margin-bottom:3px;">Status</div>
                <div style="font-size:13px;font-weight:500;color:var(--text-primary);">${escapeHtml(statusLabel)}</div>
              </div>
            </div>
            ${
              assignedText
                ? `<div style="margin-top:10px;padding-top:9px;border-top:1px solid rgba(125,211,252,0.1);font-size:12px;color:var(--text-secondary);display:flex;align-items:center;gap:6px;">${icon('alert', 12)}<span>${escapeHtml(assignedText)}</span></div>`
                : ''
            }
            ${
              noteText
                ? `<div style="margin-top:${assignedText ? '6px' : '10px'};${assignedText ? '' : 'padding-top:9px;border-top:1px solid rgba(125,211,252,0.1);'}font-size:12px;color:var(--text-muted);">Note: ${escapeHtml(noteText)}</div>`
                : ''
            }
          </div>
          <p class="field-hint" style="margin:0;">
            Choosing a different unit returns to your filtered list without making any changes.
          </p>
        </div>
      `;

      footerEl.style.justifyContent = 'space-between';
      footerEl.innerHTML = `
        <button type="button" class="btn btn-ghost" id="btn-force-back">
          ${icon('chevronLeft', 14)}
          <span>Pick another truck</span>
        </button>
        <button type="button" class="btn btn-primary" id="btn-force-confirm">
          ${icon('check', 14)}
          <span>Yes, force-assign ${escapeHtml(truck.id)}</span>
        </button>
      `;

      modalEl.scrollTop = 0;

      const backBtn = footerEl.querySelector('#btn-force-back') as HTMLButtonElement | null;
      const confirmBtn = footerEl.querySelector('#btn-force-confirm') as HTMLButtonElement | null;

      backBtn?.addEventListener('click', () => {
        renderPickerView();
      });

      confirmBtn?.addEventListener('click', async () => {
        if (!confirmBtn) return;
        confirmBtn.disabled = true;
        const ok = await assignUnit(truck.id, true);
        if (!ok) {
          confirmBtn.disabled = false;
        }
      });

      confirmBtn?.focus();
    };

    const renderPickerView = (): void => {
      setHeaderTone('sky');
      bodyEl.style.gap = '12px';
      bodyEl.innerHTML = `
        <div class="search-wrap" style="max-width:none;width:100%;">
          ${icon('search', 14)}
          <input
            type="search"
            id="force-assign-search"
            class="input"
            placeholder="Filter by unit ID, make, cab type, status, or note..."
            autocomplete="off"
            aria-label="Filter fleet assets"
            value="${escapeHtml(currentQuery)}"
          />
        </div>
        <div class="asset-picker-scroll" id="force-assign-list">
          ${buildSectionsHtml(currentQuery)}
        </div>
      `;

      footerEl.style.justifyContent = 'space-between';
      footerEl.innerHTML = `
        <div>
          ${
            currentTruck
              ? `<button type="button" class="btn btn-danger-outline" id="btn-force-unassign">${icon('x', 14)} Unassign truck (${escapeHtml(currentTruck)})</button>`
              : `<span class="field-hint">Double-click any row's truck pill to open this picker.</span>`
          }
        </div>
        <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
      `;

      footerEl.querySelectorAll('[data-close-modal]').forEach((btn) =>
        btn.addEventListener('click', () => closeOverlay())
      );

      const searchInput = bodyEl.querySelector('#force-assign-search') as HTMLInputElement;
      const listEl = bodyEl.querySelector('#force-assign-list') as HTMLElement;

      searchInput.addEventListener('input', () => {
        currentQuery = searchInput.value;
        listEl.innerHTML = buildSectionsHtml(currentQuery);
      });

      const handlePick = (id: string, force: boolean): void => {
        if (id.toUpperCase() === currentTruck) return;
        const truck = fleet[id] ?? allTrucks.find((t) => t.id.toUpperCase() === id.toUpperCase());
        if (!truck) return;
        if (!force) {
          void assignUnit(truck.id, false);
          return;
        }
        const meta = getForceMeta(truck);
        renderConfirmForceView(
          truck,
          meta.reasonTitle,
          meta.reasonDetail,
          meta.statusBadgeHtml,
          meta.pillClass,
          meta.noteText,
          meta.assignedText
        );
      };

      listEl.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        const btn = target.closest('[data-pick-asset]') as HTMLButtonElement | null;
        if (btn) {
          if (btn.disabled) return;
          const id = btn.dataset.pickAsset!;
          const force = btn.dataset.pickForce === '1';
          handlePick(id, force);
          return;
        }
        const card = target.closest('[data-asset-card]') as HTMLElement | null;
        if (!card) return;
        const id = card.dataset.assetCard!;
        const force = card.dataset.assetForce === '1';
        handlePick(id, force);
      });

      footerEl.querySelector('#btn-force-unassign')?.addEventListener('click', () => {
        void assignUnit('', false);
      });

      searchInput.focus();
      const len = searchInput.value.length;
      searchInput.setSelectionRange(len, len);
    };

    renderPickerView();
  });
}
