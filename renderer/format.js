// Small display helpers shared by the views.

// The canvases can't use the stylesheet's colours, so they ask this and redraw when it changes.
const darkMode = window.matchMedia('(prefers-color-scheme: dark)');

const fmt = {
  bytes(b) {
    if (b == null) return '';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = b;
    while (v >= 1000 && i < u.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1).replace('.0', '')} ${u[i]}`;
  },
  count(n) {
    return n == null ? '' : n.toLocaleString('en-US');
  },
  pct(part, whole) {
    if (!whole) return '0%';
    const p = (part / whole) * 100;
    return p >= 10 ? `${p.toFixed(0)}%` : `${p.toFixed(1)}%`;
  },
  date(ms) {
    return new Date(ms).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: '2-digit' });
  },
  duration(ms) {
    const s = Math.round(ms / 1000);
    if (s < 1) return 'under a second';
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  },
};

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(e.style, v);
    else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k);
  return e;
}
