// Optional team workspace. Logins and server tokens never enter frontend state.
import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '../api';
import { escapeHtml, loadBoard, state, showToast } from '../state/store';
import { closeOverlay, mountOverlay, modalHeaderHtml } from './modals';

type TeamRole = 'owner' | 'dispatcher' | 'viewer';

interface TeamMember {
  id: string;
  name: string;
  device: string;
  role: TeamRole;
  joined_at: string;
}

interface TeamStatus {
  endpoint: string;
  workspace: string;
  member: TeamMember;
  revision: number;
  updated_at: string;
  online: boolean;
  pending: boolean;
  conflict: boolean;
  last_synced_at: string | null;
  last_error: string | null;
}

interface TeamChange {
  revision: number;
  timestamp: string;
  name: string;
  device: string;
  summary: string;
}

interface TeamInvite {
  token: string;
  role: TeamRole;
  expires_at: string;
}

let lastStatus: TeamStatus | null = null;

function label(status: TeamStatus): string {
  if (status.conflict) return 'Conflict • draft saved';
  if (!status.online) return status.pending ? 'Offline • draft saved' : 'Offline • cached copy';
  if (status.pending) return 'Saving to server…';
  return 'Synced';
}

function timestamp(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : 'Not yet';
}

function safeError(error: unknown): string {
  return typeof error === 'string' ? error : 'Could not complete the team action.';
}

function setStatus(status: TeamStatus | null): void {
  lastStatus = status;
  const banner = document.getElementById('team-status-bar');
  if (banner) {
    banner.hidden = !status;
    banner.querySelector('span')!.textContent = status
      ? [status.workspace, label(status), status.member.role === 'viewer' ? 'Read-only' : status.member.role, 'r' + status.revision].join(' · ')
      : '';
    banner.dataset.teamStatus = !status || status.online && !status.pending && !status.conflict ? 'good' : 'warning';
  }
  document.documentElement.dataset.teamAccess = !status ? 'local'
    : status.member.role === 'viewer' || !status.online || status.conflict ? 'readonly'
    : status.member.role;
}

export function hasTeamWorkspace(): boolean {
  return Boolean(lastStatus);
}

export async function refreshTeamStatus(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    setStatus(await invoke<TeamStatus | null>('team_status'));
  } catch {
    // The local-mode app remains usable when the optional IPC is unavailable.
  }
}

function enrollForm(mode: 'create' | 'join'): string {
  const create = mode === 'create';
  return [
    '<div style="display:flex;gap:8px;flex-wrap:wrap">',
    '<button type="button" class="btn' + (create ? ' btn-primary' : '') + '" data-team-mode="create">Create workspace</button>',
    '<button type="button" class="btn' + (create ? '' : ' btn-primary') + '" data-team-mode="join">Join via invite</button>',
    '</div>',
    '<p class="field-hint">Team mode keeps a separate workspace cache. Your personal assignments stay on this device.</p>',
    '<form id="team-enroll" style="display:grid;gap:12px">',
    '<label class="field"><span class="field-label">Server URL</span><input name="endpoint" class="input" placeholder="https://dispatch.example.invalid" required maxlength="2048" autocapitalize="off" spellcheck="false"></label>',
    create ? '<label class="field"><span class="field-label">Workspace name</span><input name="workspace" class="input" required maxlength="80"></label>' : '',
    '<div class="form-grid">',
    '<label class="field"><span class="field-label">Your display name</span><input name="name" class="input" required maxlength="80"></label>',
    '<label class="field"><span class="field-label">Device label</span><input name="device" class="input" required maxlength="80"></label>',
    '</div>',
    '<label class="field"><span class="field-label">' + (create ? 'Server setup code' : 'One-time invitation code') + '</span><input name="code" type="password" class="input mono" autocomplete="off" required maxlength="256"></label>',
    create ? '<label class="field"><span class="field-label">Keep assignment history (days)</span><input class="input" name="retention" type="number" min="1" max="3650" value="365" required></label>' : '',
    create ? '<label class="field-hint"><input type="checkbox" name="include_local"> Publish my current local fleet, assignments, and dispatch rules into this workspace. Leave unchecked to start empty.</label>' : '',
    '<button type="submit" class="btn btn-primary">' + (create ? 'Create workspace' : 'Join workspace') + '</button>',
    '</form>',
  ].join('');
}

function activePanel(status: TeamStatus): string {
  const owner = status.member.role === 'owner';
  const actions = [
    '<button type="button" class="btn btn-sm" data-team-action="refresh">Sync now</button>',
    '<button type="button" class="btn btn-sm" data-team-action="history">Change history</button>',
    owner ? '<button type="button" class="btn btn-sm" data-team-action="members">Members &amp; invites</button>' : '',
  ].join('');
  return [
    '<div class="field"><span class="field-label">Workspace</span><strong>' + escapeHtml(status.workspace) + '</strong></div>',
    '<div class="field"><span class="field-label">Server</span><span class="mono" style="overflow-wrap:anywhere">' + escapeHtml(status.endpoint) + '</span></div>',
    '<div class="form-grid">',
    '<div class="field"><span class="field-label">This device</span><span>' + escapeHtml(status.member.device) + ' · ' + escapeHtml(status.member.role) + '</span></div>',
    '<div class="field"><span class="field-label">Status</span><span>' + escapeHtml(label(status)) + ' · revision ' + status.revision + '</span><small class="field-hint">Last sync: ' + escapeHtml(timestamp(status.last_synced_at)) + '</small></div>',
    '</div>',
    status.last_error ? '<p class="field-hint" style="color:var(--danger)">' + escapeHtml(status.last_error) + '</p>' : '',
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' + actions + '</div>',
    status.pending ? '<div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="btn btn-sm" data-team-action="draft">Copy unsynced draft</button><button type="button" class="btn btn-sm" data-team-action="use-server">Discard draft and load server copy</button></div>' : '',
    '<details><summary class="field-label">Leave workspace on this device</summary><p class="field-hint">Returns to your personal assignments. It does not erase the team server or anyone else’s data.</p><button type="button" class="btn btn-sm" data-team-action="leave">Return to local mode</button></details>',
    '<div id="team-detail" style="display:grid;gap:10px"></div>',
  ].join('');
}

export function openTeamSyncModal(): void {
  mountOverlay(
    '<div class="modal-backdrop" data-close-backdrop><div class="modal" style="max-width:620px" role="dialog" aria-modal="true" aria-labelledby="team-modal-title">'
    + modalHeaderHtml({
      id: 'team-modal-title', title: 'Team Sync', subtitle: 'Optional private dispatch workspace', iconName: 'wifi',
    })
    + '<div class="modal-body" id="team-panel" style="display:grid;gap:14px"></div>'
    + '<div class="modal-footer"><button type="button" class="btn btn-ghost" data-close-modal>Close</button></div></div></div>',
    (root) => {
      root.querySelectorAll('[data-close-modal]').forEach((btn) => btn.addEventListener('click', closeOverlay));
      root.querySelector('[data-close-backdrop]')?.addEventListener('click', (event) => {
        if (event.target === event.currentTarget) closeOverlay();
      });
      const panel = root.querySelector<HTMLElement>('#team-panel')!;
      let current: TeamStatus | null = lastStatus;
      let mode: 'create' | 'join' = 'join';
      let busy = false;

      const render = (): void => {
        if (!panel.isConnected) return;
        panel.innerHTML = !isTauriRuntime()
          ? '<p class="field-hint">Open the installed YardShift app to create or join a workspace.</p>'
          : current ? activePanel(current) : enrollForm(mode);
        panel.insertAdjacentHTML('beforeend', '<p id="team-error" role="status" class="field-hint" hidden></p>');
      };

      const error = (e: unknown): void => {
        const el = panel.querySelector<HTMLElement>('#team-error');
        if (el) {
          el.hidden = false;
          el.style.color = 'var(--danger)';
          el.textContent = safeError(e);
        }
      };

      const transact = async (fn: () => Promise<void>): Promise<void> => {
        if (busy) return;
        busy = true;
        panel.querySelector<HTMLElement>('#team-error')?.setAttribute('hidden', '');
        try {
          await fn();
        } catch (e) {
          error(e);
        } finally {
          busy = false;
        }
      };

      const update = (result: TeamStatus | null): void => {
        current = result;
        setStatus(result);
        render();
      };

      const members = async (): Promise<void> => {
        const devices = await invoke<TeamMember[]>('team_members');
        const detail = panel.querySelector<HTMLElement>('#team-detail');
        if (!detail) return;
        detail.innerHTML = '<strong>Team devices</strong>'
          + devices.map((device) =>
            '<div style="display:flex;gap:8px;align-items:center;justify-content:space-between"><span>'
            + escapeHtml(device.name) + ' · ' + escapeHtml(device.device) + ' · ' + escapeHtml(device.role)
            + '</span>' + (device.role !== 'owner'
              ? '<button type="button" class="btn btn-sm" data-team-revoke="' + escapeHtml(device.id) + '">Revoke</button>'
              : '') + '</div>',
          ).join('')
          + '<label class="field"><span class="field-label">Invite role</span><select class="select" id="team-invite-role"><option value="viewer">Viewer (read-only)</option><option value="dispatcher">Dispatcher (can edit)</option></select></label>'
          + '<button type="button" class="btn btn-sm" data-team-action="invite">Create one-time invite</button><div id="team-invite-result"></div>';
      };

      panel.addEventListener('submit', (event) => {
        event.preventDefault();
        const form = event.target as HTMLFormElement;
        if (form.id !== 'team-enroll') return;
        void transact(async () => {
          const values = new FormData(form);
          const endpoint = String(values.get('endpoint') ?? '');
          const code = String(values.get('code') ?? '');
          const identity = { name: String(values.get('name') ?? ''), device: String(values.get('device') ?? '') };
          const includeLocal = values.has('include_local');
          if (mode === 'create' && includeLocal
              && !window.confirm('Publish your local fleet, assignments and rules to this private workspace?')) return;
          const status = mode === 'create'
            ? await invoke<TeamStatus>('team_create', { input: {
              serverUrl: endpoint, setupCode: code, workspace: String(values.get('workspace') ?? ''),
              identity, includeLocal, retentionDays: Number(values.get('retention')),
            } })
            : await invoke<TeamStatus>('team_join', { serverUrl: endpoint, inviteCode: code, identity });
          update(status);
          await loadBoard(state.date);
        });
      });

      panel.addEventListener('click', (event) => {
        const target = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
        if (!target || busy) return;
        const nextMode = target.dataset.teamMode;
        if (nextMode === 'create' || nextMode === 'join') {
          mode = nextMode;
          render();
          return;
        }
        const action = target.dataset.teamAction;
        const memberId = target.dataset.teamRevoke;
        void transact(async () => {
          if (memberId) {
            if (window.confirm('Revoke this device’s access to future sync and changes?')) {
              await invoke('team_revoke', { memberId });
              await members();
            }
          } else if (action === 'refresh') {
            update(await invoke<TeamStatus | null>('team_refresh'));
          } else if (action === 'members') {
            await members();
          } else if (action === 'history') {
            const changes = await invoke<TeamChange[]>('team_history');
            const detail = panel.querySelector<HTMLElement>('#team-detail');
            if (detail) detail.innerHTML = '<strong>Change history · latest 100</strong>' + changes.map((change) =>
              '<div class="field-hint"><strong>' + escapeHtml(change.name) + '</strong> · ' + escapeHtml(change.device)
                + ' · ' + escapeHtml(timestamp(change.timestamp)) + ' · r' + change.revision + '<br>' + escapeHtml(change.summary) + '</div>',
            ).join('');
          } else if (action === 'invite') {
            const role = panel.querySelector<HTMLSelectElement>('#team-invite-role')?.value ?? 'viewer';
            const invite = await invoke<TeamInvite>('team_invite', { role });
            const result = panel.querySelector<HTMLElement>('#team-invite-result');
            if (!result) return;
            result.innerHTML = '<p class="field-hint">Share this code privately with one device. Expires ' + escapeHtml(timestamp(invite.expires_at)) + '.</p>'
              + '<input aria-label="One-time invite code" class="input mono" readonly value="' + escapeHtml(invite.token) + '">';
          } else if (action === 'draft') {
            if (!window.confirm('Copy the unsynced assignment draft to this device’s clipboard? It may contain team data.')) return;
            const draft = await invoke<string>('team_export_draft');
            await invoke('write_clipboard_text', { text: draft });
            showToast('Unsynced draft copied', 'accent');
          } else if (action === 'use-server') {
            if (!window.confirm('Discard this device’s unsynced draft and load the latest server copy?')) return;
            update(await invoke<TeamStatus>('team_use_server'));
          } else if (action === 'leave') {
            const discardDraft = Boolean(current?.pending);
            if (!window.confirm(discardDraft
              ? 'Leave the workspace and discard this device’s unsynced draft? Copy it first if you need it.'
              : 'Leave this workspace on this device and return to your personal assignments?')) return;
            await invoke('team_leave', { discardDraft });
            update(null);
            await loadBoard(state.date);
          }
        });
      });

      render();
      if (isTauriRuntime()) {
        void transact(async () => update(await invoke<TeamStatus | null>('team_status')));
      }
    },
  );
}
