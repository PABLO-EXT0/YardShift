// Aurora Spotlight Deck — single delegated pointer tracker updating --mx / --my on .au-spot elements.

let reducedMotion = false;
let activeCleanup: (() => void) | null = null;
let pendingRafId: number | null = null;

export function setAuroraSpotlightReducedMotion(reduced: boolean): void {
  reducedMotion = Boolean(reduced);
  if (reducedMotion && pendingRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(pendingRafId);
    pendingRafId = null;
  }
}

export function initAuroraSpotlight(): () => void {
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }

  if (typeof document === 'undefined') {
    return () => {};
  }

  let pendingTarget: HTMLElement | null = null;
  let pendingX = 0;
  let pendingY = 0;
  let lastTarget: HTMLElement | null = null;

  const flush = (): void => {
    pendingRafId = null;
    if (reducedMotion || !pendingTarget) {
      pendingTarget = null;
      return;
    }

    const el = pendingTarget;
    pendingTarget = null;

    if (!el.isConnected) {
      if (lastTarget === el) lastTarget = null;
      return;
    }

    const rect = el.getBoundingClientRect();
    const mx = Math.round(pendingX - rect.left);
    const my = Math.round(pendingY - rect.top);
    el.style.setProperty('--mx', `${mx}px`);
    el.style.setProperty('--my', `${my}px`);
    lastTarget = el;
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (reducedMotion) return;
    const rawTarget = e.target as HTMLElement | null;
    const spotEl = rawTarget?.closest?.('.au-spot') as HTMLElement | null;
    if (!spotEl) {
      if (lastTarget) {
        lastTarget = null;
      }
      return;
    }

    pendingTarget = spotEl;
    pendingX = e.clientX;
    pendingY = e.clientY;

    if (pendingRafId === null) {
      pendingRafId = requestAnimationFrame(flush);
    }
  };

  const onPointerLeave = (): void => {
    pendingTarget = null;
    lastTarget = null;
    if (pendingRafId !== null) {
      cancelAnimationFrame(pendingRafId);
      pendingRafId = null;
    }
  };

  document.addEventListener('pointermove', onPointerMove, { passive: true });
  document.addEventListener('pointerleave', onPointerLeave, { passive: true });

  const cleanup = (): void => {
    document.removeEventListener('pointermove', onPointerMove);
    document.removeEventListener('pointerleave', onPointerLeave);
    if (pendingRafId !== null) {
      cancelAnimationFrame(pendingRafId);
      pendingRafId = null;
    }
    pendingTarget = null;
    lastTarget = null;
    if (activeCleanup === cleanup) {
      activeCleanup = null;
    }
  };

  activeCleanup = cleanup;
  return cleanup;
}
