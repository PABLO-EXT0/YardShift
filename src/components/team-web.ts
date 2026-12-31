import { icon } from '../icons';
import { escapeHtml, loadBoard, state } from '../state/store';
import { webRequest, type WebAccountSummary, type WebChange, type WebMember, type WebPasswordPrompt, type WebSession } from '../team-web-api';
import { closeOverlay, mountOverlay } from './modals';

let session: WebSession | null = null;
let pollTimer = 0;
let polling = false;
let shell: HTMLElement | null = null;

const errText = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong.';
const roleLabel = (member: WebMember) => ({
  owner: 'Workspace recovery', team_admin: 'Team Admin', dispatcher: 'Dispatcher', viewer: 'Read-only',
})[member.role];
const canManageAccounts = (role: WebMember['role']) => role === 'owner' || role === 'team_admin';

function codeBlock(code: string): string {
  return `<label class="ys-web-field"><span>Recovery code (save privately)</span>
    <input class="input mono" id="web-issued-code" value="${escapeHtml(code)}" readonly></label>
    <button class="btn" type="button" id="web-copy-code">Copy code</button>`;
}

function bindCopy(root: ParentNode): void {
  root.querySelector('#web-copy-code')?.addEventListener('click', async (event) => {
    const field = root.querySelector<HTMLInputElement>('#web-issued-code');
    if (!field) return;
    const button = event.currentTarget as HTMLButtonElement;
    field.select();
    try {
      await navigator.clipboard.writeText(field.value);
      button.textContent = 'Copied';
    } catch { /* Leave the code selected for manual copy. */ }
  });
}

function updateBanner(): void {
  const banner = document.getElementById('team-status-bar');
  if (!banner || !session?.member) return;
  banner.hidden = false;
  banner.querySelector('span')!.textContent = [session.workspace, session.member.name, roleLabel(session.member)].join(' · ');
  const button = banner.querySelector('button');
  if (button) button.textContent = canManageAccounts(session.member.role) ? 'Team admin' : 'Team';
  banner.dataset.teamStatus = 'good';
}

function showBoard(status: WebSession): void {
  if (!status.member || !shell) return;
  session = status;
  document.documentElement.dataset.teamAccess = status.member.role === 'viewer' ? 'readonly' : status.member.role;
  document.getElementById('team-web-auth')?.remove();
  shell.hidden = false;
  updateBanner();
  void loadBoard(state.date);
  window.clearInterval(pollTimer);
  pollTimer = window.setInterval(() => { void refresh(); }, 12000);
}

async function refresh(force = false): Promise<void> {
  if (!session?.member || polling || document.hidden) return;
  polling = true;
  try {
    const status = await webRequest<WebSession>('session');
    if (!status.member) {
      lock(status.ready);
      return;
    }
    session = status;
    const modal = document.querySelector('#overlay-root [role=dialog], #overlay-root .modal, .board-row input:focus');
    const editingField = document.activeElement?.matches('input, textarea, select, [contenteditable=true]');
    if (!state.busy && !state.loading && !modal && (!editingField || force) &&
        (status.revision !== state.snapshot?.data.revision ||
          status.preferences_revision !== state.snapshot?.preferences_revision)) {
      await loadBoard(state.date);
    }
    const banner = document.getElementById('team-status-bar');
    if (banner) banner.dataset.teamStatus = 'good';
  } catch {
    const banner = document.getElementById('team-status-bar');
    if (banner) banner.dataset.teamStatus = 'warning';
  } finally {
    polling = false;
  }
}

function lock(ready: boolean, error = ''): void {
  window.clearInterval(pollTimer);
  session = null;
  state.snapshot = null;
  closeOverlay();
  if (!shell) return;
  shell.hidden = true;
  document.getElementById('view-root')?.replaceChildren();
  document.getElementById('team-web-auth')?.remove();
  const gate = document.createElement('main');
  gate.id = 'team-web-auth';
  gate.className = 'ys-web-auth';
  gate.innerHTML = `<section class="card ys-web-auth-card">
    <div class="brand"><span class="brand-mark brand-mark--aurora">${icon('logo', 18)}</span><span class="brand-wordmark">YardShift</span></div>
    <h1>Team workspace</h1>
    <p>Sign in with your password. Your long recovery code can also open password setup or reset.</p>
    <form id="web-auth-form" class="ys-web-form">
      <label class="ys-web-field"><span>Sign-in method</span><select id="web-auth-mode" class="input">
        <option value="login">Password or recovery code</option>
        ${ready ? '<option value="recover">Recover workspace access</option>' : '<option value="owner">Set up team workspace</option>'}
      </select></label>
      <label class="ys-web-field" id="web-name-field" hidden><span>Your name</span><input id="web-name" class="input" maxlength="80"></label>
      <label class="ys-web-field" id="web-workspace-field" hidden><span>Workspace name</span><input id="web-workspace" class="input" maxlength="80"></label>
      <label class="ys-web-field"><span id="web-code-label">Password or recovery code</span><input id="web-code" type="password" class="input" maxlength="256" autocapitalize="off" spellcheck="false" autocomplete="current-password" required></label>
      <label class="ys-web-field"><span>Device label</span><input id="web-device" class="input" value="Browser" maxlength="80" required></label>
      <p class="field-hint" id="web-auth-error" role="status">${escapeHtml(error)}</p>
      <button class="btn btn-primary" type="submit">Continue</button>
    </form>
  </section>`;
  shell.before(gate);
  const form = gate.querySelector('form')!;
  const mode = gate.querySelector<HTMLSelectElement>('#web-auth-mode')!;
  if (!ready) mode.value = 'owner';
  const displayMode = () => {
    for (const field of ['name','workspace']) {
      const label = gate.querySelector<HTMLElement>('#web-' + field + '-field')!;
      label.hidden = mode.value !== 'owner';
      label.querySelector('input')!.required = !label.hidden;
    }
    gate.querySelector('#web-code-label')!.textContent = mode.value === 'login' ? 'Password or recovery code' : 'Server setup code';
  };
  mode.addEventListener('change', displayMode);
  displayMode();
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button')!;
    const notice = form.querySelector('#web-auth-error')!;
    const value = (id: string) => form.querySelector<HTMLInputElement>('#web-' + id)!.value;
    const path = mode.value === 'owner' ? 'enroll' : mode.value;
    const payload = { code: value('code'), device: value('device'), name: value('name'), workspace: value('workspace') };
    notice.textContent = '';
    button.disabled = true;
    try {
      if (path === 'login') {
        const result = await webRequest<WebSession | WebPasswordPrompt>(path, 'POST', payload);
        if ('ready' in result) showBoard(result);
        else showPasswordPrompt(form, result);
      } else {
        const result = await webRequest<WebPasswordPrompt>(path, 'POST', payload);
        showPasswordPrompt(form, result);
      }
    } catch (e) {
      notice.textContent = errText(e);
      button.disabled = false;
    }
  });
}

function showPasswordPrompt(form: HTMLFormElement, result: WebPasswordPrompt): void {
  form.innerHTML = `<p>${result.code ? `Save this recovery code privately. It can be reused until a team administrator disables or rotates it.` : `Choose your personal password for ${escapeHtml(result.member_name)}.`}</p>
    ${result.code ? codeBlock(result.code) : ''}
    <label class="ys-web-field"><span>${result.code ? 'Create password' : 'New password'}</span><input id="web-new-password" type="password" class="input" minlength="6" maxlength="256" autocomplete="new-password" required></label>
    <label class="ys-web-field"><span>Confirm password</span><input id="web-confirm-password" type="password" class="input" minlength="6" maxlength="256" autocomplete="new-password" required></label>
    <p class="field-hint" id="web-password-error" role="status"></p>
    <button class="btn btn-primary" type="button" id="web-set-password">Save password</button>`;
  if (result.code) bindCopy(form);
  form.querySelector('#web-set-password')?.addEventListener('click', async () => {
    const password = form.querySelector<HTMLInputElement>('#web-new-password')!.value;
    const confirm = form.querySelector<HTMLInputElement>('#web-confirm-password')!.value;
    const button = form.querySelector<HTMLButtonElement>('#web-set-password')!;
    const notice = form.querySelector('#web-password-error')!;
    notice.textContent = '';
    if (password !== confirm) { notice.textContent = 'Those passwords do not match.'; return; }
    if ([...password].length < 6) { notice.textContent = 'Use at least 6 characters.'; return; }
    const simple = ['000000', '123456', '111111', 'password', 'qwerty', '12345678'];
    if (simple.includes(password.toLowerCase()) || ([...password].length >= 6 && [...password].every(character => character === password[0]))) {
      notice.textContent = 'Choose a less predictable password.';
      return;
    }
    button.disabled = true;
    try { showBoard(await webRequest<WebSession>('password', 'POST', { password, confirm })); }
    catch (error) {
      notice.textContent = (error as { status?: number })?.status === 409
        ? 'Pick a different password. It cannot match an active recovery code or another account’s password.'
        : errText(error);
      button.disabled = false;
    }
  });
}

export async function bootTeamWeb(appShell: HTMLElement): Promise<void> {
  shell = appShell;
  shell.hidden = true;
  window.addEventListener('ys:web-session-ended', () => lock(true, 'Sign in again to continue.'));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
  try {
    const status = await webRequest<WebSession>('session');
    if (status.member) showBoard(status);
    else lock(status.ready);
  } catch {
    lock(true, 'YardShift server is not reachable yet. Reload to try again.');
  }
}

export function openBrowserTeam(): void {
  if (!session?.member) return;
  const owner = session.member.role === 'owner';
  const managesAccounts = canManageAccounts(session.member.role);
  mountOverlay(`<div class="modal-backdrop" data-close-overlay>
    <section class="modal ys-web-admin" role="dialog" aria-modal="true" aria-labelledby="web-team-title">
      <div class="modal-header"><h2 id="web-team-title">${managesAccounts ? 'Team admin' : 'Team workspace'}</h2>
      <button class="btn" type="button" id="web-team-close">Close</button></div>
      <div class="modal-body ys-web-form">
        <p>Signed in as <b>${escapeHtml(session.member.name)}</b> · ${roleLabel(session.member)}</p>
        ${managesAccounts ? `<form class="ys-web-form" id="web-add-account">
          <h3>Add a teammate</h3>
          <label class="ys-web-field"><span>Full name</span><input class="input" name="name" maxlength="80" required></label>
          <label class="ys-web-field"><span>Access</span><select class="input" name="role"><option value="dispatcher">Dispatcher</option>${owner ? '<option value="viewer">Read-only</option><option value="team_admin">Team Admin</option>' : ''}</select></label>
          <button type="submit" class="btn btn-primary">Generate access code</button>
        </form><div id="web-account-code" class="ys-web-form"></div><div id="web-account-list"></div>` : ''}
        <p class="field-hint" id="web-admin-message" role="status"></p>
        <details id="web-audit-details"><summary>Recent activity</summary><ol id="web-audit-list" class="ys-web-audit"></ol></details>
        ${owner ? '<button type="button" class="btn btn-danger" id="web-clear-audit" disabled>Delete selected activity (0)</button>' : ''}
        <button type="button" class="btn" id="web-logout">Sign out</button>
      </div>
    </section></div>`, (root) => {
    const message = root.querySelector('#web-admin-message')!;
    const report = (error: unknown) => { message.textContent = errText(error); };
    const list = root.querySelector('#web-account-list');
    const code = root.querySelector('#web-account-code');
    const showCode = (result: { code: string; member: WebMember }) => {
      if (!code) return;
      code.innerHTML = `<p>Share this recovery code privately with ${escapeHtml(result.member.name)} only. They use it to create or reset their password.</p>${codeBlock(result.code)}`;
      bindCopy(code);
    };
    const refreshAdmin = async () => {
      try {
        const audit = await webRequest<WebChange[]>('audit');
        const el = root.querySelector('#web-audit-list');
        if (el) {
          el.innerHTML = audit.map((entry) => `<li>${owner ? `<label class="ys-audit-select"><input type="checkbox" data-audit-id="${escapeHtml(entry.id)}" aria-label="Select activity entry"><span>` : ''}<b>${escapeHtml(entry.name)}</b> · ${escapeHtml(entry.device)} · ${escapeHtml(new Date(entry.timestamp).toLocaleString())}<br>${escapeHtml(entry.summary)}${owner ? '</span></label>' : ''}</li>`).join('');
          const clear = root.querySelector<HTMLButtonElement>('#web-clear-audit');
          if (clear) { clear.disabled = true; clear.textContent = 'Delete selected activity (0)'; }
        }
        if (list) {
          const members = await webRequest<WebAccountSummary[]>('admin');
          list.innerHTML = '<h3>Team access</h3>' + members.map(({member, has_password, recovery_enabled}) => `
            <div class="ys-web-account"><span><b>${escapeHtml(member.name)}</b> · ${roleLabel(member)} · ${has_password ? 'Password set' : 'Password setup pending'} · ${recovery_enabled ? 'Recovery code active' : 'Recovery code disabled'}</span>
              ${member.role === 'owner' ? '' : `<button class="btn btn-sm" type="button" data-rotate="${escapeHtml(member.id)}">${recovery_enabled ? 'Rotate recovery code' : 'Issue recovery code'}</button>`}
              ${member.role !== 'owner' && recovery_enabled ? `<button class="btn btn-sm" type="button" data-disable-recovery="${escapeHtml(member.id)}">Disable recovery</button>` : ''}
              ${member.role === 'owner' ? '' : `<button class="btn btn-sm" type="button" data-revoke="${escapeHtml(member.id)}">Revoke</button>`}
            </div>`).join('');
        }
      } catch (e) { report(e); }
    };
    root.querySelector('[data-close-overlay]')?.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) closeOverlay();
    });
    root.querySelector('#web-team-close')?.addEventListener('click', closeOverlay);
    root.querySelector('#web-logout')?.addEventListener('click', async () => {
      try { await webRequest('logout', 'POST'); lock(true); } catch (e) { report(e); }
    });
    root.querySelector('#web-audit-list')?.addEventListener('change', () => {
      const selected = root.querySelectorAll<HTMLInputElement>('#web-audit-list input[data-audit-id]:checked');
      const button = root.querySelector<HTMLButtonElement>('#web-clear-audit');
      if (button) { button.disabled = selected.length === 0; button.textContent = `Delete selected activity (${selected.length})`; }
    });
    root.querySelector<HTMLButtonElement>('#web-clear-audit')?.addEventListener('click', async (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      const ids = [...root.querySelectorAll<HTMLInputElement>('#web-audit-list input[data-audit-id]:checked')].map((input) => input.dataset.auditId!).filter(Boolean);
      if (!ids.length || !window.confirm(`Delete these ${ids.length} selected activity entries? Only these entries are removed; the board, fleet, team accounts, access codes, backups, and server security logs stay untouched.`)) return;
      button.disabled = true;
      message.textContent = '';
      try {
        await webRequest('audit', 'DELETE', { ids });
        await refreshAdmin();
        message.textContent = `Deleted ${ids.length} selected activity entr${ids.length === 1 ? 'y' : 'ies'}.`;
      } catch (e) { report(e); }
      finally {
        const selectedCount = root.querySelectorAll('#web-audit-list input[data-audit-id]:checked').length;
        button.disabled = selectedCount === 0;
        button.textContent = `Delete selected activity (${selectedCount})`;
      }
    });
    root.querySelector<HTMLFormElement>('#web-add-account')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      const button = form.querySelector('button')!;
      button.disabled = true;
      message.textContent = '';
      if (code) code.replaceChildren();
      try {
        showCode(await webRequest('admin', 'POST', Object.fromEntries(new FormData(form))));
        form.reset();
        await refreshAdmin();
      } catch (e) { report(e); }
      finally { button.disabled = false; }
    });
    list?.addEventListener('click', async (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-rotate],[data-revoke],[data-disable-recovery]');
      const id = button?.dataset.rotate ?? button?.dataset.revoke ?? button?.dataset.disableRecovery;
      if (!button || !id) return;
      const rotate = Boolean(button.dataset.rotate);
      const disableRecovery = Boolean(button.dataset.disableRecovery);
      if (!window.confirm(rotate ? 'Replace this recovery code? Existing password sessions stay signed in.' : disableRecovery ? 'Disable this recovery code? The account password remains active.' : 'Remove this teammate’s access on all devices?')) return;
      button.disabled = true;
      message.textContent = '';
      if (code) code.replaceChildren();
      try {
        if (rotate) showCode(await webRequest('admin/' + encodeURIComponent(id) + '/rotate', 'POST'));
        else if (disableRecovery) await webRequest('admin/' + encodeURIComponent(id) + '/recovery', 'DELETE');
        else {
          await webRequest('admin/' + encodeURIComponent(id), 'DELETE');
          if (code) code.innerHTML = '';
        }
        await refreshAdmin();
      } catch (e) { report(e); }
      finally { button.disabled = false; }
    });
    void refreshAdmin();
  });
}
