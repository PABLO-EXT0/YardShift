// YardShift entry point — mounts shell, navigation, shortcuts, and views.

import './styles/app.css';
import { isTauriRuntime } from './api';
import { isTeamWeb } from './team-web-api';
import { bootTeamWeb, openBrowserTeam } from './components/team-web';
import { openCalendarPopover, openCopyFallbackModal, openQrSyncModal } from './components/modals';
import { hasTeamWorkspace, openTeamSyncModal, refreshTeamStatus } from './components/team';
import { icon } from './icons';
import { driverForm } from './views/forms';
import {
  addDaysIso,
  parseIsoDate,
  changeDate,
  dismissToast,
  doCopyTrucks,
  doLoadSyncStatus,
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

setMotionPrefListener((reduced) => {
  syncBoardReducedMotion();
  void reduced;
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
  void hubLabel; void localTime;
  return `${hubTime} ${(tz.split('/')[1] ?? 'yard').replace('_', ' ')}`;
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
    savedText.textContent = state.savedLabel;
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
  const clockLabel = formatCockpitClock(tz);

  const navItems: Array<{ id: ViewId; label: string; ic: 'board' | 'truck' | 'rules' }> = [
    { id: 'board', label: 'Assignments', ic: 'board' },
    { id: 'fleet', label: 'Fleet', ic: 'truck' },
    { id: 'rules', label: 'Rules', ic: 'rules' },
  ];

  const d = parseIsoDate(state.date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  topbarEl.innerHTML = `
    <div class="tl"><span class="mark">${icon('logo', 20)}</span><b>YardShift</b><span class="clock" id="topbar-clock-text">${escapeHtml(clockLabel)}</span></div>
    <nav class="nav-tabs" aria-label="Main views">${navItems.map((n) => `<button type="button" data-nav-view="${n.id}" aria-current="${state.view === n.id ? 'page' : 'false'}">${icon(n.ic, 19)}<span>${n.label}</span></button>`).join('')}</nav>
    <div class="tr"><div class="dates" role="group" aria-label="Day"><button type="button" id="tb-prev-day" aria-label="Day before">${icon('chevronLeft', 18)}</button><button type="button" id="tb-today" aria-pressed="${state.date === today}">Today</button><button type="button" id="tb-tomorrow" aria-pressed="${state.date === tomorrow}">Tomorrow</button><button type="button" id="tb-cal" aria-haspopup="dialog">${icon('calendar', 18)}<span>${d}</span></button><button type="button" id="tb-next-day" aria-label="Day after">${icon('chevronRight', 18)}</button></div>
    <button type="button" class="me" id="tb-qr-sync"><b>Team</b><small id="topbar-saved-text">${escapeHtml(state.savedLabel)}</small></button></div>`;
  topbarEl.querySelector('#tb-cal')?.addEventListener('click', (e) => openCalendarPopover(e.currentTarget as HTMLElement));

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
    { id: 'board', label: 'Assignments', ic: 'board' },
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
  toastStackEl.innerHTML = state.toasts.map((t) => `<div class="toast${t.variant === 'danger' ? ' bad' : ''}"><span>${escapeHtml(t.message)}</span>${t.actionLabel ? `<button type="button" data-toast-action="${t.id}">${escapeHtml(t.actionLabel)}</button>` : ''}</div>`).join('');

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
      renderBoardView(viewRootEl);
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
      driverForm(null);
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
