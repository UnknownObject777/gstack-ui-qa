// Serialized into the inspected page. Keep all helpers inside this function.
export function showCallouts(key, boxes, color, pause) {
  const layer = document.createElement('div');
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;overflow:hidden;z-index:2147483647';
  const instant = document.createElement('style');
  instant.textContent = '* { scroll-behavior: auto !important }';
  const raf = window.requestAnimationFrame;
  const cancel = window.cancelAnimationFrame;
  const pending = new Map();
  let nextId = -1;
  function clear() {
    clearTimeout(timer);
    layer.remove();
    instant.remove();
    if (pause) {
      window.requestAnimationFrame = raf;
      window.cancelAnimationFrame = cancel;
      for (const callback of pending.values()) window.requestAnimationFrame(callback);
    }
    delete window[key];
  }
  // Recover even if the driver is interrupted before its finally block.
  const timer = setTimeout(clear, 60000);
  window[key] = { clear };
  try {
    if (pause) {
      window.requestAnimationFrame = callback => {
        pending.set(nextId, callback);
        return nextId--;
      };
      window.cancelAnimationFrame = id => {
        if (!pending.delete(id)) cancel.call(window, id);
      };
    }
    document.head.appendChild(instant);
    const targets = boxes.map(({ selector }) => {
      try { return document.querySelector(selector); } catch { return null; }
    });
    // One viewport: scroll once, then measure every box at the same offset.
    targets.find(el => el?.getClientRects().length)?.scrollIntoView({
      behavior: 'instant', block: 'center', inline: 'nearest',
    });
    const unmatched = [];
    boxes.forEach(({ selector, label, color: override }, i) => {
      const r = targets[i]?.getBoundingClientRect();
      if (!r || !r.width || !r.height || r.right <= 0 || r.bottom <= 0 ||
          r.left >= innerWidth || r.top >= innerHeight) {
        unmatched.push(selector);
        return;
      }
      const box = document.createElement('div');
      box.style.cssText = 'position:absolute;box-sizing:border-box;border:2px solid;pointer-events:none';
      Object.assign(box.style, {
        left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px',
        borderColor: override || color,
      });
      const badge = document.createElement('span');
      badge.style.cssText = 'position:absolute;white-space:nowrap;font:bold 12px/18px sans-serif;padding:0 4px;color:white;pointer-events:none';
      badge.style.backgroundColor = override || color;
      badge.style.top = (r.top >= 20 ? -20 : Math.max(0, -r.top)) + 'px';
      badge.style.left = Math.max(-2, -r.left) + 'px';
      badge.textContent = label;
      box.appendChild(badge);
      layer.appendChild(box);
    });
    document.body.appendChild(layer);
    return { matched: layer.childElementCount, unmatched };
  } catch (error) {
    clear();
    throw error;
  }
}
