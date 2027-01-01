// Runs in the page: lists text and controls that overlap, are cut off, sit outside the
// window or need sideways scrolling. Made for the browser smoke test.
export function layoutProblems() {
  const vw = document.documentElement.clientWidth, vh = window.innerHeight, out = new Set();
  const scope = document.querySelector('#overlay-root > *') ? document.querySelector('#overlay-root') : document.body;
  const name = e => `${e.tagName.toLowerCase()}.${String(e.className).trim().replace(/\s+/g, '.')} "${(e.textContent || '').trim().slice(0, 30)}"`;
  const visible = e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && !(e.closest('details:not([open])') && !e.closest('summary'));
  const boxes = [];
  if (document.documentElement.scrollWidth > vw + 1) out.add('page scrolls sideways');
  for (const e of scope.querySelectorAll('*')) {
    if (!visible(e) || e.closest('svg, datalist, option')) continue;
    const control = /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(e.tagName);
    const rects = control && getComputedStyle(e).opacity !== '0' ? [e.getBoundingClientRect()] : [];
    for (const node of e.childNodes) {
      if (node.nodeType !== 3 || !node.textContent.trim() || e.closest('select, textarea')) continue;
      const range = document.createRange(); range.selectNodeContents(node); rects.push(...range.getClientRects());
    }
    for (const raw of rects) {
      let { left, right, top, bottom } = raw, scrollsDown = false;
      if (right - left < 2) continue;
      for (let box = control ? e.parentElement : e; box && box !== document.documentElement; box = box.parentElement) {
        const style = getComputedStyle(box), r = box.getBoundingClientRect();
        if (style.overflowX !== 'visible' && (right > r.right + 1.5 || left < r.left - 1.5)) {
          out.add(`cut off or scrolls sideways: ${name(e)}`);
          left = Math.max(left, r.left); right = Math.min(right, r.right);
        }
        if (style.overflowY !== 'visible') {
          if (/auto|scroll/.test(style.overflowY) && box.scrollHeight > box.clientHeight + 1) scrollsDown = true;
          top = Math.max(top, r.top); bottom = Math.min(bottom, r.bottom);
        }
        if (style.position === 'fixed') break;
      }
      if (right > vw + 1 || left < -1) out.add(`outside the window: ${name(e)}`);
      if (!scrollsDown && (raw.bottom > vh + 2 || raw.top < -2)) out.add(`unreachable above or below: ${name(e)}`);
      if (right > left && bottom > top) boxes.push({ e, left, right, top, bottom, layer: e.closest('.toast-stack, .menu-popover, .side.on, .modal') });
    }
    if (e.tagName === 'BUTTON' && e.scrollWidth > e.clientWidth + 2) out.add(`spills out of its button: ${name(e)}`);
  }
  for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
    if (a.layer !== b.layer || a.e.contains(b.e) || b.e.contains(a.e)) continue;
    if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 4) out.add(`overlap: ${name(a.e)} and ${name(b.e)}`);
  }
  // A truck number must never break in the middle.
  for (const e of scope.querySelectorAll('.truck b, .row .id')) if (visible(e) && e.textContent.length <= 9) {
    const range = document.createRange(); range.selectNodeContents(e);
    if (range.getClientRects().length > 1) out.add(`broken truck number: ${e.textContent}`);
  }
  for (const e of scope.querySelectorAll('.rows, .side:not(.on) .in')) if (visible(e) && e.clientHeight < 120 && e.scrollHeight > e.clientHeight + 20) out.add(`list squeezed to ${e.clientHeight}px`);
  return [...out];
}
