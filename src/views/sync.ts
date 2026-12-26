// Desktop ↔ Android QR Pairing & Live Sync view.

import { decodeQrFromImageFile, renderQrSvg } from '../components/modals';
import { icon } from '../icons';
import {
  doCreatePairingOffer,
  doPairDevice,
  doStartSyncServer,
  doStopSyncServer,
  doSyncNow,
  doUnpairDevice,
  escapeHtml,
  formatRelativeTime,
  showToast,
  state,
} from '../state/store';

export function renderSyncView(container: HTMLElement): void {
  const s = state.syncStatus;
  const offer = state.pairingOffer;
  const offerJson = offer ? JSON.stringify(offer) : '';

  container.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;">
      <div>
        <h1 style="margin:0;font-size:24px;font-weight:700;letter-spacing:-0.02em;">Sync &amp; phone remote</h1>
        <p style="margin:4px 0 0;font-size:13px;color:var(--text-muted);">
          Pair YardShift desktop and Android directly over your local Wi-Fi or Tailscale network.
        </p>
      </div>
      <div class="toolbar">
        <button type="button" class="btn btn-primary" id="btn-sync-now"${!s || s.peers.length === 0 ? ' disabled' : ''}>
          ${icon('sync', 15)}
          <span>Sync now</span>
        </button>
      </div>
    </div>

    <div class="cards-grid">
      <section class="card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
          <div>
            <h2 class="card-title">Local sync server</h2>
            <p class="card-desc">Signed, encrypted peer-to-peer sync with no cloud server.</p>
          </div>
          <span class="badge ${s?.running ? 'badge-mint' : 'badge-neutral'}">
            ${icon('wifi', 12)} ${s?.running ? 'Running' : 'Stopped'}
          </span>
        </div>

        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;padding:12px;border-radius:var(--r-card);background:var(--bg);border:1px solid var(--border);font-size:13px;">
          <div>
            <div style="font-size:11px;color:var(--text-muted);">Device name</div>
            <div style="font-weight:600;">${escapeHtml(s?.device_name ?? 'This device')}</div>
          </div>
          <div>
            <div style="font-size:11px;color:var(--text-muted);">Last synced</div>
            <div class="tabular">${escapeHtml(formatRelativeTime(s?.last_synced_at))}</div>
          </div>
          <div style="grid-column:span 2;">
            <div style="font-size:11px;color:var(--text-muted);">Endpoint URL</div>
            <div class="mono" style="font-size:12px;word-break:break-all;">${escapeHtml(s?.endpoint_url ?? 'Not started')}</div>
          </div>
          ${
            s?.tailscale_ip
              ? `<div style="grid-column:span 2;">
                  <div style="font-size:11px;color:var(--text-muted);">Tailscale hint</div>
                  <div class="mono" style="font-size:12px;color:var(--mint);">${escapeHtml(s.tailscale_ip)}</div>
                </div>`
              : ''
          }
        </div>

        ${
          s?.last_error
            ? `<p style="margin:0;font-size:12px;color:var(--danger);">${escapeHtml(s.last_error)}</p>`
            : ''
        }

        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${
            s?.running
              ? `<button type="button" class="btn" id="btn-sync-stop">Stop server</button>`
              : `<button type="button" class="btn btn-primary" id="btn-sync-start">${icon('wifi', 14)} Start server</button>`
          }
          <button type="button" class="btn" id="btn-generate-qr">${icon('phone', 14)} Create QR offer</button>
        </div>

        <p class="field-hint" style="margin:0;display:flex;align-items:center;gap:6px;">
          ${icon('backup', 13)} A local backup is automatically created before every sync merge.
        </p>
      </section>

      <section class="card">
        <div>
          <h2 class="card-title">QR pairing offer</h2>
          <p class="card-desc">Scan this code from your other device to exchange signed keys.</p>
        </div>

        ${
          offer
            ? `
          <div style="display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center;">
            <div class="qr-box">${renderQrSvg(offerJson, 4)}</div>
            <div class="mono" style="font-size:24px;font-weight:700;letter-spacing:0.18em;color:var(--accent);">
              ${escapeHtml(offer.confirm_code_6digit)}
            </div>
            <p class="field-hint" style="margin:0;">
              Confirm code matches on both devices before finishing pairing.
            </p>
            <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;">
              <button type="button" class="btn btn-sm" id="btn-copy-offer">${icon('copy', 13)} Copy offer JSON</button>
              <button type="button" class="btn btn-ghost btn-sm" id="btn-refresh-offer">${icon('refresh', 13)} Regenerate</button>
            </div>
          </div>`
            : `
          <div class="empty-state" style="padding:28px 16px;">
            <div class="empty-icon">${icon('phone', 20)}</div>
            <p class="empty-desc">Generate a one-time QR code to pair your Android phone or another desktop.</p>
            <button type="button" class="btn btn-primary btn-sm" id="btn-generate-qr-empty">Generate QR code</button>
          </div>`
        }
      </section>

      <section class="card">
        <div>
          <h2 class="card-title">Pair a device</h2>
          <p class="card-desc">Upload a QR screenshot or paste a pairing offer JSON from another YardShift instance.</p>
        </div>
        <form id="pair-device-form" style="display:flex;flex-direction:column;gap:12px;">
          <label class="field">
            <span class="field-label">Device name (optional)</span>
            <input class="input" name="device_name" type="text" placeholder="e.g. Dispatch phone" />
          </label>
          <label class="field">
            <span class="field-label">Pairing offer JSON</span>
            <textarea class="textarea" name="qr_json" rows="4" placeholder='{"version":1,"device_id":"..."}'></textarea>
          </label>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <label class="btn btn-sm" style="cursor:pointer;">
              ${icon('upload', 14)} Scan QR image
              <input type="file" accept="image/*" id="sync-qr-file" class="sr-only" />
            </label>
            <button type="submit" class="btn btn-primary btn-sm">${icon('check', 14)} Pair device</button>
          </div>
        </form>
      </section>

      <section class="card">
        <div style="display:flex;align-items:center;justify-content:space-between;">
          <div>
            <h2 class="card-title">Paired devices</h2>
            <p class="card-desc">${s?.peers.length ?? 0} connected peer${(s?.peers.length ?? 0) === 1 ? '' : 's'}</p>
          </div>
        </div>
        ${
          !s || s.peers.length === 0
            ? `<div class="empty-state" style="padding:24px 16px;">
                 <p class="empty-desc">No devices paired yet. Create a QR offer on one device and scan it on the other.</p>
               </div>`
            : `<div style="display:flex;flex-direction:column;gap:8px;">
                ${s.peers
                  .map(
                    (peer) => `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px;border-radius:var(--r-card);background:var(--bg);border:1px solid var(--border);flex-wrap:wrap;">
                    <div style="min-width:0;">
                      <div style="font-weight:600;font-size:13px;">${escapeHtml(peer.name || peer.device_id)}</div>
                      <div class="mono" style="font-size:11px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;">${escapeHtml(peer.endpoint_url)}</div>
                      <div style="font-size:11px;color:var(--text-muted);">Last synced: ${escapeHtml(formatRelativeTime(peer.last_synced_at))}</div>
                    </div>
                    <div style="display:flex;gap:6px;">
                      <button type="button" class="btn btn-sm" data-sync-peer="${escapeHtml(peer.device_id)}">${icon('sync', 13)} Sync</button>
                      <button type="button" class="btn btn-danger btn-sm" data-unpair-peer="${escapeHtml(peer.device_id)}">Unpair</button>
                    </div>
                  </div>`
                  )
                  .join('')}
              </div>`
        }
      </section>
    </div>
  `;

  container.querySelector('#btn-sync-start')?.addEventListener('click', () => void doStartSyncServer());
  container.querySelector('#btn-sync-stop')?.addEventListener('click', () => void doStopSyncServer());
  container.querySelector('#btn-sync-now')?.addEventListener('click', () => void doSyncNow());
  container.querySelector('#btn-generate-qr')?.addEventListener('click', () => void doCreatePairingOffer());
  container.querySelector('#btn-generate-qr-empty')?.addEventListener('click', () => void doCreatePairingOffer());
  container.querySelector('#btn-refresh-offer')?.addEventListener('click', () => void doCreatePairingOffer());

  container.querySelector('#btn-copy-offer')?.addEventListener('click', async () => {
    if (!offerJson) return;
    try {
      await navigator.clipboard.writeText(offerJson);
      showToast('Pairing offer copied', 'accent');
    } catch {
      showToast('Could not copy to clipboard', 'danger');
    }
  });

  const pairForm = container.querySelector('#pair-device-form') as HTMLFormElement;
  const qrTextarea = pairForm.querySelector('textarea[name="qr_json"]') as HTMLTextAreaElement;

  container.querySelector('#sync-qr-file')?.addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const decoded = await decodeQrFromImageFile(file);
    if (!decoded) {
      showToast('No QR code detected in image', 'danger');
      return;
    }
    qrTextarea.value = decoded;
    showToast('QR code decoded — review and click Pair device', 'accent');
  });

  pairForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(pairForm);
    const json = String(fd.get('qr_json') ?? '').trim();
    const name = String(fd.get('device_name') ?? '').trim() || undefined;
    if (!json) {
      qrTextarea.focus();
      return;
    }
    const ok = await doPairDevice(json, name);
    if (ok) pairForm.reset();
  });

  container.querySelectorAll('[data-sync-peer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void doSyncNow((btn as HTMLElement).dataset.syncPeer);
    });
  });

  container.querySelectorAll('[data-unpair-peer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = (btn as HTMLElement).dataset.unpairPeer!;
      void doUnpairDevice(id);
    });
  });
}
