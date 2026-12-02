// Runs inside the rendered page. lib/render-check.js reads this file as text and evaluates it; it is never required,
// so it is not part of the Node coverage. It returns raw measurements; the judging happens in Node.
(arg) => {
  const rgb = (s) => {
    const m = /rgba?\(([^)]+)\)/.exec(s);
    if (!m) return null;
    const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p[3] === undefined ? 1 : p[3] };
  };
  const lum = (c) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const bgOf = (el) => {
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      const c = rgb(cs.backgroundColor);
      if (c && c.a > 0.99) return c;
      if (cs.backgroundImage !== 'none') return null;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  const bump = (bucket, key) => { bucket[key] = (bucket[key] || 0) + 1; };
  const hasText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const visible = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none'; };

  // Ask the browser to normalise the token values so they compare equal to computed styles.
  const probe = document.createElement('div');
  document.body.appendChild(probe);
  const norm = (prop, val) => { probe.style.cssText = ''; probe.style[prop] = val; return getComputedStyle(probe)[prop]; };
  const allowed = {
    color: arg.colors.map((c) => norm('color', c)),
    shadow: arg.shadows.map((s) => norm('boxShadow', s)),
    radius: arg.radii.map((r) => norm('borderTopLeftRadius', r)),
  };
  probe.remove();

  const out = { allowed, textColors: {}, bgColors: {}, fontSizes: {}, weights: {}, tracking: {}, radii: {}, shadows: {}, gradients: 0, fonts: [], lowContrast: [] };
  const fonts = new Set();
  for (const el of document.body.querySelectorAll('*')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none') continue;
    if (hasText(el)) {
      bump(out.textColors, cs.color);
      bump(out.fontSizes, cs.fontSize);
      bump(out.weights, cs.fontWeight);
      bump(out.tracking, cs.letterSpacing);
      fonts.add(cs.fontFamily.split(',')[0].trim());
      const fg = rgb(cs.color), bg = bgOf(el);
      if (fg && bg) {
        const a = lum(fg), b = lum(bg);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const size = parseFloat(cs.fontSize), bold = parseInt(cs.fontWeight, 10) >= 600;
        const symbol = /^[^\p{L}\p{N}\s]{1,2}$/u.test(el.textContent.trim()); // ticks, bullets, arrows: graphics need 3:1
        const need = symbol || size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5;
        if (ratio < need) out.lowContrast.push({ text: el.textContent.trim().slice(0, 30), ratio: +ratio.toFixed(2), need });
      }
    }
    const bg = rgb(cs.backgroundColor);
    if (bg && bg.a > 0) bump(out.bgColors, cs.backgroundColor);
    if (cs.backgroundImage.includes('gradient')) out.gradients++;
    const radius = cs.borderTopLeftRadius;
    const box = el.getBoundingClientRect();
    const circle = radius === '50%' && (Math.abs(box.width - box.height) < 1 || (el.tagName === 'INPUT' && ['radio', 'checkbox'].includes(el.type)));
    if (radius !== '0px' && !circle) bump(out.radii, radius);
    if (cs.boxShadow !== 'none') bump(out.shadows, cs.boxShadow);
  }
  out.fonts = [...fonts];

  // Collisions: text boxes that overlap line by line, text cut off by its container, struck-through text.
  const leaves = [...document.body.querySelectorAll('*')].filter((e) => visible(e) && hasText(e));
  out.overlaps = [];
  for (let i = 0; i < leaves.length; i++) for (let j = i + 1; j < leaves.length; j++) {
    const a = leaves[i], b = leaves[j];
    if (a.contains(b) || b.contains(a)) continue;
    let hit = false;
    for (const ra of a.getClientRects()) for (const rb of b.getClientRects()) {
      if (ra.width < 2 || rb.width < 2) continue;
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (w > 2 && h > 2 && (w * h) / Math.min(ra.width * ra.height, rb.width * rb.height) > 0.2) hit = true;
    }
    if (hit) out.overlaps.push(`${a.textContent.trim().slice(0, 20)} / ${b.textContent.trim().slice(0, 20)}`);
  }
  out.clipped = leaves.filter((e) => { const cs = getComputedStyle(e); return (cs.overflow !== 'visible' || cs.textOverflow === 'ellipsis') && (e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1); }).map((e) => e.textContent.trim().slice(0, 25));
  out.struck = leaves.filter((e) => getComputedStyle(e).textDecorationLine.includes('line-through') && !['DEL', 'S'].includes(e.tagName)).map((e) => e.textContent.trim().slice(0, 25));

  // Advisory: repeated stacked rows whose same-named parts line up on no common edge, and small running text.
  const sig = (e) => e.tagName + '.' + (e.className && e.className.baseVal === undefined ? e.className : '');
  out.ragged = [];
  const seen = new Set();
  for (const parent of document.body.querySelectorAll('*')) {
    const kids = [...parent.children].filter((k) => k.getBoundingClientRect().width > 0);
    const bySig = {};
    kids.forEach((k) => { (bySig[sig(k)] = bySig[sig(k)] || []).push(k); });
    for (const [s, members] of Object.entries(bySig)) {
      if (members.length < 3) continue;
      const mr = members.map((m) => m.getBoundingClientRect());
      const stacked = Math.max(...mr.map((r) => r.left)) - Math.min(...mr.map((r) => r.left)) <= 3 && new Set(mr.map((r) => Math.round(r.top))).size === mr.length;
      if (!stacked) continue;
      const parts = {};
      for (const m of members) for (const d of m.querySelectorAll('[class]')) {
        if (!hasText(d)) continue;
        const r = d.getBoundingClientRect();
        if (r.width < 2) continue;
        if (getComputedStyle(d).display === 'inline' && d.previousSibling && d.previousSibling.textContent.trim()) continue; // follows running text
        (parts[d.className] = parts[d.className] || new Map()).set(m, r);
      }
      for (const [cls, byMember] of Object.entries(parts)) {
        if (byMember.size < 3) continue;
        const rs = [...byMember.values()];
        const spread = (f) => Math.max(...rs.map(f)) - Math.min(...rs.map(f));
        const best = Math.min(spread((r) => r.left), spread((r) => r.right), spread((r) => (r.left + r.right) / 2));
        const key = s + '>' + cls;
        if (best > 12 && !seen.has(key)) { seen.add(key); out.ragged.push(`${cls} (off by ${Math.round(best)}px)`); }
      }
    }
  }
  out.small = leaves.filter((e) => parseFloat(getComputedStyle(e).fontSize) < 14 && e.textContent.trim().length >= 15).map((e) => e.textContent.trim().slice(0, 28));
  return out;
}
