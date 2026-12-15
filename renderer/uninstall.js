/* global api, fmt, el, $, refreshDrives */
// Uninstall page: installed programs, the running uninstall, and what it left behind.
(() => {
  const s = { programs: [], removed: [], job: null, result: null, sel: new Set(), loading: false, sizing: 0 };
  const say = (t) => ($('#un-status').textContent = t);
  const bar = $('#un-progress');
  const progress = (on) => (bar.className = `progress${on ? ' active indeterminate' : ''}`);
  const plural = (n, w) => `${fmt.count(n)} ${w}${n === 1 ? '' : 's'}`;

  // The list
  async function load() {
    if (s.loading) return;
    s.loading = true;
    say('Reading installed programs…');
    const r = await api.uninstList();
    s.loading = false;
    if (r.error) {
      say(r.error);
      return;
    }
    s.programs = r.programs;
    s.removed = r.removed;
    say('');
    render();
    renderRemoved();
    measure();
  }

  // Many programs don't say how big they are, so measure those one by one.
  async function measure() {
    const run = ++s.sizing;
    for (const p of s.programs.filter((x) => x.size == null && x.dir && !x.system)) {
      const size = await api.uninstSize(p.id);
      if (run !== s.sizing) return;
      if (size) p.size = size;
      const cell = p.row && p.row.querySelector('.tr-size');
      if (cell) cell.textContent = size ? fmt.bytes(size) : '';
    }
    if (run === s.sizing && $('#un-sort').value === 'size') render();
  }

  function render() {
    const q = $('#un-filter').value.trim().toLowerCase();
    const showSystem = $('#un-system').checked;
    const list = s.programs.filter((p) => (showSystem || !p.system) && (!q || `${p.name} ${p.publisher}`.toLowerCase().includes(q)));
    const bySize = $('#un-sort').value === 'size';
    list.sort((a, b) => (bySize ? (b.size || 0) - (a.size || 0) : 0) || a.name.localeCompare(b.name));
    const hidden = s.programs.filter((p) => p.system).length;
    $('#un-count').textContent = `${plural(list.length, 'program')}${!showSystem && hidden ? `, ${hidden} drivers and Windows parts hidden` : ''}`;
    $('#un-list').replaceChildren(...(list.length ? list.map(row) : [el('div', { class: 'tr-empty', text: 'No programs match.' })]));
  }

  function row(p) {
    const sub = [p.publisher, p.version && `version ${p.version}`, p.dir].filter(Boolean).join(', ');
    p.row = el('div', { class: 'un-row' },
      window.iconFor(p.icon, p.name, false),
      el('div', { class: 'tr-main' },
        el('div', { class: 'tr-top' },
          el('span', { class: 'tr-label', text: p.name }),
          p.source !== 'Windows' ? el('span', { class: 'badge', text: p.source }) : null,
          p.system ? el('span', { class: 'badge', text: 'driver or Windows part' }) : null),
        el('div', { class: 'tr-path', title: sub, text: sub })),
      el('div', { class: 'tr-size', text: p.size ? fmt.bytes(p.size) : '' }),
      el('div', { class: 'tr-act' },
        p.dir ? el('button', { class: 'ghost small-btn', text: 'Show', onclick: () => api.reveal(p.dir) }) : null,
        el('button', { class: 'ghost small-btn un-go', text: 'Uninstall…', onclick: () => start(p) })));
    p.row.querySelector('.un-go').disabled = Boolean(s.job);
    return p.row;
  }

  // Uninstalling
  async function start(p) {
    if (s.job) return;
    const r = await api.uninstStart(p.id);
    if (r.cancelled) return;
    if (r.error) {
      say(r.error);
      return;
    }
    s.job = { id: p.id, name: p.name, via: r.via };
    s.result = null;
    say('');
    renderJob();
    render();
    wait(s.job);
  }

  const HOW = {
    own: 'Follow the steps in its uninstall window. If Windows asks for permission, that is the uninstaller asking.',
    Steam: 'Confirm in the Steam window. If Steam was closed, it may take a moment to open.',
    Epic: 'In the Epic Games Launcher, open your Library, press the three dots on the game and choose Uninstall.',
  };

  // Looks every few seconds whether the program is gone, then checks what's left.
  async function wait(job) {
    while (s.job === job) {
      await new Promise((r) => setTimeout(r, 2500));
      if (s.job !== job) return;
      const st = await api.uninstState(job.id);
      if (s.job !== job) return;
      if (!st.installed) {
        await new Promise((r) => setTimeout(r, 4000)); // uninstallers often finish deleting after that
        if (s.job === job) await check(job.id, job.name);
        return;
      }
    }
  }

  function renderJob() {
    const box = $('#un-job');
    if (!s.job) {
      if (!s.result) box.hidden = true;
      return;
    }
    const job = s.job;
    box.hidden = false;
    progress(true);
    box.replaceChildren(
      el('div', { class: 'tc-title', text: `Uninstalling ${job.name}` }),
      el('div', { class: 'muted', text: HOW[job.via] }),
      el('div', { class: 'muted small', text: 'DiskSweep notices when it is finished and then looks for what was left behind.' }),
      el('div', { class: 'gp-foot' },
        el('button', { class: 'ghost', text: 'I didn’t uninstall it', onclick: () => { finish(); say('Nothing was changed by DiskSweep.'); } }),
        el('button', { class: 'ghost', text: 'It’s finished, check now', onclick: () => check(job.id, job.name) })));
  }

  function finish() {
    s.job = null;
    progress(false);
    renderJob();
    render();
  }

  async function check(id, name) {
    const job = s.job;
    progress(true);
    say(`Looking for what ${name} left behind…`);
    const r = await api.uninstCheck(id);
    if (job && s.job !== job) return; // cancelled meanwhile
    if (r.error || r.installed) {
      say(r.error || `${name} is still installed, so nothing is offered for deletion.`);
      if (!job) progress(false);
      return;
    }
    s.result = r;
    s.sel = new Set(r.items.filter((i) => i.suggested).map((i) => i.path));
    s.job = null;
    progress(false);
    say('');
    renderResult();
    refreshDrives();
    load();
  }

  const KIND = {
    program: 'Program folder',
    steam: 'Steam files',
    elsewhere: 'Program folder',
    data: 'Settings and data',
    personal: 'Your files for this program',
  };
  const TIP = {
    program: 'What the uninstaller didn’t delete.',
    steam: 'Kept by Steam for this game.',
    elsewhere: 'Installed outside the usual places. Look inside before you delete it.',
    data: 'Settings, sign-ins and things the program saved, such as messages or projects. You lose them if you delete this.',
    personal: 'In your Documents or Saved Games. Look inside before you delete it.',
  };

  function renderResult() {
    const r = s.result;
    const box = $('#un-job');
    box.hidden = false;
    const head = [
      el('div', { class: 'gp-head' },
        el('div', { class: 'card-label', text: `Left behind by ${r.name}` }),
        el('button', { class: 'ghost small-btn', text: 'Close', onclick: () => close(r.id) })),
    ];
    if (!r.items.length) {
      box.replaceChildren(...head, el('div', { class: 'sec-clean', text: r.deleted ? 'Nothing else was found.' : 'Nothing found. It cleaned up after itself.' }));
      return;
    }
    const rows = r.items.map((i) => {
      let cb = el('span', { class: 'tr-nocb' });
      if (!i.protected) {
        cb = el('input', { type: 'checkbox', 'aria-label': `Select ${i.path}` });
        cb.checked = s.sel.has(i.path);
        cb.addEventListener('change', () => {
          if (cb.checked) s.sel.add(i.path);
          else s.sel.delete(i.path);
          updateSel();
        });
      }
      return el(i.protected ? 'div' : 'label', { class: 'un-left sec-row' },
        cb,
        el('div', { class: 'tr-main' },
          el('span', { class: 'tr-label', text: i.what || KIND[i.kind] }),
          el('div', { class: 'tr-path', title: i.path, text: i.path }),
          el('div', { class: 'tr-tip', text: i.protected ? `Looks like saves or profiles are in here (for example ${i.saves[0]}), so DiskSweep won’t delete it.` : TIP[i.kind] })),
        i.protected ? el('span', { class: 'lbadge warn', text: 'may contain saves' })
          : i.suggested ? el('span', { class: 'lbadge ok', text: 'leftover' })
            : el('span', { class: 'lbadge warn', text: 'check yourself' }),
        el('div', { class: 'tr-size', text: fmt.bytes(i.size) }),
        el('div', { class: 'tr-act' }, el('button', { class: 'ghost small-btn', text: 'Show', onclick: (e) => { e.preventDefault(); api.reveal(i.path); } })));
    });
    box.replaceChildren(...head, el('div', { class: 'sec-list' }, ...rows),
      el('div', { class: 'gp-foot' },
        el('span', { id: 'un-sel', class: 'muted small' }),
        el('button', { id: 'un-delete', class: 'primary danger-fill', text: 'Delete selected…', onclick: remove })));
    updateSel();
  }

  function updateSel() {
    const items = s.result.items.filter((i) => s.sel.has(i.path));
    $('#un-sel').textContent = items.length ? `${items.length} selected, ${fmt.bytes(items.reduce((a, i) => a + i.size, 0))}` : 'Nothing selected';
    $('#un-delete').disabled = !items.length;
  }

  async function remove() {
    const res = s.result;
    const r = await api.uninstDelete({ id: res.id, paths: [...s.sel] });
    if (r.cancelled) {
      if (r.refused) say('Those folders are no longer safe to delete. The program may be installed again.');
      return;
    }
    const gone = new Set(r.moved);
    res.items = res.items.filter((i) => !gone.has(i.path));
    res.deleted = true;
    for (const p of gone) s.sel.delete(p);
    renderResult();
    const n = plural(r.moved.length, 'folder');
    say((r.mode === 'delete' ? `Permanently deleted ${n}.` : `Moved ${n} to the Recycle Bin.`) +
      (r.failed.length ? ` ${r.failed.length} could not be removed, because a file is in use or Windows needs administrator rights.` : ''));
    refreshDrives();
  }

  async function close(id) {
    s.result = null;
    $('#un-job').hidden = true;
    await api.uninstDismiss(id);
    s.removed = s.removed.filter((x) => x.id !== id);
    renderRemoved();
  }

  // Removed outside DiskSweep
  function renderRemoved() {
    const box = $('#un-removed');
    const list = s.removed.filter((r) => !s.result || r.id !== s.result.id);
    box.hidden = !list.length;
    $('#un-removed-list').replaceChildren(...list.map((r) => el('div', { class: 'sec-row' },
      el('div', { class: 'tr-main' },
        el('span', { class: 'tr-label', text: r.name }),
        el('div', { class: 'tr-path', text: `Noticed ${fmt.date(r.gone)}` })),
      el('div', { class: 'tr-act' },
        el('button', { class: 'ghost small-btn', text: 'Ignore', onclick: () => close2(r.id) }),
        el('button', { class: 'ghost small-btn', text: 'Check what’s left', onclick: () => !s.job && check(r.id, r.name) })))));
  }
  async function close2(id) {
    await api.uninstDismiss(id);
    s.removed = s.removed.filter((x) => x.id !== id);
    renderRemoved();
  }

  $('#un-filter').addEventListener('input', render);
  $('#un-sort').addEventListener('change', render);
  $('#un-system').addEventListener('change', render);
  $('#un-refresh').addEventListener('click', load);
  $('#un-settings').addEventListener('click', () => api.uninstSettings());

  window.__selftestUninstall = async (name) => {
    await load();
    await start(s.programs.find((p) => p.name === name));
    for (let i = 0; i < 60 && !s.result; i++) await new Promise((r) => setTimeout(r, 500));
    await new Promise((r) => setTimeout(r, 1500));
  };

  let loaded = false;
  window.pageHooks = window.pageHooks || {};
  window.pageHooks.un = {
    show() {
      if (loaded) return;
      loaded = true;
      load();
    },
    hide() {},
  };
  api.version().then((v) => ($('#app-version').textContent = v));
})();
