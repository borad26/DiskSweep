/* global api, fmt, el, $, darkMode, look */
// Memory page: live RAM breakdown, usage chart, programs, startup apps, advice.
(() => {
  const HISTORY = 120; // seconds
  const SEG = [
    { key: 'inUse', label: 'In use', note: 'programs and Windows' },
    { key: 'modified', label: 'Modified', note: 'waiting to be written to disk' },
    { key: 'standby', label: 'Cached', note: 'recent files, handed back when needed' },
    { key: 'free', label: 'Free', note: '' },
  ];
  const BROWSERS = /chrome|msedge|opera|firefox|brave|vivaldi/i;

  const s = {
    visible: false,
    history: [],
    timer: null,
    latest: null,
    startup: null,
    showAll: false,
    icons: new Map(),
    rows: new Map(),
  };

  // Icons
  // A program's real icon when it has one; otherwise a Windows tile for parts of
  // Windows, or a grey tile with the program's first letter.
  function fallbackIcon(name, system) {
    if (system) {
      return el('span', { class: 'win-ico', 'aria-hidden': 'true' }, el('span'), el('span'), el('span'), el('span'));
    }
    const label = (name || '?').replace(/[^\p{L}\p{N}]/gu, '');
    return el('span', { class: 'letter-ico', 'aria-hidden': 'true', text: (label[0] || '?').toUpperCase() });
  }

  function iconFor(p, name, system) {
    const box = el('span', { class: 'ico-box' }, fallbackIcon(name, system));
    if (!p) return box;
    const show = (u) => {
      if (u) box.replaceChildren(el('img', { class: 'app-ico', alt: '', src: u }));
    };
    if (s.icons.has(p)) show(s.icons.get(p));
    else {
      api.icon(p).then((u) => {
        s.icons.set(p, u);
        show(u);
      });
    }
    return box;
  }

  window.iconFor = iconFor; // also used by the Uninstall page

  // Usage bar
  function drawUsage(d) {
    $('#ram-bar').replaceChildren(
      ...SEG.map((seg) => el('span', { class: `seg-${seg.key}`, title: `${seg.label}: ${fmt.bytes(d[seg.key])}`, style: { width: `${(d[seg.key] / d.total) * 100}%` } })));
    $('#ram-pct').textContent = `${Math.round((d.inUse / d.total) * 100)}%`;
    $('#ram-of').textContent = `of ${fmt.bytes(d.total)} in use`;
    $('#ram-legend').replaceChildren(
      ...SEG.map((seg) => el('div', { class: 'leg' },
        el('span', { class: `dot seg-${seg.key}` }),
        el('span', { text: seg.label }),
        el('span', { class: 'num', text: fmt.bytes(d[seg.key]) }),
        el('span', { class: 'leg-note', text: seg.note }))));
  }

  // Chart
  function drawChart() {
    const c = $('#ram-chart');
    const W = c.clientWidth;
    const H = c.clientHeight;
    if (!W || !H) return;
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(W * dpr)) c.width = Math.round(W * dpr);
    if (c.height !== Math.round(H * dpr)) c.height = Math.round(H * dpr);
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const pad = { l: 4, r: 40, t: 6, b: 6 };
    const cw = W - pad.l - pad.r;
    const ch = H - pad.t - pad.b;
    const ink = darkMode.matches
      ? { grid: '#333333', label: '#a6a6a3', ...look.chart() }
      : { grid: '#e2e2e0', label: '#5f5f5c', ...look.chart() };
    ctx.font = '12px "Segoe UI", sans-serif';
    ctx.textBaseline = 'middle';
    for (const f of [0, 0.5, 1]) {
      const y = pad.t + ch * (1 - f);
      ctx.strokeStyle = ink.grid;
      ctx.beginPath();
      ctx.moveTo(pad.l, Math.round(y) + 0.5);
      ctx.lineTo(pad.l + cw, Math.round(y) + 0.5);
      ctx.stroke();
      ctx.fillStyle = ink.label;
      ctx.fillText(`${f * 100}%`, pad.l + cw + 8, y);
    }
    const h = s.history;
    if (h.length < 2) return;
    const x = (i) => pad.l + cw - (h.length - 1 - i) * (cw / (HISTORY - 1));
    const y = (v) => pad.t + ch * (1 - v);
    ctx.beginPath();
    ctx.moveTo(x(0), y(0));
    h.forEach((v, i) => ctx.lineTo(x(i), y(v)));
    ctx.lineTo(x(h.length - 1), y(0));
    ctx.closePath();
    ctx.fillStyle = ink.fill;
    ctx.fill();
    ctx.beginPath();
    h.forEach((v, i) => (i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v))));
    ctx.strokeStyle = ink.line;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  async function tick() {
    const q = await api.ramQuick();
    const used = (q.total - q.available) / q.total;
    s.history.push(used);
    if (s.history.length > HISTORY) s.history.shift();
    $('#ram-now').textContent = `${fmt.bytes(q.total - q.available)}`;
    drawChart();
  }

  // Commit
  function drawCommit(d) {
    const f = d.committed / d.commitLimit;
    $('#commit-num').textContent = `${fmt.bytes(d.committed)}`;
    const bar = $('#commit-bar');
    bar.style.width = `${Math.min(100, f * 100)}%`;
    bar.className = f > 0.9 ? 'full' : f > 0.8 ? 'high' : '';
    $('#commit-text').textContent =
      `The limit is ${fmt.bytes(d.commitLimit)}: your ${fmt.bytes(d.total)} of RAM plus the page file. Programs can crash if it fills up.`;
  }

  // Programs
  function programRow(g) {
    const name = el('div', { class: 'p-name' });
    const sub = el('div', { class: 'p-sub' });
    const size = el('div', { class: 'p-size' });
    const barFill = el('span');
    const btn = el('button', { class: 'ghost danger small-btn', text: 'End task' });
    btn.addEventListener('click', async () => {
      const g2 = s.rows.get(g.key).g;
      const r = await api.endTask({ name: g2.name, pids: g2.pids, bytes: g2.bytes });
      if (r.cancelled) return;
      $('#ram-status').textContent = r.failed && r.failed.length
        ? `Ended ${r.ended} of ${g2.pids.length} processes of ${g2.name}. Some need administrator rights to end.`
        : `Ended ${g2.name}.`;
    });
    const row = el('div', { class: 'prog' },
      iconFor(g.iconPath, g.name, g.system),
      el('div', { class: 'p-main' }, name, sub),
      el('div', { class: 'p-mem' }, size, el('div', { class: 'p-bar' }, barFill)),
      btn);
    return { row, name, sub, size, barFill, btn, g };
  }

  function renderPrograms(d) {
    const list = $('#prog-list');
    const shown = s.showAll ? d.programs : d.programs.slice(0, 25);
    const keep = new Set();
    const frag = [];
    for (const g of shown) {
      let r = s.rows.get(g.key);
      if (!r) {
        r = programRow(g);
        s.rows.set(g.key, r);
      }
      r.g = g;
      keep.add(g.key);
      r.name.textContent = g.name;
      const procs = g.pids.length > 1 ? `${g.pids.length} processes` : '1 process';
      r.sub.textContent = g.company ? `${g.company}, ${procs}` : procs;
      r.size.textContent = fmt.bytes(g.bytes);
      r.barFill.style.width = `${Math.min(100, (g.bytes / d.total) * 100 * 3)}%`;
      r.btn.disabled = g.protected;
      r.btn.title = g.protected ? g.reason : `End all ${g.name} processes`;
      frag.push(r.row);
    }
    for (const k of [...s.rows.keys()]) if (!keep.has(k)) s.rows.delete(k);
    list.replaceChildren(...frag);
    $('#prog-count').textContent = `${d.programs.length} programs`;
    const more = $('#prog-more');
    more.hidden = d.programs.length <= 25;
    more.textContent = s.showAll ? 'Show fewer' : `Show all ${d.programs.length}`;
  }

  $('#prog-more').addEventListener('click', () => {
    s.showAll = !s.showAll;
    if (s.latest) renderPrograms(s.latest);
  });

  // Startup
  async function loadStartup() {
    const r = await api.startupList();
    const box = $('#startup-list');
    if (r.error) {
      box.replaceChildren(el('div', { class: 'muted small pad', text: r.error }));
      return;
    }
    s.startup = r.items.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
    box.replaceChildren(
      ...s.startup.map((it) => {
        const sw = el('input', { type: 'checkbox', class: 'switch', 'aria-label': `Start ${it.name} with Windows` });
        sw.checked = it.enabled;
        sw.addEventListener('change', async () => {
          sw.disabled = true;
          const res = await api.startupSet(it, sw.checked);
          sw.disabled = false;
          if (res.error) {
            sw.checked = !sw.checked;
            $('#ram-status').textContent = res.error;
            return;
          }
          it.enabled = sw.checked;
          $('#ram-status').textContent = `${it.name} will ${it.enabled ? 'now' : 'no longer'} start with Windows.`;
          updateStartupCount();
          if (s.latest) renderAdvice(s.latest);
        });
        return el('div', { class: 'st-row', title: it.command },
          iconFor(it.target, it.name, false),
          el('div', { class: 'p-main' },
            el('div', { class: 'p-name' }, it.name.replace(/_[0-9A-F]{16,}$/i, ''), it.scope === 'machine' ? el('span', { class: 'badge', text: 'all users' }) : null),
            el('div', { class: 'p-sub', text: it.target || it.command })),
          sw);
      })
    );
    updateStartupCount();
    if (s.latest) renderAdvice(s.latest);
  }

  function updateStartupCount() {
    if (!s.startup) return;
    const on = s.startup.filter((i) => i.enabled).length;
    $('#startup-count').textContent = `${on} of ${s.startup.length} on`;
  }

  // Advice
  function renderAdvice(d) {
    const tips = [];
    const avail = d.total - d.inUse;
    const commitF = d.committed / d.commitLimit;
    if (avail / d.total < 0.12) {
      tips.push({ level: 'warn', title: 'RAM is almost full.',
        text: `Only ${fmt.bytes(avail)} of ${fmt.bytes(d.total)} is left. Windows is moving memory to disk to cope, which slows everything down. Closing a program or two will help.` });
    }
    if (commitF > 0.85) {
      tips.push({ level: 'warn', title: 'Close to the memory limit.',
        text: `Programs have reserved ${fmt.bytes(d.committed)} of the ${fmt.bytes(d.commitLimit)} limit. If it runs out, apps can crash. Close something, or let Windows manage the page file size.` });
    }
    const top = d.programs.find((g) => !g.protected);
    if (top && top.bytes / d.total > 0.12) {
      const browser = BROWSERS.test(top.exe);
      tips.push({ level: 'info', title: `${top.name} is using ${fmt.bytes(top.bytes)}.`,
        text: `That is ${Math.round((top.bytes / d.total) * 100)}% of your RAM, across ${top.pids.length} process${top.pids.length === 1 ? '' : 'es'}.` +
          (browser ? ' Closing tabs helps most.' : '') });
    }
    if (s.startup) {
      const on = s.startup.filter((i) => i.enabled).length;
      if (on >= 5) {
        tips.push({ level: 'info', title: `${on} apps start with Windows.`,
          text: 'You can turn off the ones you don\'t need straight away under Startup apps.' });
      }
    }
    if (d.total < 12 * 2 ** 30) {
      tips.push({ level: 'info', title: `This PC has ${fmt.bytes(d.total)} of RAM.`,
        text: 'That\'s tight for a game with a browser and Discord open. "RAM cleaner" tools don\'t fix it, they just push memory out to disk. More RAM does.' });
    }
    if (d.standby / d.total > 0.15) {
      tips.push({ level: 'good', title: `${fmt.bytes(d.standby)} is cached.`,
        text: 'Windows keeps recent files in spare RAM and gives it back the moment a program needs it. Leave it alone.' });
    }
    if (!tips.length) {
      tips.push({ level: 'good', title: 'Nothing to fix.', text: 'There\'s enough free memory and no program is using an unusual amount.' });
    }
    $('#ram-advice').replaceChildren(
      ...tips.slice(0, 4).map((t) =>
        el('div', { class: `advice-row ${t.level}` }, el('span', { class: 'tip-title', text: t.title }), ` ${t.text}`))
    );
  }

  // Wiring
  function update(d) {
    s.latest = d;
    if (!s.visible) return;
    drawUsage(d);
    drawCommit(d);
    renderPrograms(d);
    renderAdvice(d);
  }

  api.onRam(update);

  window.pageHooks = window.pageHooks || {};
  window.pageHooks.ram = {
    async show() {
      if (s.visible) return;
      s.visible = true;
      tick();
      s.timer = setInterval(tick, 1000);
      const first = await api.ramStart();
      if (first) update(first);
      if (!s.startup) loadStartup();
    },
    hide() {
      if (!s.visible) return;
      s.visible = false;
      clearInterval(s.timer);
      api.ramStop();
    },
  };
  darkMode.addEventListener('change', () => s.visible && drawChart());
  window.addEventListener('look', () => s.visible && drawChart());
  new ResizeObserver(() => s.visible && drawChart()).observe($('#ram-chart'));
})();
