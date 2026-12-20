/* global darkMode, look, fmt */
// Disk map: one box per folder, with that folder's own subfolders drawn inside it.
// Click a box, outer or inner, to zoom in.

// [box, box inside it] for each theme. Neighbours in the list differ in hue, because
// neighbours in the map usually do too.
const COLORS = {
  light: [
    ['#f0c04f', '#f7dc9c'], ['#8fb3c9', '#bfd5e2'], ['#a9bf7a', '#cfdcb2'], ['#dd9a78', '#efc8b4'],
    ['#b3a3c4', '#d5cbdf'], ['#86bcae', '#bbdad2'], ['#d3b48c', '#e8d6bd'], ['#d69aa6', '#ebc9d0'],
  ],
  dark: [
    ['#8d6a1c', '#a98433'], ['#3c5f75', '#50768d'], ['#56692f', '#6c8140'], ['#86492c', '#9f5f40'],
    ['#5d4c70', '#745f89'], ['#2f6558', '#417b6d'], ['#6d5436', '#84694a'], ['#7a3f4c', '#935463'],
  ],
};
const SKIN = {
  light: { ink: '#1c1c1c', ink2: '#3f3f3d', files: ['#dcdcd9', '#e8e8e6'], outline: '#1c1c1c' },
  dark: { ink: '#f4f4f4', ink2: '#d6d6d3', files: ['#3b3b3b', '#484848'], outline: '#ffffff' },
};
const GAP = 2;
const MAX_TILES = 36;
const SMALL_SHARE = 0.006; // tiles smaller than this share are grouped together
const FONT = '"Segoe UI Variable Text", "Segoe UI", sans-serif';

function worst(row, side) {
  let sum = 0;
  let max = 0;
  let min = Infinity;
  for (const r of row) {
    sum += r.area;
    if (r.area > max) max = r.area;
    if (r.area < min) min = r.area;
  }
  const s2 = side * side;
  const sum2 = sum * sum;
  return Math.max((s2 * max) / sum2, sum2 / (s2 * min));
}

function squarify(items, x, y, w, h) {
  const total = items.reduce((s, i) => s + i.size, 0);
  if (total <= 0 || w <= 0 || h <= 0) return [];
  const scale = (w * h) / total;
  let rest = items.map((item) => ({ item, area: item.size * scale }));
  const out = [];
  while (rest.length) {
    const side = Math.min(w, h);
    let row = [rest[0]];
    let i = 1;
    while (i < rest.length && worst(row.concat(rest[i]), side) <= worst(row, side)) {
      row = row.concat(rest[i]);
      i++;
    }
    const rowArea = row.reduce((s, r) => s + r.area, 0);
    if (w >= h) {
      const rw = rowArea / h;
      let cy = y;
      for (const r of row) {
        const rh = r.area / rw;
        out.push({ item: r.item, x, y: cy, w: rw, h: rh });
        cy += rh;
      }
      x += rw;
      w -= rw;
    } else {
      const rh = rowArea / w;
      let cx = x;
      for (const r of row) {
        const rw = r.area / rh;
        out.push({ item: r.item, x: cx, y, w: rw, h: rh });
        cx += rw;
      }
      y += rh;
      h -= rh;
    }
    rest = rest.slice(i);
  }
  return out;
}

class Treemap {
  constructor(canvas, { onHover, onClick, onMenu }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.data = null;
    this.hits = [];
    this.hover = null;
    this.onHover = onHover;
    this.onClick = onClick;
    new ResizeObserver(() => this.draw()).observe(canvas);
    darkMode.addEventListener('change', () => this.draw());
    window.addEventListener('look', () => this.draw());
    canvas.addEventListener('mousemove', (e) => this.move(e));
    canvas.addEventListener('mouseleave', () => {
      this.setHover(null);
      this.onHover(null);
    });
    canvas.addEventListener('click', (e) => {
      const h = this.hitAt(e);
      if (h) this.onClick(h);
    });
    canvas.addEventListener('contextmenu', (e) => {
      const h = this.hitAt(e);
      if (h) onMenu(h);
    });
  }

  // anim: { dir: 'in' | 'out', x, y } plays a short zoom from that point.
  setData(node, anim) {
    this.data = node;
    this.hover = null;
    this.draw();
    if (anim && this.canvas.animate) {
      this.canvas.style.transformOrigin = `${anim.x}px ${anim.y}px`;
      this.canvas.animate(
        [{ transform: `scale(${anim.dir === 'in' ? 0.9 : 1.06})`, opacity: 0.4 }, { transform: 'scale(1)', opacity: 1 }],
        { duration: 140, easing: 'ease-out' }
      );
    }
  }

  // Children, loose files, and everything too small to read grouped into one tile.
  items(node) {
    const list = (node.children || []).filter((c) => c.size > 0).map((c) => ({ ...c }));
    if (node.fileBytes > 0) {
      list.push({
        id: `f${node.id}`, name: node.fileCount === 1 ? '1 file' : `${fmt.count(node.fileCount)} files`, size: node.fileBytes,
        isFiles: true, owner: node, path: node.path, count: node.fileCount,
      });
    }
    let otherBytes = node.hiddenBytes || 0;
    let otherCount = node.hiddenChildren || 0;
    list.sort((a, b) => b.size - a.size);
    const total = node.size || 1;
    const keep = [];
    for (const it of list) {
      if (keep.length < MAX_TILES - 1 && it.size / total >= SMALL_SHARE) keep.push(it);
      else {
        otherBytes += it.size;
        otherCount += 1;
      }
    }
    if (otherBytes > 0) {
      keep.push({
        id: `o${node.id}`, name: `${fmt.count(otherCount)} smaller items`, size: otherBytes,
        isFiles: true, isOther: true, owner: node, path: node.path,
      });
    }
    return keep.sort((a, b) => b.size - a.size);
  }

  draw() {
    const c = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth;
    const H = c.clientHeight;
    if (!W || !H) return;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
      c.width = Math.round(W * dpr);
      c.height = Math.round(H * dpr);
    }
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    this.hits = [];
    if (!this.data) return;
    ctx.textBaseline = 'alphabetic';
    const items = this.items(this.data);
    if (!items.length) {
      ctx.fillStyle = this.skin().ink2;
      ctx.font = `13px ${FONT}`;
      ctx.fillText('This folder is empty.', 16, 30);
      return;
    }
    const palette = look.mapColors() || (darkMode.matches ? COLORS.dark : COLORS.light);
    let colorIndex = 0;
    for (const r of squarify(items, 0, 0, W, H)) {
      this.tile(r, r.item.isFiles ? this.skin().files : palette[colorIndex++ % palette.length]);
    }
  }

  skin() {
    return darkMode.matches ? SKIN.dark : SKIN.light;
  }

  tile(r, [color, inner]) {
    const ctx = this.ctx;
    const skin = this.skin();
    const { item } = r;
    const x = r.x + GAP / 2;
    const y = r.y + GAP / 2;
    const w = r.w - GAP;
    const h = r.h - GAP;
    if (w < 1 || h < 1) return;
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
    this.hits.push({ x, y, w, h, item, level: 1 });

    // Name on the left, size on the right, like a window title. Narrow boxes put the
    // size underneath instead.
    let top = y + 4;
    if (w > 46 && h > 20) {
      const size = fmt.bytes(item.size);
      const share = fmt.pct(item.size, this.data.size);
      const roomy = w > 190;
      ctx.font = `12px ${FONT}`;
      const right = roomy ? `${size}  ${share}` : '';
      const rightW = roomy ? ctx.measureText(right).width + 12 : 0;
      this.text(item.name, x + 7, y + 17, w - 14 - rightW, `600 13px ${FONT}`, skin.ink);
      if (roomy) this.text(right, x + w - 7 - rightW + 12, y + 17, rightW, `12px ${FONT}`, skin.ink2);
      top = y + 25;
      if (!roomy && h > 38) {
        this.text(size, x + 7, y + 33, w - 14, `12px ${FONT}`, skin.ink2);
        top = y + 41;
      }
    }

    const kids = item.children && !item.isFiles ? this.items(item) : null;
    const pw = w - 8;
    const ph = y + h - 4 - top;
    if (kids && kids.length > 1 && pw > 60 && ph > 30) {
      for (const k of squarify(kids, x + 4, top, pw, ph)) {
        const kx = k.x + 0.5;
        const ky = k.y + 0.5;
        const kw = k.w - 1;
        const kh = k.h - 1;
        if (kw < 1.5 || kh < 1.5) continue;
        ctx.fillStyle = inner;
        ctx.fillRect(kx, ky, kw, kh);
        this.hits.push({ x: kx, y: ky, w: kw, h: kh, item: k.item, level: 2, parent: item });
        if (kw > 56 && kh > 20) {
          this.text(k.item.name, kx + 6, ky + 15, kw - 12, `12px ${FONT}`, skin.ink);
          if (kh > 36) this.text(fmt.bytes(k.item.size), kx + 6, ky + 30, kw - 12, `12px ${FONT}`, skin.ink2);
        }
        if (this.isHover(k.item, 2)) this.outline(kx, ky, kw, kh);
      }
    }
    if (this.isHover(item, 1)) this.outline(x, y, w, h);
  }

  isHover(item, level) {
    return this.hover && this.hover.level === level && this.hover.item.id === item.id;
  }

  outline(x, y, w, h) {
    this.ctx.lineWidth = 2;
    this.ctx.strokeStyle = this.skin().outline;
    this.ctx.strokeRect(x + 1, y + 1, w - 2, h - 2);
  }

  text(t, x, y, maxW, font, color) {
    const ctx = this.ctx;
    ctx.font = font;
    ctx.fillStyle = color;
    let s = t;
    if (ctx.measureText(s).width > maxW) {
      while (s.length > 1 && ctx.measureText(`${s}…`).width > maxW) s = s.slice(0, -1);
      s = s.length > 1 ? `${s}…` : '';
    }
    if (s) ctx.fillText(s, x, y);
  }

  hitAt(e) {
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    for (let i = this.hits.length - 1; i >= 0; i--) {
      const h = this.hits[i];
      if (px >= h.x && px < h.x + h.w && py >= h.y && py < h.y + h.h) return { ...h, px, py };
    }
    return null;
  }

  setHover(h) {
    const key = (x) => (x ? `${x.level}:${x.item.id}` : null);
    const changed = key(this.hover) !== key(h);
    this.hover = h;
    if (changed) this.draw();
  }

  move(e) {
    const h = this.hitAt(e);
    this.setHover(h);
    this.onHover(h, e);
  }
}
