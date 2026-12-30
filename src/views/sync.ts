// Connect devices by QR code and keep paired devices in sync.

import { encodeCompactPairingOffer } from '../api';
import { decodeQrFromImageFile, renderQrSvg } from '../components/modals';
import { icon } from '../icons';
import jsQR from 'jsqr';
import {
  doCreatePairingOffer,
  doLoadSyncStatus,
  doPairDevice,
  doStartSyncServer,
  doSyncNow,
  doUnpairDevice,
  escapeHtml,
  formatRelativeTime,
  showToast,
  state,
} from '../state/store';

let showQr = false;
let scanning = false;
let stream: MediaStream | null = null;
let scanTimer: number | null = null;
let busy = false;
let pollTimer: number | null = null;
let peerListenerAdded = false;

function stopPoll(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPoll(container: HTMLElement): void {
  if (pollTimer !== null) return;
  const startCount = state.syncStatus?.peers.length ?? 0;
  pollTimer = window.setInterval(() => {
    if (!showQr || !container.isConnected || state.view !== 'sync') {
      stopPoll();
      return;
    }
    void doLoadSyncStatus().then(() => {
      if ((state.syncStatus?.peers.length ?? 0) > startCount) {
        showQr = false;
        stopPoll();
        rerender();
      }
    });
  }, 2000);
}

function stopCamera(): void {
  scanning = false;
  if (scanTimer !== null) {
    window.clearTimeout(scanTimer);
    scanTimer = null;
  }
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
}

function rerender(): void {
  window.dispatchEvent(new CustomEvent('ys:render'));
}

async function generate(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    if (state.syncStatus && !state.syncStatus.running) await doStartSyncServer();
    const offer = await doCreatePairingOffer();
    showQr = Boolean(offer);
  } finally {
    busy = false;
    rerender();
  }
}

async function handleDecoded(decoded: string): Promise<void> {
  stopCamera();
  const ok = await doPairDevice(decoded);
  if (ok) showQr = false;
  rerender();
}

function scanLoop(container: HTMLElement): void {
  const video = document.getElementById('sync-video') as HTMLVideoElement | null;
  if (!scanning || !video || !video.isConnected) {
    stopCamera();
    return;
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const tick = (): void => {
    const v = document.getElementById('sync-video') as HTMLVideoElement | null;
    if (!scanning || !v || !container.isConnected) {
      stopCamera();
      return;
    }
    if (ctx && v.readyState >= 2 && v.videoWidth > 0) {
      const scale = Math.min(1, 640 / v.videoWidth);
      canvas.width = Math.round(v.videoWidth * scale);
      canvas.height = Math.round(v.videoHeight * scale);
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(img.data, img.width, img.height);
      if (code?.data) {
        void handleDecoded(code.data);
        return;
      }
    }
    scanTimer = window.setTimeout(tick, 120);
  };
  tick();
}

async function startScan(): Promise<void> {
  stopCamera();
  showQr = false;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    scanning = true;
  } catch {
    stream = null;
    scanning = false;
    showToast('Camera not available. Choose a QR image instead.', 'default');
  }
  rerender();
}

async function pairFromFile(file: File): Promise<void> {
  const decoded = await decodeQrFromImageFile(file).catch(() => null);
  if (!decoded) {
    showToast('No QR code found in that image', 'danger');
    return;
  }
  await handleDecoded(decoded);
}

export function renderSyncView(container: HTMLElement): void {
  if (!peerListenerAdded) {
    peerListenerAdded = true;
    window.addEventListener('ys:peer-paired', () => {
      showQr = false;
      stopPoll();
      rerender();
    });
  }
  const s = state.syncStatus;
  const offer = state.pairingOffer;
  const peers = s?.peers ?? [];
  const qrVisible = showQr && Boolean(offer);

  container.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;">
      <div>
        <h1 style="margin:0;font-size:24px;font-weight:700;letter-spacing:-0.02em;">Sync</h1>
        <p style="margin:4px 0 0;font-size:13px;color:var(--text-muted);">Connect another device to share your board over local network.</p>
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span class="badge ${s?.running ? 'badge-mint' : 'badge-neutral'}">
          <span style="width:6px;height:6px;border-radius:50%;background:currentColor;display:inline-block;" aria-hidden="true"></span>
          <span>${s?.running ? 'Sync ready' : 'Standby'}</span>
        </span>
        <span class="badge badge-neutral tabular">${peers.length} paired</span>
        ${
          peers.length > 0
            ? `<button type="button" class="btn btn-primary" id="btn-sync-now">${icon('sync', 15)}<span>Sync now</span></button>`
            : ''
        }
      </div>
    </div>

    <div class="cards-grid">
      <section class="card au-spot is-entering" style="animation-delay:0ms;">
        <div>
          <h2 class="card-title">Connect a device</h2>
          <p class="card-desc">Show a QR code here, or scan the one on your other device.</p>
        </div>
        ${
          scanning
            ? `<div class="scan-view">
                 <video id="sync-video" class="scan-video" playsinline muted autoplay></video>
                 <p class="field-hint" style="margin:0;">Point the camera at the QR code.</p>
                 <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;">
                   <button type="button" class="btn" id="btn-scan-cancel">Cancel</button>
                 </div>
               </div>`
            : qrVisible
              ? `<div style="display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center;">
                   <div class="qr-box">${renderQrSvg(encodeCompactPairingOffer(offer!))}</div>
                   <p class="field-hint" style="margin:0;">Scan this QR code from YardShift on your other device.</p>
                   <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;">
                     <button type="button" class="btn btn-ghost btn-sm" id="btn-regenerate">${icon('refresh', 13)} Regenerate</button>
                     <button type="button" class="btn btn-ghost btn-sm" id="btn-hide-qr">Done</button>
                   </div>
                 </div>`
              : `<div style="display:flex;gap:8px;flex-wrap:wrap;">
                   <button type="button" class="btn btn-primary" id="btn-generate-qr"${busy ? ' disabled' : ''}>${icon('phone', 15)} Generate QR code</button>
                   <button type="button" class="btn" id="btn-scan-qr">Scan QR code</button>
                 </div>
                 <label class="btn btn-ghost btn-sm" style="cursor:pointer;margin:0;align-self:flex-start;text-decoration:none;">
                   ${icon('upload', 13)}
                   <span>Choose QR image instead</span>
                   <input type="file" accept="image/*" id="sync-qr-file" class="sr-only" />
                 </label>`
        }
        ${s?.last_error ? `<p style="margin:0;font-size:12px;color:var(--danger);">${escapeHtml(s.last_error)}</p>` : ''}
      </section>

      <section class="card au-spot is-entering" style="animation-delay:45ms;">
        <div>
          <h2 class="card-title">Paired devices</h2>
          <p class="card-desc tabular">${peers.length} paired device${peers.length === 1 ? '' : 's'}</p>
        </div>
        ${
          peers.length === 0
            ? `<p class="field-hint" style="margin:0;">No devices yet. Generate a QR code and scan it on the other device.</p>`
            : `<div style="display:flex;flex-direction:column;gap:8px;">
                ${peers
                  .map(
                    (peer) => `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px;border-radius:var(--r-card);background:var(--bg);border:1px solid var(--border);flex-wrap:wrap;">
                    <div style="min-width:0;">
                      <div style="font-weight:600;font-size:13px;">${escapeHtml(peer.name || 'Unnamed device')}</div>
                      <div class="tabular" style="font-size:12px;color:var(--text-muted);">Last synced ${escapeHtml(formatRelativeTime(peer.last_synced_at))}</div>
                    </div>
                    <div style="display:flex;gap:8px;">
                      <button type="button" class="btn btn-sm" data-sync-peer="${escapeHtml(peer.device_id)}">${icon('sync', 13)} Sync now</button>
                      <button type="button" class="btn btn-ghost btn-sm" data-unpair-peer="${escapeHtml(peer.device_id)}">Remove</button>
                    </div>
                  </div>`
                  )
                  .join('')}
              </div>`
        }
      </section>
    </div>
  `;

  if (scanning && stream) {
    const video = container.querySelector('#sync-video') as HTMLVideoElement | null;
    if (video) {
      video.srcObject = stream;
      void video.play().catch(() => undefined);
      if (scanTimer === null) scanLoop(container);
    }
  } else if (stream) {
    stopCamera();
  }

  if (qrVisible) startPoll(container);
  else stopPoll();

  container.querySelector('#btn-sync-now')?.addEventListener('click', () => void doSyncNow());
  container.querySelector('#btn-generate-qr')?.addEventListener('click', () => void generate());
  container.querySelector('#btn-regenerate')?.addEventListener('click', () => void generate());
  container.querySelector('#btn-hide-qr')?.addEventListener('click', () => {
    showQr = false;
    rerender();
  });
  container.querySelector('#btn-scan-qr')?.addEventListener('click', () => void startScan());
  container.querySelector('#btn-scan-cancel')?.addEventListener('click', () => {
    stopCamera();
    rerender();
  });
  container.querySelector('#sync-qr-file')?.addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (file) void pairFromFile(file);
  });
  container.querySelectorAll('[data-sync-peer]').forEach((btn) => {
    btn.addEventListener('click', () => void doSyncNow((btn as HTMLElement).dataset.syncPeer));
  });
  container.querySelectorAll('[data-unpair-peer]').forEach((btn) => {
    btn.addEventListener('click', () => void doUnpairDevice((btn as HTMLElement).dataset.unpairPeer!));
  });
}
