// Overpass Canyon Header — 60fps Canvas parallax sunset with driving YARD truck.
// Adapted from the YardShift motion study (strictly decorative, zero real data).

export class CanyonScene {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private rafId: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private reducedMotion = false;
  private lastTs = 0;
  private elapsed = 0;
  private width = 1036;
  private height = 196;
  private dpr = 1;
  private targetMx = 0.65;
  private mx = 0.65;
  private destroyed = false;

  private readonly onPointerMove = (e: PointerEvent): void => {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0) return;
    const norm = (e.clientX - rect.left) / rect.width;
    this.targetMx = Math.max(0, Math.min(1, norm));
  };

  constructor(canvas: HTMLCanvasElement, options?: { reducedMotion?: boolean }) {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not acquire 2D context for CanyonScene');
    }
    this.canvas = canvas;
    this.ctx = ctx;
    this.reducedMotion = Boolean(options?.reducedMotion);

    this.resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(canvas);
    }
    window.addEventListener('pointermove', this.onPointerMove, { passive: true });
    this.render();
    if (!this.reducedMotion) {
      this.start();
    }
  }

  public setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    if (reduced) {
      this.stop();
      this.mx = 0.65;
      this.render();
    } else if (!this.destroyed) {
      this.start();
    }
  }

  public resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(300, Math.round(rect.width || this.canvas.clientWidth || 1036));
    const h = Math.max(120, Math.round(rect.height || this.canvas.clientHeight || 196));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.width = w;
    this.height = h;
    this.dpr = dpr;

    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    if (this.reducedMotion) {
      this.render();
    }
  }

  public start(): void {
    if (this.rafId !== null || this.destroyed || this.reducedMotion) return;
    this.lastTs = performance.now();
    const tick = (now: number): void => {
      if (this.destroyed || this.reducedMotion) {
        this.rafId = null;
        return;
      }
      const dt = Math.min(0.05, Math.max(0, (now - this.lastTs) / 1000));
      this.lastTs = now;
      this.elapsed += dt;
      // Smoothly ease mouse parallax
      this.mx += (this.targetMx - this.mx) * Math.min(1, dt * 6);
      this.render();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  public stop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  public destroy(): void {
    this.destroyed = true;
    this.stop();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    window.removeEventListener('pointermove', this.onPointerMove);
  }

  private render(): void {
    const ctx = this.ctx;
    const W = this.width;
    const H = this.height;
    const t = this.elapsed;

    // Scale virtual scene height to 196px reference while filling width naturally
    const sy = H / 196;
    const vw = W / sy;
    const off = (this.mx - 0.5) * 32;

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.scale(sy, sy);

    // 1. Sunset sky gradient
    const sky = ctx.createLinearGradient(0, 0, 0, 158);
    sky.addColorStop(0, '#342c69');
    sky.addColorStop(0.36, '#9b5892');
    sky.addColorStop(0.72, '#ff9973');
    sky.addColorStop(1, '#fedc89');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, vw, 196);

    // 2. Twinkling stars
    const starSpan = Math.max(1040, vw + 40);
    ctx.fillStyle = 'rgba(255, 245, 207, 0.72)';
    for (let i = 0; i < 50; i++) {
      const sx = ((i * 117 - t * 4) % starSpan + starSpan) % starSpan;
      const py = (i * i) % 84;
      const twinkle = Math.sin(t * 1.7 + i);
      if (twinkle > -0.5) {
        const alpha = 0.35 + 0.45 * Math.max(0, twinkle);
        ctx.fillStyle = `rgba(255, 245, 207, ${alpha.toFixed(2)})`;
        ctx.fillRect(sx, py, 2, 2);
      }
    }

    // 3. Radial sun glow & pixel sun square
    const sunX = vw * 0.79 - off * 0.7;
    const sunY = 62;
    const sunGlow = ctx.createRadialGradient(sunX, sunY, 4, sunX, sunY, 128);
    sunGlow.addColorStop(0, 'rgba(255, 174, 98, 0.87)');
    sunGlow.addColorStop(0.55, 'rgba(255, 174, 98, 0.25)');
    sunGlow.addColorStop(1, 'rgba(255, 174, 98, 0)');
    ctx.fillStyle = sunGlow;
    ctx.fillRect(sunX - 128, sunY - 128, 256, 256);

    ctx.fillStyle = '#ffde91';
    roundRect(ctx, sunX - 32, 28, 64, 64, 4);
    ctx.fill();

    // 4. Stepped pixel canyon mesas (4 parallax layers)
    const layers = ['#a95b76', '#743e6c', '#442952', '#242239'];
    for (let j = 0; j < layers.length; j++) {
      ctx.fillStyle = layers[j];
      const speed = 4 + 10 * j;
      for (let x = -25; x < vw + 26; x += 13) {
        const xx = x + ((t * speed + off * (j + 1)) % 416 + 416) % 416;
        const z = ((xx % 416) / 416) * Math.PI * 2;
        const h =
          Math.floor((85 + j * 22 + (21 - j * 3) * Math.sin(z) + 9 * Math.sin(z * 3 + j)) / 7) * 7;
        ctx.fillRect(x, h, 14, 196 - h);
      }
    }

    // 5. Stepped pine trees along the ridge
    const treeSpan = Math.max(1200, vw + 160);
    const truckClearStart = vw * 0.47;
    const truckClearEnd = vw * 0.9;
    for (let i = 0; i < 16; i++) {
      const tx = (((i * 167 - t * 76 - off * 2) % treeSpan) + treeSpan) % treeSpan - 40;
      let th = 20 + ((i * 27) % 66);
      if (tx > truckClearStart && tx < truckClearEnd) {
        const edge = Math.min(tx - truckClearStart, truckClearEnd - tx);
        th *= Math.max(0, 1 - edge / 65);
      }
      if (th < 8) continue;
      ctx.fillStyle = '#181c34';
      ctx.fillRect(tx, 160 - th, 6, th);
      ctx.fillStyle = '#20203a';
      for (let k = 0; k < 4; k++) {
        ctx.fillRect(tx - 3 - k * 4, 153 - th + k * 11, 12 + k * 8, 14);
      }
    }

    // 6. Highway deck & scrolling lane dashes
    ctx.fillStyle = '#16182c';
    ctx.fillRect(0, 153, vw + 4, 43);
    ctx.fillStyle = '#56425f';
    ctx.fillRect(0, 155, vw + 4, 2);

    // Tile by viewport width so the road never runs out on wide displays.
    ctx.fillStyle = '#997982';
    for (let x = -((t * 156) % 86); x < vw; x += 86) {
      ctx.fillRect(x, 182, 45, 3);
    }
    // Near reflectors move faster than the lane paint.
    for (let x = -((t * 236 + off + 178) % 178); x < vw; x += 178) {
      ctx.fillStyle = '#59415e';
      ctx.fillRect(x, 191, 26, 5);
      ctx.fillStyle = '#ffae60';
      ctx.fillRect(x + 2, 191, 8, 3);
    }

    // 7. Driving YARD truck (subtle bob + headlight beam + spinning wheel spokes)
    const truckScale = vw < 520 ? 1.1 : 1.42;
    const truckWidth = 155 * truckScale;
    const maxTruckX = Math.max(20, vw - truckWidth - 16);
    const truckBaseX = vw * 0.62;
    const truckX = Math.min(maxTruckX, Math.max(20, truckBaseX + Math.sin(t * 0.72) * 38 + off * 1.4));
    const truckY = 100 + (1.42 - truckScale) * 50 + Math.sin(t * 5) * 1.1;
    drawYardTruck(ctx, truckX, truckY, truckScale, '#ffb438', t);

    // 8. Left readability scrim so headline & date pill stay crisp
    const scrimWidth = Math.min(vw * 0.72, 680);
    const scrim = ctx.createLinearGradient(0, 0, scrimWidth, 0);
    scrim.addColorStop(0, 'rgba(20, 23, 40, 0.96)');
    scrim.addColorStop(0.55, 'rgba(33, 27, 53, 0.68)');
    scrim.addColorStop(1, 'rgba(21, 26, 51, 0)');
    ctx.fillStyle = scrim;
    ctx.fillRect(0, 0, scrimWidth, 196);

    ctx.restore();
  }
}

function drawYardTruck(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  scale: number,
  cabColor: string,
  t: number
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);

  // Ground shadow
  ctx.fillStyle = 'rgba(9, 5, 24, 0.5)';
  roundRect(ctx, -5, 48, 165, 5, 4);
  ctx.fill();

  // Trailer body
  ctx.fillStyle = '#d7dcff';
  roundRect(ctx, 0, 0, 100, 36, 3);
  ctx.fill();

  // Trailer side depth
  ctx.fillStyle = '#8d94c1';
  poly(ctx, [
    [100, 0],
    [107, -4],
    [107, 32],
    [100, 36],
  ]);

  // Trailer roof highlight
  ctx.fillStyle = '#fff0e4';
  poly(ctx, [
    [0, 0],
    [7, -4],
    [107, -4],
    [100, 0],
  ]);

  // Bottom skirt
  ctx.fillStyle = '#8988ab';
  ctx.fillRect(1, 32, 98, 4);

  // Double-chevron logo mark on trailer
  ctx.fillStyle = '#363456';
  for (const offset of [0, 11]) {
    poly(ctx, [
      [14 + offset, 8],
      [22 + offset, 8],
      [30 + offset, 17],
      [22 + offset, 26],
      [14 + offset, 26],
      [22 + offset, 17],
    ]);
  }

  // Trailer wordmark
  ctx.fillStyle = '#363456';
  ctx.font = '800 13px Inter, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText('YARD', 47, 17.5);

  // Chassis
  ctx.fillStyle = '#151931';
  ctx.fillRect(4, 36, 142, 6);

  // Amber cab
  ctx.fillStyle = cabColor;
  poly(ctx, [
    [107, 38],
    [107, 1],
    [122, 1],
    [136, 22],
    [150, 26],
    [150, 40],
  ]);

  // Windshield
  ctx.fillStyle = '#23264b';
  poly(ctx, [
    [118, 8],
    [125, 8],
    [133, 21],
    [118, 21],
  ]);

  // Front grille bevel
  ctx.fillStyle = '#407282';
  poly(ctx, [
    [150, 26],
    [155, 21],
    [155, 35],
    [150, 40],
  ]);

  // Headlight beam
  const beamGrad = ctx.createLinearGradient(153, 31, 218, 36);
  beamGrad.addColorStop(0, 'rgba(255, 238, 168, 0.34)');
  beamGrad.addColorStop(1, 'rgba(255, 238, 168, 0)');
  ctx.fillStyle = beamGrad;
  poly(ctx, [
    [153, 29],
    [218, 18],
    [218, 48],
    [153, 34],
  ]);

  // Headlight lamp + glow
  ctx.fillStyle = '#fff6b8';
  ctx.fillRect(146, 30, 7, 3);
  const lampGlow = ctx.createRadialGradient(154, 31, 1, 154, 31, 20);
  lampGlow.addColorStop(0, 'rgba(255, 230, 151, 0.66)');
  lampGlow.addColorStop(1, 'rgba(255, 230, 151, 0)');
  ctx.fillStyle = lampGlow;
  ctx.fillRect(134, 11, 40, 40);

  // Wheels + spinning spokes
  const wheels = [12, 29, 92, 109, 138];
  const spokeAngle = t * 10;
  for (const wx of wheels) {
    ctx.fillStyle = '#111424';
    roundRect(ctx, wx - 8, 34, 16, 16, 8);
    ctx.fill();
    ctx.fillStyle = '#aaaac8';
    roundRect(ctx, wx - 4, 38, 8, 8, 4);
    ctx.fill();
    ctx.strokeStyle = '#3c4160';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(wx, 42);
    ctx.lineTo(wx + Math.cos(spokeAngle) * 3.5, 42 + Math.sin(spokeAngle) * 3.5);
    ctx.stroke();
  }

  ctx.restore();
}

function poly(ctx: CanvasRenderingContext2D, pts: Array<[number, number]>): void {
  if (pts.length === 0) return;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
  ctx.closePath();
  ctx.fill();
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
