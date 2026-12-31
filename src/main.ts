// YardShift entry point — mounts shell, navigation, shortcuts, and views.

import './styles/app.css';
import { isTauriRuntime } from './api';
import { isTeamWeb } from './team-web-api';
import { bootTeamWeb, openBrowserTeam } from './components/team-web';
import { openCopyFallbackModal, openQrSyncModal, openRowComposerModal } from './components/modals';
import { icon } from './icons';
import { hasTeamWorkspace, openTeamSyncModal, refreshTeamStatus } from './components/team';
import {
  addDaysIso,
  changeDate,
  dismissToast,
  doCopyTrucks,
  doLoadSyncStatus,
  doReorderRow,
  doUndo,
  escapeHtml,
  loadBoard,
  setMotionPrefListener,
  setView,
  showToast,
  state,
  subscribe,
  syncReducedMotionClass,
  todayIso,
} from './state/store';
import type { ViewId } from './types';
import {
  destroyBoardView,
  renderBoardView,
  syncBoardReducedMotion,
} from './views/board';
import { renderFleetView } from './views/fleet';
import { renderRulesView } from './views/rules';

const appRoot = document.getElementById('app') as HTMLElement;

// Build persistent shell structure once so overlays & toast stack stay stable
appRoot.innerHTML = `
  <div class="app-shell"${isTeamWeb() ? ' hidden' : ''}>
    <header class="topbar" id="topbar"></header>
    <div class="team-status-bar" id="team-status-bar" hidden><span role="status"></span> <button type="button" class="btn btn-sm btn-ghost" id="team-status-open">Team Sync</button></div>
    <main class="main-content" id="view-root"></main>
    <nav class="bottom-nav" id="bottom-nav" aria-label="Primary navigation"></nav>
  </div>
  <div id="overlay-root"></div>
  <div class="toast-stack" id="toast-stack" aria-live="polite" aria-atomic="true"></div>
`;

const topbarEl = document.getElementById('topbar') as HTMLElement;
const viewRootEl = document.getElementById('view-root') as HTMLElement;
const bottomNavEl = document.getElementById('bottom-nav') as HTMLElement;
const toastStackEl = document.getElementById('toast-stack') as HTMLElement;

syncReducedMotionClass();

// Lightweight no-op shim so zero <canvas> overlays are mounted in the DOM.
const fxNoop = {
  setReducedMotion: (_reduced: boolean) => {},
  setDragPill: (_pill: unknown) => {},
  setEdgeScrollBadge: (_dir: unknown, _rect?: unknown) => {},
  spawnSparks: (_x: number, _y: number, _count?: number) => {},
};

setMotionPrefListener((reduced) => {
  syncBoardReducedMotion(reduced);
});

let lastView: ViewId = state.view;

function scrollToTop(): void {
  window.scrollTo(0, 0);
  const mainEl = document.querySelector('.app-main, .main-content') as HTMLElement | null;
  if (mainEl) mainEl.scrollTop = 0;
}

let lastTopbarKey = '';
let clockIntervalId: number | null = null;

function formatCockpitClock(tz = 'America/Chicago'): string {
  const now = new Date();
  let hubLabel = 'CST';
  let hubTime = '';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz || 'America/Chicago',
      timeZoneName: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const hh = parts.find((p) => p.type === 'hour')?.value ?? '00';
    const mm = parts.find((p) => p.type === 'minute')?.value ?? '00';
    const tzName = parts.find((p) => p.type === 'timeZoneName')?.value;
    hubTime = `${hh === '24' ? '00' : hh}:${mm}`;
    if (tzName) hubLabel = tzName;
  } catch {
    hubLabel = 'UTC';
    hubTime = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`;
  }
  const localRaw = new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(now);
  const localTime = localRaw.replace(/^24:/, '00:');
  return `${hubLabel} ${hubTime} -> Local ${localTime}`;
}

function updateTopbarClock(): void {
  const clockTextEl = document.getElementById('topbar-clock-text');
  if (!clockTextEl) return;
  const tz = state.snapshot?.data.settings.ntfy_timezone || 'America/Chicago';
  const next = formatCockpitClock(tz);
  if (clockTextEl.textContent !== next) {
    clockTextEl.textContent = next;
  }
}

function updateTopbarStatusInPlace(): void {
  const inTauri = isTauriRuntime() || isTeamWeb();
  const savedText = document.getElementById('topbar-saved-text');
  const savedDot = document.getElementById('topbar-saved-dot') as HTMLElement | null;
  if (savedText) {
    savedText.textContent = inTauri ? state.savedLabel : 'Preview';
  }
  if (savedDot) {
    savedDot.style.background = !inTauri
      ? 'var(--amber-warn)'
      : state.savedLabel === 'Attention'
        ? 'var(--danger)'
        : state.busy
          ? 'var(--accent)'
          : 'var(--mint)';
  }
  const syncDot = document.getElementById('topbar-sync-dot') as HTMLElement | null;
  if (syncDot) {
    syncDot.hidden = !((state.syncStatus?.peers.length ?? 0) > 0);
  }
}

function ensureTopbarClockTicker(): void {
  if (clockIntervalId !== null) return;
  clockIntervalId = window.setInterval(() => {
    updateTopbarClock();
  }, 30_000);
}

function renderTopbar(): void {
  const tz = state.snapshot?.data.settings.ntfy_timezone || 'America/Chicago';
  const key = `${state.view}|${state.date}|${state.appVersion}|${isTauriRuntime()}|${tz}`;
  if (key === lastTopbarKey) {
    updateTopbarClock();
    updateTopbarStatusInPlace();
    return;
  }
  lastTopbarKey = key;
  const today = todayIso();
  const tomorrow = addDaysIso(today, 1);
  const inTauri = isTauriRuntime() || isTeamWeb();
  const clockLabel = formatCockpitClock(tz);
  const hasPeers = (state.syncStatus?.peers.length ?? 0) > 0;

  const navItems: Array<{ id: ViewId; label: string; ic: 'board' | 'truck' | 'rules' }> = [
    { id: 'board', label: 'Assignments', ic: 'board' },
    { id: 'fleet', label: 'Fleet', ic: 'truck' },
    { id: 'rules', label: 'Rules', ic: 'rules' },
  ];

  topbarEl.innerHTML = `
    <div class="topbar-left">
      <div class="brand">
        <span class="brand-mark brand-mark--aurora" aria-hidden="true">${icon('logo', 18)}</span>
        <span class="brand-wordmark">YardShift</span>
      </div>

      <span class="topbar-clock ys-hide-mobile" id="topbar-clock" title="Hub time synced with local clock (${escapeHtml(tz)})">
        <span class="topbar-clock-dot" aria-hidden="true"></span>
        <span id="topbar-clock-text" class="tabular mono">${escapeHtml(clockLabel)}</span>
      </span>
    </div>

    <nav class="nav-tabs" aria-label="Main views">
      ${navItems
        .map(
          (n) => `
        <button
          type="button"
          class="nav-tab${state.view === n.id ? ' is-active' : ''}"
          data-nav-view="${n.id}"
          aria-current="${state.view === n.id ? 'page' : 'false'}"
        >
          ${icon(n.ic, 15)}
          <span>${n.label}</span>
        </button>`
        )
        .join('')}
    </nav>

    <div class="topbar-actions">
      <div class="date-stepper ys-hide-mobile" role="group" aria-label="Date navigation">
        <button type="button" class="btn btn-ghost btn-icon btn-sm" id="tb-prev-day" aria-label="Previous day">${icon('chevronLeft', 14)}</button>
        <button type="button" class="btn btn-sm${state.date === today ? ' btn-primary' : ' btn-ghost'}" id="tb-today">Today</button>
        <button type="button" class="btn btn-sm${state.date === tomorrow ? ' btn-primary' : ' btn-ghost'}" id="tb-tomorrow">Tomorrow</button>
        <button type="button" class="btn btn-ghost btn-icon btn-sm" id="tb-next-day" aria-label="Next day">${icon('chevronRight', 14)}</button>
      </div>

      <button type="button" class="btn btn-ghost btn-icon btn-sm" id="tb-qr-sync" title="Paired devices &amp; automatic sync" aria-label="Paired devices and automatic sync" style="position:relative;">
        ${icon('phone', 15)}
        <span class="topbar-sync-dot" id="topbar-sync-dot"${hasPeers ? '' : ' hidden'}></span>
      </button>

      <span class="preview-badge" title="${isTeamWeb() ? 'Shared workspace' : inTauri ? 'Saved locally' : 'Browser preview mode'}">
        <span class="dot" id="topbar-saved-dot" style="background:${inTauri ? 'var(--mint)' : 'var(--amber-warn)'};"></span>
        <span id="topbar-saved-text">${escapeHtml(inTauri ? state.savedLabel : 'Preview')}</span>
      </span>

      <span class="badge badge-neutral mono ys-hide-mobile topbar-version">v${escapeHtml(state.appVersion)}</span>
    </div>
    <style>
      .topbar-left {
        display: flex;
        align-items: center;
        gap: 12px;
        flex-shrink: 0;
      }
      .brand-mark--aurora {
        width: 28px;
        height: 28px;
        border-radius: 8px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        background: linear-gradient(135deg, #10b981 0%, #38bdf8 100%);
        color: #041016;
        box-shadow:
          0 0 0 1px rgba(125, 211, 252, 0.35),
          0 6px 18px -6px rgba(16, 185, 129, 0.55);
        filter: none;
        flex-shrink: 0;
      }
      .brand-wordmark {
        text-decoration: none;
        letter-spacing: -0.02em;
      }
      .topbar-clock-dot {
        width: 6px;
        height: 6px;
        border-radius: 999px;
        background: linear-gradient(135deg, #34d399, #38bdf8);
        box-shadow: 0 0 8px rgba(52, 211, 153, 0.65);
        flex-shrink: 0;
      }
      .date-stepper {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: 2px;
        border-radius: 999px;
        background: rgba(10, 16, 25, 0.62);
        border: 1px solid rgba(148, 163, 184, 0.14);
      }
      .topbar-version {
        font-size: 11px;
        text-decoration: none;
      }
      @media (max-width: 980px) {
        .ys-hide-mobile { display: none !important; }
      }
    </style>
  `;

  ensureTopbarClockTicker();

  topbarEl.querySelectorAll('[data-nav-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setView((btn as HTMLElement).dataset.navView as ViewId);
      scrollToTop();
    });
  });
  topbarEl.querySelector('#tb-prev-day')?.addEventListener('click', () => {
    void changeDate(addDaysIso(state.date, -1));
  });
  topbarEl.querySelector('#tb-next-day')?.addEventListener('click', () => {
    void changeDate(addDaysIso(state.date, 1));
  });
  topbarEl.querySelector('#tb-today')?.addEventListener('click', () => void changeDate(today));
  topbarEl.querySelector('#tb-tomorrow')?.addEventListener('click', () => void changeDate(tomorrow));
  topbarEl.querySelector('#tb-qr-sync')?.addEventListener('click', () => {
    if (isTeamWeb()) openBrowserTeam();
    else if (hasTeamWorkspace()) openTeamSyncModal();
    else openQrSyncModal();
  });
}

function renderBottomNav(): void {
  const items: Array<{ id: ViewId; label: string; ic: 'board' | 'truck' | 'rules' }> = [
    { id: 'board', label: 'Board', ic: 'board' },
    { id: 'fleet', label: 'Fleet', ic: 'truck' },
    { id: 'rules', label: 'Rules', ic: 'rules' },
  ];

  bottomNavEl.innerHTML = items
    .map(
      (n) => `
    <button
      type="button"
      class="bottom-nav-btn${state.view === n.id ? ' is-active' : ''}"
      data-bottom-view="${n.id}"
      aria-current="${state.view === n.id ? 'page' : 'false'}"
    >
      ${icon(n.ic, 19)}
      <span>${n.label}</span>
    </button>`
    )
    .join('');

  bottomNavEl.querySelectorAll('[data-bottom-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setView((btn as HTMLElement).dataset.bottomView as ViewId);
      scrollToTop();
    });
  });
}

function renderToasts(): void {
  toastStackEl.innerHTML = state.toasts
    .map(
      (t) => `
    <div class="toast${t.variant === 'accent' ? ' is-accent' : t.variant === 'danger' ? ' is-danger' : ''}" role="status">
      <span>${escapeHtml(t.message)}</span>
      ${
        t.actionLabel
          ? `<button type="button" class="btn btn-sm" data-toast-action="${t.id}" style="height:26px;padding:0 8px;margin-left:4px;">${escapeHtml(t.actionLabel)}</button>`
          : ''
      }
      <button type="button" class="btn btn-ghost btn-icon btn-sm" data-toast-close="${t.id}" aria-label="Dismiss notification" style="width:24px;height:24px;">
        ${icon('x', 13)}
      </button>
    </div>`
    )
    .join('');

  toastStackEl.querySelectorAll('[data-toast-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = Number((btn as HTMLElement).dataset.toastAction);
      const item = state.toasts.find((t) => t.id === id);
      if (item?.onAction) item.onAction();
      dismissToast(id);
    });
  });

  toastStackEl.querySelectorAll('[data-toast-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      dismissToast(Number((btn as HTMLElement).dataset.toastClose));
    });
  });
}

let lastBottomKey = '';

function render(): void {
  renderTopbar();
  if (lastBottomKey !== state.view) {
    lastBottomKey = state.view;
    renderBottomNav();
  }
  renderToasts();

  if (lastView !== state.view) {
    if (lastView === 'board') {
      destroyBoardView();
    }
    scrollToTop();
  }
  lastView = state.view;

  switch (state.view) {
    case 'board':
      renderBoardView(viewRootEl, fxNoop as never);
      break;
    case 'fleet':
      renderFleetView(viewRootEl);
      break;
    case 'rules':
      renderRulesView(viewRootEl);
      break;
  }
}

// Subscribe to store updates
subscribe(() => {
  render();
});

// Custom cross-module events
window.addEventListener('ys:status', () => updateTopbarStatusInPlace());
window.addEventListener('ys:toasts', () => renderToasts());
window.addEventListener('ys:copy-fallback', (e) => {
  const d = (e as CustomEvent<{ title: string; text: string; reason: string }>).detail;
  if (d) openCopyFallbackModal(d.title, d.text, d.reason);
});
window.addEventListener('ys:render', () => render());
window.addEventListener('ys:navigate', (e) => {
  const target = (e as CustomEvent<ViewId>).detail;
  if (target) setView(target);
});

// Alt+Arrow row reordering on the board
window.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  if (state.view !== 'board' || state.selectedRowIndex === null || !state.snapshot) return;
  const tag = (e.target as HTMLElement | null)?.tagName ?? '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  const from = state.selectedRowIndex;
  const to = e.key === 'ArrowUp' ? from - 1 : from + 1;
  if (to < 0 || to >= state.snapshot.rows.length) return;
  e.preventDefault();
  void doReorderRow(from, to).then(() => {
    document
      .querySelector<HTMLElement>(`.board-row[data-row-index="${to}"]`)
      ?.focus({ preventScroll: true });
  });
});

// Global keyboard shortcuts
window.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return;
  const tag = (e.target as HTMLElement | null)?.tagName ?? '';
  const inTextField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

  const key = e.key.toLowerCase();

  if (key === 'f') {
    const searchEl =
      (document.getElementById('board-search-input') as HTMLInputElement | null) ??
      (document.getElementById('fleet-search-input') as HTMLInputElement | null);
    if (searchEl) {
      e.preventDefault();
      searchEl.focus();
      searchEl.select();
    }
  } else if (key === 'n' && !e.shiftKey) {
    if (state.snapshot && document.documentElement.dataset.teamAccess !== 'readonly') {
      e.preventDefault();
      openRowComposerModal({ mode: 'add', insertAfterIndex: state.selectedRowIndex });
    }
  } else if (key === 'z' && !e.shiftKey && !inTextField) {
    e.preventDefault();
    void doUndo();
  } else if (key === 'c' && e.shiftKey && state.view === 'board') {
    e.preventDefault();
    void doCopyTrucks();
  }
});

// Initial load
window.addEventListener('yardshift:open-team', openTeamSyncModal);
document.getElementById('team-status-open')?.addEventListener('click', isTeamWeb() ? openBrowserTeam : openTeamSyncModal);
render();
if (isTeamWeb()) {
  document.documentElement.classList.add('ys-team-web');
  void bootTeamWeb(appRoot.querySelector<HTMLElement>('.app-shell')!);
} else {
  void loadBoard(state.date);
}

if (isTauriRuntime()) {
  void doLoadSyncStatus();
  void refreshTeamStatus();
  void (async () => {
    const { listen } = await import('@tauri-apps/api/event');
    await listen('yardshift:peers-changed', () => {
      void doLoadSyncStatus();
      showToast('Device paired', 'accent');
      window.dispatchEvent(new CustomEvent('ys:peer-paired'));
    });
    await listen('yardshift:team-changed', () => {
      void refreshTeamStatus();
      void doLoadSyncStatus();
    });
    await listen('yardshift:data-changed', () => {
      void loadBoard(state.date);
    });
    // A very fast startup pull can finish before the webview subscribes.
    await refreshTeamStatus();
    if (hasTeamWorkspace()) void loadBoard(state.date);
  })().catch(() => {});
}
