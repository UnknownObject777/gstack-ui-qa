(() => {
  const MAX_ITEMS = 25;

  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      parseFloat(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0.5 && rect.height > 0.5;
  };

  const describeEl = (el) => {
    if (!el || el.nodeType !== 1) return 'unknown';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3).join('.')
      : '';
    if (cls) s += '.' + cls;
    const txt = (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return txt ? `${s} ("${txt}")` : s;
  };

  const parseRgb = (color) => {
    const m = color && color.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i);
    if (!m) return null;
    return {
      r: parseFloat(m[1]),
      g: parseFloat(m[2]),
      b: parseFloat(m[3]),
      a: m[4] === undefined ? 1 : parseFloat(m[4]),
    };
  };

  const luminance = ({ r, g, b }) => {
    const toLin = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  };

  const contrastRatio = (c1, c2) => {
    const l1 = luminance(c1);
    const l2 = luminance(c2);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  };

  const effectiveBg = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const bg = parseRgb(window.getComputedStyle(cur).backgroundColor);
      if (bg && bg.a >= 0.95) return bg;
      cur = cur.parentElement;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };

  // 1. Page metadata
  const docEl = document.documentElement;
  const meta = {
    url: location.href,
    title: document.title || '',
    lang: (docEl.getAttribute('lang') || '').trim(),
    dir: (docEl.getAttribute('dir') || window.getComputedStyle(docEl).direction || 'ltr').trim(),
    viewport: { w: window.innerWidth, h: window.innerHeight },
    docScroll: { w: docEl.scrollWidth, h: docEl.scrollHeight },
    horizontalPageOverflowPx: Math.max(0, Math.round(docEl.scrollWidth - window.innerWidth)),
  };

  // 2. Layout hard defects (overflow, clipping, interactive overlap)
  const horizontalOverflows = [];
  const textClippings = [];
  const interactiveBoxes = [];
  const lowContrastSamples = [];
  const a11y = { unlabeledControls: [], unlabeledFields: [], missingAlt: [], duplicateIds: [] };
  const seenIds = new Map();

  // A referenced label can be visually hidden and still supply a name.
  const hasLabel = (el) =>
    el.getAttribute('aria-label')?.trim() ||
    el.getAttribute('title')?.trim() ||
    (el.getAttribute('aria-labelledby') || '').split(/\s+/).some(
      id => id && document.getElementById(id)?.textContent?.trim()
    ) ||
    Array.from(el.labels || []).some(label => label.textContent?.trim());

  const allEls = document.querySelectorAll('body *');
  for (const el of allEls) {
    if (!isVisible(el)) continue;
    const style = window.getComputedStyle(el);
    const tag = el.tagName.toLowerCase();
    const rect = el.getBoundingClientRect();

    const screenReaderOnly =
      rect.width <= 2 && rect.height <= 2 &&
      style.overflowX === 'hidden' && style.overflowY === 'hidden' &&
      (style.position === 'absolute' || style.clip !== 'auto' || style.clipPath !== 'none');

    if (!screenReaderOnly && !el.closest('.sr-only')) {
      if (el.id && a11y.duplicateIds.length < MAX_ITEMS) {
        const count = (seenIds.get(el.id) || 0) + 1;
        seenIds.set(el.id, count);
        if (count === 2) a11y.duplicateIds.push({ id: el.id, selector: describeEl(el) });
      }
      if (tag === 'img' && !el.hasAttribute('alt') && a11y.missingAlt.length < MAX_ITEMS) {
        a11y.missingAlt.push({ selector: describeEl(el) });
      }
      if (tag === 'input' || tag === 'select' || tag === 'textarea') {
        if (a11y.unlabeledFields.length < MAX_ITEMS &&
            !(tag === 'input' && ['hidden', 'submit', 'button', 'reset'].includes(el.type)) &&
            !hasLabel(el)) {
          a11y.unlabeledFields.push({ selector: describeEl(el) });
        }
      } else if (a11y.unlabeledControls.length < MAX_ITEMS &&
                 el.matches('button, a, [role="button"], [role="tab"]') &&
                 !el.innerText?.trim() && !hasLabel(el) &&
                 !Array.from(el.querySelectorAll('img[alt]')).some(img => img.alt.trim())) {
        a11y.unlabeledControls.push({ selector: describeEl(el) });
      }
    }

    // Horizontal overflow
    if (
      !screenReaderOnly &&
      horizontalOverflows.length < MAX_ITEMS &&
      el.clientWidth > 0 &&
      el.scrollWidth > el.clientWidth + 2 &&
      !['auto', 'scroll', 'overlay'].includes(style.overflowX) &&
      !['svg', 'path', 'pre', 'code'].includes(tag)
    ) {
      horizontalOverflows.push({
        selector: describeEl(el),
        scrollWidth: Math.round(el.scrollWidth),
        clientWidth: Math.round(el.clientWidth),
        overflowPx: Math.round(el.scrollWidth - el.clientWidth),
        overflowX: style.overflowX,
      });
    }

    // Text clipping / ellipsis truncation
    const directText = Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length > 0)
      .map((n) => n.nodeValue.trim())
      .join(' ');
    if (!screenReaderOnly && textClippings.length < MAX_ITEMS && directText.length > 0) {
      const clippedY =
        el.clientHeight > 0 &&
        el.scrollHeight > el.clientHeight + 3 &&
        ['hidden', 'clip'].includes(style.overflowY);
      const clippedX =
        el.clientWidth > 0 &&
        el.scrollWidth > el.clientWidth + 2 &&
        (['hidden', 'clip'].includes(style.overflowX) || style.textOverflow === 'ellipsis');
      if (clippedY || clippedX) {
        textClippings.push({
          selector: describeEl(el),
          axis: clippedX && clippedY ? 'both' : clippedX ? 'x' : 'y',
          text: directText.slice(0, 60),
          rect: { w: Math.round(rect.width), h: Math.round(rect.height) },
        });
      }
    }

    // Collect interactive boxes for collision check
    const isInteractive =
      ['button', 'a', 'input', 'select', 'textarea'].includes(tag) ||
      el.getAttribute('role') === 'button' ||
      el.getAttribute('role') === 'tab';
    if (isInteractive && interactiveBoxes.length < 180) {
      interactiveBoxes.push({ el, selector: describeEl(el), rect });
    }

    // Quick contrast check on text-bearing controls & headings
    if (
      lowContrastSamples.length < 10 &&
      directText.length > 0 &&
      (isInteractive || /^h[1-6]$/.test(tag) || tag === 'label' || tag === 'p')
    ) {
      const fg = parseRgb(style.color);
      const bg = effectiveBg(el);
      if (fg && bg && fg.a >= 0.8) {
        const ratio = contrastRatio(fg, bg);
        const fontSize = parseFloat(style.fontSize) || 14;
        const isBold = parseInt(style.fontWeight, 10) >= 700;
        const minRatio = fontSize >= 18 || (fontSize >= 14 && isBold) ? 3.0 : 4.5;
        if (ratio < minRatio - 0.1) {
          lowContrastSamples.push({
            selector: describeEl(el),
            ratio: Number(ratio.toFixed(2)),
            minRatio,
            fg: style.color,
            bg: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})`,
          });
        }
      }
    }
  }

  // Pairwise overlap among non-nested interactive controls
  const overlaps = [];
  for (let i = 0; i < interactiveBoxes.length && overlaps.length < MAX_ITEMS; i++) {
    for (let j = i + 1; j < interactiveBoxes.length && overlaps.length < MAX_ITEMS; j++) {
      const a = interactiveBoxes[i];
      const b = interactiveBoxes[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const ix = Math.max(0, Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left));
      const iy = Math.max(0, Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top));
      const area = ix * iy;
      if (ix >= 4 && iy >= 4 && area >= 24) {
        overlaps.push({
          a: a.selector,
          b: b.selector,
          overlapPx: { w: Math.round(ix), h: Math.round(iy), area: Math.round(area) },
        });
      }
    }
  }

  // 3. i18n hard defects (raw keys, uninterpolated placeholders, RTL mismatch)
  const rawKeys = [];
  const uninterpolated = [];
  let rtlCharCount = 0;
  let totalVisibleTextChars = 0;

  const rawKeyRegex = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+){1,4}$/i;
  const ignoreDomainOrFile = /\.(com|org|net|io|dev|ai|cn|gov|edu|png|jpg|jpeg|svg|webp|pdf|json|js|ts|css|html|csv|xlsx|md|txt|zip)$/i;
  const ignoreVersion = /^v?\d+(\.\d+)+$/i;
  const screamingMissing = /^(MISSING_[A-Z0-9_]+|TODO_[A-Z0-9_]+|UNTRANSLATED_[A-Z0-9_]+|I18N_[A-Z0-9_]+)$/;
  const placeholderRegex = /(\{\{[^}]+\}\}|%\{[^}]+\}|\$\{[^}]+\}|\bundefined\b|\bNaN\b|\[object Object\])/;
  const rtlRegex = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F]/g;

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const parent = node.parentElement;
    if (!parent) continue;
    const ptag = parent.tagName.toLowerCase();
    if (['script', 'style', 'noscript', 'template', 'code', 'pre'].includes(ptag)) continue;
    if (!isVisible(parent)) continue;
    const txt = (node.nodeValue || '').trim();
    if (!txt) continue;

    totalVisibleTextChars += txt.length;
    const rtlMatches = txt.match(rtlRegex);
    if (rtlMatches) rtlCharCount += rtlMatches.length;

    if (
      rawKeys.length < MAX_ITEMS &&
      txt.length >= 4 &&
      txt.length <= 80 &&
      !txt.includes(' ') &&
      !txt.includes('@') &&
      !txt.includes('://') &&
      !ignoreDomainOrFile.test(txt) &&
      !ignoreVersion.test(txt) &&
      (rawKeyRegex.test(txt) || screamingMissing.test(txt))
    ) {
      rawKeys.push({ text: txt, selector: describeEl(parent) });
    }

    if (uninterpolated.length < MAX_ITEMS && placeholderRegex.test(txt)) {
      uninterpolated.push({ text: txt.slice(0, 80), selector: describeEl(parent) });
    }
  }

  const rtlMismatch = rtlCharCount >= 12 && meta.dir.toLowerCase() !== 'rtl';

  // 4. Media & vision blind-spot indicators
  const brokenImages = [];
  for (const img of document.querySelectorAll('img')) {
    if (!isVisible(img)) continue;
    if (img.complete && img.naturalWidth === 0 && brokenImages.length < MAX_ITEMS) {
      brokenImages.push({
        selector: describeEl(img),
        src: (img.getAttribute('src') || '').slice(0, 140),
        alt: (img.getAttribute('alt') || '').slice(0, 60),
      });
    }
  }

  let canvasOrLargeSvgCount = document.querySelectorAll('canvas').length;
  for (const svg of document.querySelectorAll('svg')) {
    const r = svg.getBoundingClientRect();
    if (r.width >= 120 && r.height >= 80) canvasOrLargeSvgCount++;
  }

  const summary = {
    horizontalPageOverflowPx: meta.horizontalPageOverflowPx,
    horizontalOverflowCount: horizontalOverflows.length,
    textClippingCount: textClippings.length,
    overlapCount: overlaps.length,
    rawI18nKeyCount: rawKeys.length,
    uninterpolatedCount: uninterpolated.length,
    missingLang: !meta.lang,
    rtlMismatch,
    brokenImageCount: brokenImages.length,
    lowContrastCount: lowContrastSamples.length,
    unlabeledControlCount: a11y.unlabeledControls.length,
    unlabeledFieldCount: a11y.unlabeledFields.length,
    missingAltCount: a11y.missingAlt.length,
    duplicateIdCount: a11y.duplicateIds.length,
    a11yCount: Object.values(a11y).reduce((sum, items) => sum + items.length, 0),
    canvasOrLargeSvgCount,
    totalVisibleTextChars,
  };

  return JSON.stringify({
    meta,
    summary,
    layout: { horizontalOverflows, textClippings, overlaps },
    i18n: { missingLang: !meta.lang, rtlMismatch, rtlCharCount, rawKeys, uninterpolated },
    media: { brokenImages, canvasOrLargeSvgCount },
    contrast: { lowContrastSamples },
    a11y,
  });
})()
