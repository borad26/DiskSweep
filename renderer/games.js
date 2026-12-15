/* global api, fmt, el, $, refreshDrives */
// Games page: installed games, Steam leftovers, and before/after tracking of an install.
(() => {
  const s = { busy: false, tracking: null, games: [], leftovers: [], glSel: new Set(), result: null, trSel: new Set() };

  const bar = $('#games-progress');
  function progress(mode, f = 0) {
    bar.className = `progress${mode === 'off' ? '' : ' active'}${mode === 'indeterminate' ? ' indeterminate' : ''}`;
    bar.firstElementChild.style.width = mode === 'determinate' ? `${Math.min(100, f * 100)}%` : '';
  }
  const status = (t) => ($('#games-status').textContent = t);

  function ago(ms) {
    if (!ms) return 'never played';
    const d = (Date.now() - ms) / 86400e3;
    if (d < 1) return 'played today';
    if (d < 2) return 'played yesterday';
    if (d < 60) return `played ${Math.floor(d)} days ago`;
    if (d < 730) return `played ${Math.floor(d / 30)} months ago`;
    return `played ${Math.floor(d / 365)} years ago`;
  }
  const when = (ms) => new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  // Loading
  async function load() {
    status('Reading your games…');
    const r = await api.gamesList();
    s.games = r.games;
    s.leftovers = r.leftovers;
    s.tracking = r.tracking;
    s.glSel.clear();
    renderTrackCard();
    renderGames();
    renderLeftovers();
    status('');
  }

  // Tracking
  function renderTrackCard() {
    const card = $('#track-card');
    if (!s.tracking) {
      const input = el('input', { type: 'text', class: 'track-name', placeholder: 'Name of the game (optional)', maxlength: '60' });
      card.replaceChildren(
        el('div', { class: 'tc-main' },
          el('div', { class: 'tc-title', text: 'About to install a game?' }),
          el('div', { class: 'muted', text: 'Press Start tracking before you download it. DiskSweep notes how big every folder is, which takes about a minute, and then you can close it. Once you’ve uninstalled the game, even weeks later, come back here to see what it left behind.' }),
          input),
        el('div', { class: 'tc-side' },
          el('button', { class: 'primary', text: 'Start tracking', onclick: () => startTracking(input.value.trim()) })));
      return;
    }
    const t = s.tracking;
    const drive = (typeof state !== 'undefined' && state.drives) || [];
    const freeNow = drive.reduce((a, d) => a + d.free, 0);
    card.replaceChildren(
      el('div', { class: 'tc-main' },
        el('div', { class: 'tc-title', text: t.label ? `Tracking ${t.label}` : 'Tracking your drive' }),
        el('div', { class: 'muted', text: `Since ${when(t.startedAt)}. Free space then: ${fmt.bytes(t.free)}${freeNow ? `, now: ${fmt.bytes(freeNow)}` : ''}.` }),
        el('div', { class: 'muted small', text: 'Press Check what’s left once the game is uninstalled. You can check as often as you like.' })),
      el('div', { class: 'tc-side' },
        el('button', { class: 'primary', text: 'Check what’s left', onclick: checkTracking }),
        el('button', { class: 'ghost', text: 'Stop tracking', onclick: stopTracking })));
  }

  function setBusy(on, label) {
    s.busy = on;
    for (const b of document.querySelectorAll('#track-card button')) b.disabled = on;
    if (on) {
      progress('indeterminate');
      status(label);
    } else {
      progress('determinate', 1);
      setTimeout(() => !s.busy && progress('off'), 700);
    }
  }

  api.onGamesProgress((p) => {
    if (!s.busy) return;
    status(`Measuring your drive… ${fmt.count(p.files)} files, ${fmt.bytes(p.bytes)} so far. ${p.current || ''}`);
  });

  async function startTracking(label) {
    if (s.busy) return;
    setBusy(true, 'Measuring your drive…');
    const r = await api.trackStart(label);
    setBusy(false);
    if (r.error || r.cancelled) {
      status(r.error || 'Stopped.');
      return;
    }
    s.tracking = r.status;
    s.result = null;
    $('#track-results').hidden = true;
    renderTrackCard();
    status(`Tracking started: measured ${fmt.count(r.files)} files. You can close DiskSweep now and install your game.`);
  }

  async function stopTracking() {
    await api.trackStop();
    s.tracking = null;
    s.result = null;
    $('#track-results').hidden = true;
    renderTrackCard();
    status('Tracking stopped.');
  }

  async function checkTracking() {
    if (s.busy) return;
    setBusy(true, 'Measuring your drive again…');
    const r = await api.trackCheck();
    setBusy(false);
    if (r.error || r.cancelled) {
      status(r.error || 'Stopped.');
      return;
    }
    s.result = r;
    s.trSel.clear();
    for (const c of r.changes) if (c.kind === 'clean') s.trSel.add(c.path);
    renderResults();
    status(`Checked in ${fmt.duration(r.elapsed)}.`);
    load();
  }

  const KIND = {
    clean: { badge: 'safe to delete', cls: 'ok' },
    cleaner: { badge: 'use the Cleaner', cls: '' },
    game: { badge: 'installed game', cls: 'warn' },
    bin: { badge: 'Recycle Bin', cls: '' },
    windows: { badge: 'Windows', cls: '' },
    look: { badge: 'check yourself', cls: 'warn' },
    saves: { badge: 'contains saves', cls: 'warn' },
  };

  function renderResults() {
    const r = s.result;
    const box = $('#track-results');
    box.hidden = false;
    const lost = r.freeBefore - r.freeNow;
    const head = el('div', { class: 'tr-head' },
      el('div', { class: 'card-label', text: r.label ? `What changed since you started tracking ${r.label}` : 'What changed since you started tracking' }),
      el('div', { class: 'tr-sum', text: `You had ${fmt.bytes(r.freeBefore)} free then and ${fmt.bytes(r.freeNow)} now, so ${fmt.bytes(Math.abs(lost))} ${lost > 0 ? 'less' : 'more'}.` }),
      r.removedGames.length ? el('div', { class: 'muted small', text: `Uninstalled since then: ${r.removedGames.join(', ')}.` }) : null,
      r.addedGames.length ? el('div', { class: 'muted small', text: `Installed since then: ${r.addedGames.join(', ')}.` }) : null);

    if (!r.changes.length) {
      box.replaceChildren(head, el('div', { class: 'tr-empty', text: 'Nothing grew by more than 20 MB. You got your space back.' }));
      return;
    }
    const rows = r.changes.map((c) => {
      const k = KIND[c.kind] || KIND.look;
      const cb = c.kind === 'clean' ? el('input', { type: 'checkbox', 'aria-label': `Select ${c.label}` }) : el('span', { class: 'tr-nocb' });
      if (c.kind === 'clean') {
        cb.checked = s.trSel.has(c.path);
        cb.addEventListener('change', () => {
          if (cb.checked) s.trSel.add(c.path);
          else s.trSel.delete(c.path);
          updateTrackSel();
        });
      }
      const actions = [el('button', { class: 'ghost small-btn', text: 'Show', onclick: () => api.reveal(c.path) })];
      if (c.kind === 'game' && c.appid) actions.push(el('button', { class: 'ghost small-btn', text: 'Uninstall in Steam', onclick: () => api.uninstallGame(c.appid) }));
      if (c.kind === 'cleaner') actions.push(el('button', { class: 'ghost small-btn', text: 'Open Cleaner', onclick: () => document.querySelector('[data-tab="clean"]').click() }));
      if (c.kind === 'bin') {
        actions.push(el('button', {
          class: 'ghost small-btn', text: 'Empty Recycle Bin',
          onclick: async () => {
            const res = await api.emptyBin(c.after);
            if (!res.cancelled) refreshDrives();
          },
        }));
      }
      return el('label', { class: 'track-row', 'data-kind': c.kind },
        cb,
        el('div', { class: 'tr-main' },
          el('div', { class: 'tr-top' },
            el('span', { class: 'tr-label', text: c.label }),
            c.isNew ? el('span', { class: 'badge', text: 'new' }) : null),
          el('div', { class: 'tr-path', title: c.path, text: c.path }),
          c.tip ? el('div', { class: 'tr-tip', text: c.tip }) : null),
        el('span', { class: `lbadge ${k.cls}`, text: k.badge }),
        el('div', { class: 'tr-size', text: `+${fmt.bytes(c.delta)}` }),
        el('div', { class: 'tr-act' }, ...actions));
    });
    const other = Math.max(0, (r.freeBefore - r.freeNow) - r.listed);
    const parts = [head,
      el('div', { class: 'tr-list' }, ...rows),
      other > 200 * 1024 * 1024
        ? el('div', { class: 'muted small tr-other', text: `About ${fmt.bytes(other)} more is spread over many small changes, or in places DiskSweep can’t read without administrator rights.` })
        : null,
      el('div', { class: 'gp-foot' },
        el('span', { id: 'tr-sel', class: 'muted small' }),
        el('button', { id: 'tr-delete', class: 'primary danger-fill', text: 'Delete selected…', onclick: deleteTracked }))];
    box.replaceChildren(...parts.filter(Boolean));
    updateTrackSel();
  }

  function updateTrackSel() {
    const items = s.result.changes.filter((c) => s.trSel.has(c.path));
    const n = items.length;
    $('#tr-sel').textContent = n ? `${n} selected, ${fmt.bytes(items.reduce((a, c) => a + c.after, 0))}` : 'Nothing selected';
    $('#tr-delete').disabled = n === 0;
  }

  async function deleteTracked() {
    const items = s.result.changes.filter((c) => s.trSel.has(c.path)).map((c) => ({ path: c.path, size: c.after, label: c.label }));
    const r = await api.deleteGameLeftovers({ items });
    if (r.cancelled) {
      if (r.refused) status('Those folders are no longer safe to delete: the game is installed again, or they hold saves.');
      return;
    }
    const gone = new Set(r.moved);
    s.result.changes = s.result.changes.filter((c) => !gone.has(c.path));
    for (const p of gone) s.trSel.delete(p);
    renderResults();
    status(doneText(r));
    refreshDrives();
    load();
  }

  function doneText(r) {
    const n = `${r.moved.length} item${r.moved.length === 1 ? '' : 's'}`;
    const did = r.mode === 'delete' ? `Permanently deleted ${n}.` : `Moved ${n} to the Recycle Bin.`;
    return did + (r.failed.length ? ` ${r.failed.length} could not be removed (in use or no permission).` : '');
  }

  // Steam leftovers
  function renderLeftovers() {
    const list = s.leftovers;
    const total = list.reduce((a, l) => a + l.size, 0);
    $('#gl-total').textContent = list.length ? `${fmt.count(list.length)} items, ${fmt.bytes(total)}` : '';
    if (!list.length) {
      $('#gl-list').replaceChildren(el('div', { class: 'tr-empty', text: 'Nothing. Your uninstalled Steam games didn’t leave anything.' }));
    } else {
      $('#gl-list').replaceChildren(...list.map((l) => {
        const hasSaves = l.saves && l.saves.length;
        if (hasSaves) {
          return el('div', { class: 'gl-row saves' },
            el('span', { class: 'tr-nocb' }),
            el('div', { class: 'tr-main' },
              el('div', { class: 'tr-top' },
                el('span', { class: 'tr-label', text: l.game || `Steam game ${l.appid}` }),
                el('span', { class: 'lbadge warn', text: 'contains saves' })),
              el('div', { class: 'tr-path', title: l.path, text: l.path }),
              el('div', { class: 'tr-tip', text: `Your progress is in here (for example ${l.saves[0]}). DiskSweep won\u2019t delete it. If you\u2019re sure you won\u2019t play again, back it up first and delete it yourself.` })),
            el('div', { class: 'tr-size', text: fmt.bytes(l.size) }),
            el('div', { class: 'tr-act' }, el('button', { class: 'ghost small-btn', text: 'Show', onclick: () => api.reveal(l.path) })));
        }
        const cb = el('input', { type: 'checkbox', 'aria-label': `Select ${l.path}` });
        cb.checked = s.glSel.has(l.path);
        cb.addEventListener('change', () => {
          if (cb.checked) s.glSel.add(l.path);
          else s.glSel.delete(l.path);
          updateGlSel();
        });
        return el('label', { class: 'gl-row' },
          cb,
          el('div', { class: 'tr-main' },
            el('span', { class: 'tr-label', text: l.game || `Steam game ${l.appid}` }),
            el('div', { class: 'tr-path', title: l.path, text: `${l.what} in ${l.path}` })),
          el('div', { class: 'tr-size', text: fmt.bytes(l.size) }),
          el('div', { class: 'tr-act' }, el('button', { class: 'ghost small-btn', text: 'Show', onclick: (e) => { e.preventDefault(); api.reveal(l.path); } })));
      }));
    }
    updateGlSel();
  }

  function updateGlSel() {
    const items = s.leftovers.filter((l) => s.glSel.has(l.path));
    $('#gl-sel').textContent = items.length ? `${items.length} selected, ${fmt.bytes(items.reduce((a, l) => a + l.size, 0))}` : 'Nothing selected';
    $('#gl-delete').disabled = items.length === 0;
  }

  $('#gl-delete').addEventListener('click', async () => {
    const items = s.leftovers.filter((l) => s.glSel.has(l.path) && !(l.saves && l.saves.length)).map((l) => ({ path: l.path, size: l.size, label: `${l.game || 'Steam game ' + l.appid} (${l.what})` }));
    const r = await api.deleteGameLeftovers({ items });
    if (r.cancelled) {
      if (r.refused) status('Those folders hold saves or are in use by an installed game, so they were kept.');
      return;
    }
    status(doneText(r) + (r.refused ? ` ${r.refused} kept because they hold saves.` : ''));
    refreshDrives();
    load();
  });

  // Installed games
  function renderGames() {
    const total = s.games.reduce((a, g) => a + g.size, 0);
    $('#games-total').textContent = s.games.length ? `${s.games.length} games, ${fmt.bytes(total)}` : '';
    if (!s.games.length) {
      $('#games-list').replaceChildren(el('div', { class: 'tr-empty', text: 'No Steam or Epic games found.' }));
      return;
    }
    const max = Math.max(...s.games.map((g) => g.size), 1);
    $('#games-list').replaceChildren(...s.games.map((g) => el('div', { class: 'game-row' },
      el('div', { class: 'tr-main' },
        el('div', { class: 'tr-top' },
          el('span', { class: 'tr-label', text: g.name }),
          el('span', { class: 'badge', text: g.launcher }),
          g.downloading ? el('span', { class: 'badge close', text: g.progress != null ? `Downloading ${Math.round(g.progress * 100)}%` : 'Downloading' }) : null),
        el('div', { class: 'tr-path', text: `${ago(g.lastPlayed)}${g.path ? `, ${g.path}` : ''}` })),
      el('div', { class: 'g-bar' }, el('span', { style: { width: `${(g.size / max) * 100}%` } })),
      el('div', { class: 'tr-size', text: fmt.bytes(g.size) }),
      el('div', { class: 'tr-act' },
        g.path ? el('button', { class: 'ghost small-btn', text: 'Show', onclick: () => api.reveal(g.path) }) : null,
        g.launcher === 'Steam'
          ? el('button', { class: 'ghost small-btn', text: 'Uninstall', title: 'Opens Steam’s uninstall window', onclick: () => api.uninstallGame(g.appid) })
          : null))));
  }

  $('#games-refresh').addEventListener('click', () => !s.busy && load());

  // Self-test
  window.__selftestGamesStart = async () => {
    await load();
    await startTracking('Black Ops 3');
  };
  window.__selftestGamesCheck = async () => {
    await checkTracking();
    await load();
  };

  let loaded = false;
  window.pageHooks = window.pageHooks || {};
  window.pageHooks.games = {
    show() {
      if (!loaded && !s.busy) {
        loaded = true;
        load();
      }
    },
    hide() {},
  };
})();
