// Fixed transparent FX overlay canvas for drag pills, sparks, edge-scroll badges,
// and parabolic return flights with stepped pixel trails.

import type { DragPillState, Point2D, RectBox } from '../types';

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  age: number;
  life: number;
  color: string;
}

interface ReturnFlight {
  from: Point2D;
  to: Point2D;
  label: string;
  age: number;
  duration: number;
}

interface EdgeScrollBadge {
  dir: 'up' | 'down';
  rect: RectBox;
}

export class FxOverlay {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private ownsCanvas: boolean;
  private rafId: number | null = null;
  private lastTs = 0;
  private elapsed = 0;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private reducedMotion = false;
  private destroyed = false;

  private sparks: Spark[] = [];
  private flights: ReturnFlight[] = [];
  private dragPill: DragPillState | null = null;
  private edgeBadge: EdgeScrollBadge | null = null;

  private readonly onResize = (): void => {
    this.resize();
  };

  constructor(canvas?: HTMLCanvasElement, options?: { reducedMotion?: boolean }) {
    if (canvas) {
      this.canvas = canvas;
      this.ownsCanvas = false;
    } else {
      const el = document.createElement('canvas');
      el.className = 'ys-fx-overlay';
      el.setAttribute('aria-hidden', 'true');
      el.style.position = 'fixed';
      el.style.inset = '0';
      el.style.width = '100%';
      el.style.height = '100%';
      el.style.pointerEvents = 'none';
      el.style.zIndex = '9000';
      document.body.appendChild(el);
      this.canvas = el;
      this.ownsCanvas = true;
    }

    const ctx = this.canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not acquire 2D context for FxOverlay');
    }
    this.ctx = ctx;
    this.reducedMotion = Boolean(options?.reducedMotion);
    this.resize();
    window.addEventListener('resize', this.onResize, { passive: true });
  }

  public setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    if (reduced) {
      this.sparks = [];
      this.flights = [];
    }
    this.ensureLoop();
  }

  public spawnSparks(x: number, y: number, count = 14): void {
    if (this.reducedMotion || this.destroyed) return;
    const palette = ['#ffb438', '#ffc55c', '#eef2ff'];
    const total = Math.max(4, Math.min(40, Math.round(count)));
    for (let i = 0; i < total; i++) {
      const angle = (Math.PI * 2 * i) / total + (Math.random() - 0.5) * 0.65;
      const speed = 70 + Math.random() * 145;
      this.sparks.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 45,
        size: 3 + Math.random() * 4,
        age: 0,
        life: 0.42 + Math.random() * 0.28,
        color: palette[i % palette.length],
      });
    }
    this.ensureLoop();
  }

  public launchReturnFlight(from: Point2D, to: Point2D, label: string): void {
    if (this.reducedMotion || this.destroyed) return;
    this.flights.push({
      from: { x: from.x, y: from.y },
      to: { x: to.x, y: to.y },
      label,
      age: 0,
      duration: 0.68,
    });
    this.ensureLoop();
  }

  public setDragPill(state: DragPillState | null): void {
    this.dragPill = state ? { ...state } : null;
    this.ensureLoop();
  }

  public setEdgeScrollBadge(dir: 'up' | 'down' | null, rect?: RectBox | null): void {
    if (!dir || !rect) {
      this.edgeBadge = null;
    } else {
      this.edgeBadge = { dir, rect: { ...rect } };
    }
    this.ensureLoop();
  }

  public resize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = w;
    this.height = h;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    window.removeEventListener('resize', this.onResize);
    if (this.ownsCanvas && this.canvas.parentNode) {
      this.canvas.parentNode.removeChild(this.canvas);
    }
  }

  private hasActiveWork(): boolean {
    return (
      this.sparks.length > 0 ||
      this.flights.length > 0 ||
      this.dragPill !== null ||
      this.edgeBadge !== null
    );
  }

  private ensureLoop(): void {
    if (this.destroyed) return;
    if (!this.hasActiveWork()) {
      this.clear();
      return;
    }
    if (this.reducedMotion) {
      this.render(0);
      return;
    }
    if (this.rafId !== null) return;
    this.lastTs = performance.now();
    const tick = (now: number): void => {
      if (this.destroyed) {
        this.rafId = null;
        return;
      }
      const dt = Math.min(0.05, Math.max(0, (now - this.lastTs) / 1000));
      this.lastTs = now;
      this.elapsed += dt;
      this.update(dt);
      this.render(this.elapsed);
      if (this.hasActiveWork() && !this.reducedMotion) {
        this.rafId = requestAnimationFrame(tick);
      } else {
        this.rafId = null;
        if (!this.hasActiveWork()) {
          this.clear();
        }
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private update(dt: number): void {
    // Update sparks
    for (let i = this.sparks.length - 1; i >= 0; i--) {
      const s = this.sparks[i];
      s.age += dt;
      if (s.age >= s.life) {
        this.sparks.splice(i, 1);
        continue;
      }
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.vy += 260 * dt;
    }

    // Update return flights
    for (let i = this.flights.length - 1; i >= 0; i--) {
      const f = this.flights[i];
      f.age += dt;
      if (f.age >= f.duration) {
        this.flights.splice(i, 1);
      }
    }
  }

  private clear(): void {
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.clearRect(0, 0, this.width, this.height);
  }

  private render(t: number): void {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    // 1. Parabolic return flights with stepped pixel trail
    for (const f of this.flights) {
      const u = Math.min(1, f.age / f.duration);
      for (let step = 10; step >= 0; step--) {
        const lag = Math.max(0, Math.min(1, u - step * 0.016));
        const ease = 1 - Math.pow(1 - lag, 3);
        const x = f.from.x + (f.to.x - f.from.x) * ease;
        const y = f.from.y + (f.to.y - f.from.y) * ease - Math.sin(lag * Math.PI) * 92;
        const alpha = (1 - Math.pow(u, 4)) * (1 - step / 11);
        if (alpha <= 0.01) continue;

        ctx.save();
        ctx.globalAlpha = alpha;
        if (step > 0) {
          ctx.fillStyle = step % 2 === 0 ? '#ffb438' : '#eef2ff';
          ctx.fillRect(x - 3.5, y - 3.5, 7, 7);
        } else {
          ctx.translate(x, y);
          ctx.rotate((-13 * Math.sin(lag * Math.PI) * Math.PI) / 180);
          const pillW = Math.max(122, Math.min(200, f.label.length * 10 + 42));
          ctx.fillStyle = '#ffb438';
          roundRect(ctx, -pillW / 2, -18, pillW, 36, 12);
          ctx.fill();
          ctx.fillStyle = '#151924';
          ctx.font = '700 13px ui-monospace, SFMono-Regular, Menlo, monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(f.label, 0, 0.5);
        }
        ctx.restore();
      }
    }

    // 2. Square Overpass sparks
    for (const s of this.sparks) {
      const p = s.age / s.life;
      const sz = s.size * (1 - p);
      if (sz <= 0.5) continue;
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - p);
      ctx.fillStyle = s.color;
      ctx.fillRect(s.x - sz / 2, s.y - sz / 2, sz, sz);
      ctx.restore();
    }

    // 3. Edge-scroll badge
    if (this.edgeBadge) {
      const { dir, rect } = this.edgeBadge;
      const cx = rect.left + rect.width / 2;
      const cy = dir === 'up' ? rect.top + 22 : rect.top + rect.height - 22;
      ctx.save();
      ctx.fillStyle = '#ffb438';
      roundRect(ctx, cx - 64, cy - 15, 128, 30, 15);
      ctx.fill();
      ctx.fillStyle = '#151924';
      ctx.font = '600 12px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(dir === 'up' ? '↑  Scrolling up' : '↓  Scrolling down', cx, cy + 0.5);
      ctx.restore();
    }

    // 4. Tilted glowing drag pill with subtle trailing pixels
    if (this.dragPill) {
      const { x, y, label, valid = true } = this.dragPill;
      const px = Math.max(88, Math.min(this.width - 88, x));
      const py = Math.max(28, Math.min(this.height - 28, y - 34));

      if (!this.reducedMotion) {
        for (let q = 0; q < 9; q++) {
          const z = (q * 0.19 + t * 1.4) % 1;
          const sz = 6 * (1 - z);
          ctx.save();
          ctx.globalAlpha = (1 - z) * 0.72;
          ctx.fillStyle = q % 2 === 0 ? '#ffb438' : '#eef2ff';
          ctx.fillRect(x + Math.sin(q * 42) * 58 * z - sz / 2, y - z * 68 - sz / 2, sz, sz);
          ctx.restore();
        }
      }

      // Soft glow beneath the pill
      const glow = ctx.createRadialGradient(px, py, 10, px, py, 96);
      glow.addColorStop(
        0,
        valid ? 'rgba(255, 180, 56, 0.28)' : 'rgba(248, 113, 113, 0.28)'
      );
      glow.addColorStop(1, 'rgba(255, 180, 56, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(px - 96, py - 96, 192, 192);

      const angleDeg = this.reducedMotion ? -3 : -4 + Math.sin(t * 5) * 1.8;
      const pillW = Math.max(146, Math.min(240, label.length * 9.5 + 48));
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate((angleDeg * Math.PI) / 180);

      // Shadow
      ctx.fillStyle = 'rgba(5, 8, 15, 0.55)';
      roundRect(ctx, -pillW / 2 + 2, -18 + 5, pillW, 42, 12);
      ctx.fill();

      // Pill body
      ctx.fillStyle = valid ? '#ffb438' : '#f87171';
      roundRect(ctx, -pillW / 2, -21, pillW, 42, 12);
      ctx.fill();

      // Text
      ctx.fillStyle = '#0f1420';
      ctx.font = '700 14px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 0, 0.5);
      ctx.restore();
    }
  }
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}
