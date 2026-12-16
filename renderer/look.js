/* global api, darkMode, el */
// Appearance page, and working out the colours that go with the ones you picked.
// The default colours are in styles.css; this only overrides them.

const look = (() => {
  const $ = (s) => document.querySelector(s);
  const root = document.documentElement;
  const YELLOW = '#efb62f'; // the default, as in styles.css
  const MAX_COLORS = 3;
  const PRESETS = [
    ['Yellow', null], ['Orange', ['#e8833a']], ['Red', ['#d2453f']], ['Pink', ['#d9669b']], ['Purple', ['#8a68c0']],
    ['Blue', ['#3b82c4']], ['Teal', ['#2b9a93']], ['Green', ['#5b9b47']], ['Grey', ['#8a8a87']],
    ['Sunset', ['#e8793a', '#c9427a']], ['Sea', ['#2f8fc0', '#2ba58a']], ['Forest', ['#6f9a3e', '#2f6f5e', '#c0a23c']], ['Berry', ['#b8487f', '#5b4bb0']],
  ];
  const BASE = {
    light: { bg: '#ffffff', side: '#f2f2f1', text: '#1c1c1c', muted: '#5f5f5c', toward: '#000000', map: '#1c1c1c', away: '#ffffff' },
    dark: { bg: '#1f1f1f', side: '#181818', text: '#ececec', muted: '#a6a6a3', toward: '#ffffff', map: '#f4f4f4', away: '#000000' },
  };
  const settings = api.settings();
  let picked = 0; // the dot that the slider and the code box belong to

  // Colour maths

  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const toHex = (list) => `#${list.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
  const mix = (a, b, share) => {
    const y = rgb(b);
    return toHex(rgb(a).map((v, i) => v + (y[i] - v) * share));
  };
  function brightness(hex) {
    const [r, g, b] = rgb(hex).map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  // 1 = the same, 21 = black on white. Text is easy to read from 4.5.
  function contrast(a, b) {
    const [hi, lo] = [brightness(a), brightness(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  }
  // Moves a colour towards black or white until it stands out enough from all of `others`.
  function standOut(color, others, toward, wanted) {
    let c = color;
    for (let i = 1; i <= 50 && [].concat(others).some((o) => contrast(c, o) < wanted); i++) c = mix(color, toward, i / 50);
    return c;
  }
  // Hue in turns, the rest from 0 to 1: where a colour sits on the wheel, and how bright it is.
  function toHsv(hex) {
    const [r, g, b] = rgb(hex).map((v) => v / 255);
    const v = Math.max(r, g, b);
    const d = v - Math.min(r, g, b);
    let h = 0;
    if (d) h = v === r ? (g - b) / d : v === g ? 2 + (b - r) / d : 4 + (r - g) / d;
    return { h: ((h / 6) % 1 + 1) % 1, s: v ? d / v : 0, v };
  }
  function fromHsv({ h, s, v }) {
    const part = (n) => {
      const k = (n + h * 6) % 6;
      return 255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1)));
    };
    return toHex([part(5), part(3), part(1)]);
  }

  const colors = () => settings.colors || [YELLOW];

  function shades(theme, color = colors()[0]) {
    const b = BASE[theme];
    const accent = standOut(color, b.bg, b.toward, 1.7);
    const ink = contrast(accent, '#1c1c1c') >= contrast(accent, '#ffffff') ? '#1c1c1c' : '#ffffff';
    const fill = standOut(accent, ink, ink === '#ffffff' ? '#000000' : '#ffffff', 4.5);
    return {
      accent: fill,
      hover: mix(fill, ink === '#ffffff' ? '#000000' : '#ffffff', 0.12),
      line: standOut(fill, b.bg, b.toward, 3),
      ink,
      picked: mix(b.bg, fill, theme === 'light' ? 0.2 : 0.18),
    };
  }

  // The blend behind the title bar and the menu, from left to right, kept light or dark enough for the text on it.
  function blend(theme) {
    const b = BASE[theme];
    const share = (settings.strength / 100) * 0.8;
    const stops = colors().map((c) => {
      let s = share;
      while (s > 0 && contrast(mix(b.side, c, s), b.text) < 7) s -= 0.02;
      return mix(b.side, c, Math.max(0, s));
    });
    const all = stops.flatMap((c, i) => (i ? [mix(stops[i - 1], c, 0.5), c] : [c]));
    return {
      stops,
      muted: standOut(b.muted, all, b.text, 4.5),
      on: standOut(shades(theme).accent, all, b.toward, 3),
    };
  }

  // Applying

  const set = (name, light, dark) => root.style.setProperty(name, `light-dark(${light}, ${dark})`);
  const NAMES = { accent: '--accent', hover: '--accent-hover', line: '--accent-line', ink: '--accent-ink', picked: '--picked' };

  function apply() {
    for (const name of [...Object.values(NAMES), '--side-muted', '--nav-on', '--stop1', '--stop2', '--stop3', '--tint']) {
      root.style.removeProperty(name);
    }
    if (settings.colors) {
      const light = shades('light');
      const dark = shades('dark');
      for (const [k, name] of Object.entries(NAMES)) set(name, light[k], dark[k]);
    }
    root.classList.toggle('tinted', settings.strength > 0);
    if (settings.strength > 0) {
      const light = blend('light');
      const dark = blend('dark');
      // The stylesheet has three places: left, middle and right.
      const spread = (s) => [s[0], s.length === 2 ? mix(s[0], s[1], 0.5) : s[Math.min(1, s.length - 1)], s.at(-1)];
      const other = spread(dark.stops);
      spread(light.stops).forEach((c, i) => set(`--stop${i + 1}`, c, other[i]));
      set('--side-muted', light.muted, dark.muted);
      set('--nav-on', light.on, dark.on);
      root.style.setProperty('--tint', Math.min(1.5, settings.strength / 40));
    }
    window.dispatchEvent(new Event('look'));
  }

  function save() {
    // Windows draws the title bar buttons, so it has to know the colour behind them.
    const bar = (theme) => (settings.strength > 0 ? blend(theme).stops.at(-1) : BASE[theme].side);
    api.saveSettings({ ...settings, titleBar: { light: bar('light'), dark: bar('dark') } });
  }

  // For the canvases, which can't use the stylesheet

  function chart() {
    const theme = darkMode.matches ? 'dark' : 'light';
    if (!settings.colors) return theme === 'dark' ? { fill: '#4a3d1e', line: '#e3ad33' } : { fill: '#fbe9bd', line: '#c58d0c' };
    const s = shades(theme);
    return { fill: mix(BASE[theme].bg, s.accent, 0.3), line: s.line };
  }

  // [box, box inside it] pairs for the disk map, or null for its own mixed colours.
  function mapColors() {
    if (settings.map === 'mixed') return null;
    const b = BASE[darkMode.matches ? 'dark' : 'light'];
    const light = b.away === '#ffffff';
    const list = settings.map === 'grey' ? ['#8a8a87'] : colors();
    const readable = list.map((c) => standOut(c, b.map, b.away, light ? 7.4 : 7));
    return [0, 0.3, 0.12, 0.42, 0.2, 0.36].map((away, i) => {
      const box = mix(readable[i % readable.length], b.away, away);
      // Inner boxes are a bit lighter, but never so light that white text gets lost.
      return [box, light ? mix(box, '#ffffff', 0.4) : standOut(mix(box, '#ffffff', 0.12), b.map, '#000000', 6.2)];
    });
  }

  // The wheel: the angle is the hue, and further out is stronger

  const wheel = $('#look-wheel');
  const canvas = $('#look-wheel canvas');

  function drawWheel(v) {
    const size = canvas.width;
    const ctx = canvas.getContext('2d');
    const r = size / 2;
    ctx.clearRect(0, 0, size, size);
    ctx.beginPath();
    ctx.arc(r, r, r, 0, Math.PI * 2);
    const hues = ctx.createConicGradient(0, r, r);
    for (let i = 0; i <= 12; i++) hues.addColorStop(i / 12, fromHsv({ h: i / 12, s: 1, v: 1 }));
    ctx.fillStyle = hues;
    ctx.fill();
    const middle = ctx.createRadialGradient(r, r, 0, r, r, r);
    middle.addColorStop(0, '#ffffff');
    middle.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = middle;
    ctx.fill();
    ctx.fillStyle = `rgba(0, 0, 0, ${(1 - v) * 0.85})`;
    ctx.fill();
  }

  // Positions are kept apart from the colours, because black and grey have no hue to go back to.
  let dots = [];
  const readDots = () => {
    dots = colors().map(toHsv);
    picked = Math.min(picked, dots.length - 1);
  };

  function showDots() {
    const old = [...wheel.querySelectorAll('.dot')];
    dots.forEach((d, i) => {
      const name = i ? `Colour ${i + 1}` : 'Main colour';
      let dot = old[i];
      if (!dot) {
        dot = el('button', { class: 'dot' });
        dot.addEventListener('focus', () => pick(i));
        dot.addEventListener('keydown', (e) => moveByKey(e, i));
        wheel.append(dot);
      }
      dot.title = name;
      dot.setAttribute('aria-label', `${name}, ${colors()[i]}. Arrow keys move it.`);
      dot.classList.toggle('main', i === 0);
      dot.classList.toggle('picked', i === picked);
      dot.style.left = `${50 + Math.cos(d.h * 2 * Math.PI) * d.s * 50}%`;
      dot.style.top = `${50 + Math.sin(d.h * 2 * Math.PI) * d.s * 50}%`;
      dot.style.backgroundColor = colors()[i];
    });
    old.slice(dots.length).forEach((d) => d.remove());
  }

  function pick(i) {
    if (picked === i) return;
    picked = i;
    show();
  }

  // Puts the picked dot somewhere else. With "Move them together" the others turn along.
  function moveDot(to, keep) {
    const turn = to.h === undefined ? 0 : to.h - dots[picked].h;
    dots = dots.map((d, i) => {
      if (i === picked) return { ...d, ...to };
      return settings.linked ? { ...d, h: (((d.h + turn) % 1) + 1) % 1 } : d;
    });
    change({ colors: dots.map(fromHsv) }, { keep, keepDots: true });
  }

  function placeAt(e, keep) {
    const box = wheel.getBoundingClientRect();
    const x = ((e.clientX - box.left) / box.width) * 2 - 1;
    const y = ((e.clientY - box.top) / box.height) * 2 - 1;
    const h = (Math.atan2(y, x) / (2 * Math.PI) + 1) % 1;
    moveDot({ h, s: Math.min(1, Math.hypot(x, y)) }, keep);
  }

  function moveByKey(e, i) {
    const step = { ArrowLeft: [-0.01, 0], ArrowRight: [0.01, 0], ArrowUp: [0, 0.03], ArrowDown: [0, -0.03] }[e.key];
    if (!step) return;
    e.preventDefault();
    pick(i);
    const d = dots[i];
    moveDot({ h: (d.h + step[0] + 1) % 1, s: Math.max(0, Math.min(1, d.s + step[1])) }, true);
  }

  wheel.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    const dot = e.target.closest('.dot');
    if (dot) pick([...wheel.querySelectorAll('.dot')].indexOf(dot));
    else placeAt(e, false);
    wheel.setPointerCapture(e.pointerId);
    const move = (m) => placeAt(m, false);
    const up = () => {
      wheel.removeEventListener('pointermove', move);
      save();
    };
    wheel.addEventListener('pointermove', move);
    wheel.addEventListener('lostpointercapture', up, { once: true });
  });

  // The page

  const same = (a, b) => String(a) === String(b);

  function show() {
    for (const name of ['theme', 'map']) $(`input[name=${name}][value=${settings[name]}]`).checked = true;
    document.querySelectorAll('.swatch').forEach((s, i) => s.setAttribute('aria-pressed', String(same(PRESETS[i][1], settings.colors))));
    showDots();
    const v = dots[picked].v;
    drawWheel(v);
    $('#look-bright').value = Math.round(v * 100);
    $('#look-code').value = colors()[picked];
    $('#look-which').textContent = picked ? `Colour ${picked + 1}` : 'Main colour';
    $('#look-add').disabled = dots.length >= MAX_COLORS;
    $('#look-remove').disabled = dots.length < 2;
    $('#look-linked').checked = settings.linked;
    $('#look-linked').disabled = dots.length < 2;
    $('#look-strength').value = settings.strength;
    $('#look-reset').disabled = settings.theme === 'system' && settings.map === 'mixed' && !settings.colors && !settings.strength;
  }

  function change(values, { keep = true, keepDots = false } = {}) {
    Object.assign(settings, values);
    if (!keepDots) readDots();
    apply();
    show();
    if (keep) save();
  }

  // Several colours only show in the background, so turn that on if it's off.
  const withBackground = (list) => ({ colors: list, strength: list && list.length > 1 && !settings.strength ? 45 : settings.strength });

  $('#look-swatches').append(...PRESETS.map(([name, list]) => {
    const parts = list || [YELLOW];
    const fill = parts.length > 1 ? `linear-gradient(135deg, ${parts.join(', ')})` : parts[0];
    return el('button', { class: 'swatch', title: name, 'aria-label': name, style: { background: fill }, onclick: () => change(withBackground(list)) });
  }));
  for (const name of ['theme', 'map']) {
    document.querySelectorAll(`input[name=${name}]`).forEach((i) => i.addEventListener('change', () => change({ [name]: i.value })));
  }

  // Sliders show the result while you drag, and save when you let go.
  const slider = (id, use) => {
    $(id).addEventListener('input', (e) => use(Number(e.target.value), false));
    $(id).addEventListener('change', (e) => use(Number(e.target.value), true));
  };
  slider('#look-bright', (n, keep) => moveDot({ v: n / 100 }, keep));
  slider('#look-strength', (n, keep) => change({ strength: n }, { keep, keepDots: true }));

  $('#look-code').addEventListener('change', (e) => {
    const code = e.target.value.trim().toLowerCase().replace(/^#?/, '#').replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/, '#$1$1$2$2$3$3');
    if (!/^#[0-9a-f]{6}$/.test(code)) return show(); // puts the old code back
    return change({ colors: colors().map((c, i) => (i === picked ? code : c)) });
  });
  $('#look-add').addEventListener('click', () => {
    const last = dots[dots.length - 1];
    picked = dots.length;
    change(withBackground([...colors(), fromHsv({ h: (last.h + 0.12) % 1, s: Math.max(0.35, last.s), v: Math.max(0.5, last.v) })]));
  });
  $('#look-remove').addEventListener('click', () => change({ colors: colors().filter((_, i) => i !== picked) }));
  $('#look-linked').addEventListener('change', (e) => change({ linked: e.target.checked }, { keepDots: true }));
  $('#look-random').addEventListener('click', () => {
    const start = Math.random();
    const apart = [0.08, 0.14, 0.33, 0.5][Math.floor(Math.random() * 4)];
    const count = 2 + Math.floor(Math.random() * 2);
    const list = Array.from({ length: count }, (_, i) => fromHsv({ h: (start + i * apart) % 1, s: 0.45 + Math.random() * 0.4, v: 0.6 + Math.random() * 0.35 }));
    picked = 0;
    change(withBackground(list));
  });
  $('#look-reset').addEventListener('click', () => {
    picked = 0;
    change({ theme: 'system', colors: null, strength: 0, linked: false, map: 'mixed' });
  });

  readDots();
  apply();
  show();
  return { chart, mapColors, shades, blend, contrast, mix, toHsv, fromHsv };
})();
