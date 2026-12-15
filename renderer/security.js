/* global api, fmt, el, $ */
// Security page: Microsoft Defender status, scans, threats found and history, plus
// DiskSweep's own check for suspicious files.
(() => {
  const s = { busy: null, status: null, scan: null, sel: new Set(), started: 0, timer: null };

  const bar = $('#sec-progress');
  const progress = (on) => (bar.className = `progress${on ? ' active indeterminate' : ''}`);
  const say = (t) => ($('#sec-status').textContent = t);
  const DAY = 86400e3;

  function ago(ms) {
    if (!ms) return 'never';
    const d = (Date.now() - ms) / DAY;
    if (d < 1) return 'in the last 24 hours';
    if (d < 2) return 'yesterday';
    if (d < 60) return `${Math.floor(d)} days ago`;
    return `${Math.floor(d / 30)} months ago`;
  }

  // Status
  async function loadStatus() {
    s.status = await api.secStatus();
    renderStatus();
    renderHistory();
  }

  function verdict(st) {
    if (st.error) return { cls: 'bad', title: 'Microsoft Defender isn’t answering', text: st.error };
    const passive = st.mode && !/^normal$/i.test(st.mode);
    const other = st.products.filter((p) => !/defender/i.test(p));
    if (passive && other.length) return { cls: 'mid', title: `${other.join(', ')} is your antivirus`, text: 'Defender is in the background, so scans from here may not work. Use your antivirus program’s own scan.' };
    if (!st.enabled || !st.realtime) return { cls: 'bad', title: 'Real-time protection is off', text: 'New files aren’t checked as they arrive. Turn it on in Windows Security.' };
    if (Date.now() - st.defsUpdated > 4 * DAY) return { cls: 'mid', title: 'Virus definitions are old', text: 'Defender is on, but it may miss recent threats until you update.' };
    return { cls: 'good', title: 'Microsoft Defender is on', text: 'New files are checked as they arrive.' };
  }

  function renderStatus() {
    const st = s.status;
    const v = verdict(st);
    const facts = st.error ? [] : [
      ['Definitions updated', ago(st.defsUpdated)],
      ['Last quick scan', ago(st.lastQuick)],
      ['Last full scan', ago(st.lastFull)],
    ];
    $('#sec-card').className = `panel sec-card ${v.cls}`;
    $('#sec-card').replaceChildren(
      el('div', { class: 'tc-main' },
        el('div', { class: 'tc-title', text: v.title }),
        el('div', { text: v.text }),
        el('div', { class: 'muted', text: facts.map(([k, t]) => `${k} ${t}.`).join(' ') })),
      el('div', { class: 'tc-side' },
        el('button', { class: 'ghost needs-idle', text: 'Update definitions', onclick: update }),
        el('button', { class: 'ghost', text: 'Open Windows Security', onclick: () => api.secOpen() })));
    lock();
  }

  // Scans
  function lock() {
    for (const b of document.querySelectorAll('#tab-sec .needs-idle')) b.disabled = Boolean(s.busy);
    $('#sec-stop').hidden = s.busy !== 'scan' && s.busy !== 'check';
    if (!s.busy && s.scan) updateSel();
  }

  function begin(kind, label) {
    s.busy = kind;
    s.started = Date.now();
    progress(true);
    const tick = () => say(`${label} ${fmt.duration(Date.now() - s.started)}`);
    tick();
    clearInterval(s.timer);
    if (kind === 'scan') s.timer = setInterval(tick, 1000);
    lock();
  }
  function end(text) {
    clearInterval(s.timer);
    s.busy = null;
    progress(false);
    say(text || '');
    lock();
  }

  const LABEL = {
    quick: 'Quick scan running. This usually takes a few minutes.',
    full: 'Full scan running. This can take from 15 minutes to over an hour; keep DiskSweep open.',
    custom: 'Defender is scanning the folder you chose.',
    downloads: 'Defender is scanning your Downloads folder.',
  };

  async function scan(type, target) {
    if (s.busy) return;
    begin('scan', LABEL[type]);
    let r;
    try {
      r = await api.secScan(type, target);
    } catch (err) {
      r = { error: `The scan could not run: ${err.message}` };
    }
    if (r.cancelled) return end('Scan stopped before it finished, so this is not a clean result.');
    if (r.error) return end(r.error);
    s.scan = r;
    s.sel.clear();
    for (const t of r.threats) if (t.canRemove) s.sel.add(t.path);
    renderThreats();
    end(`Scan finished in ${fmt.duration(r.elapsed)}.`);
    return loadStatus();
  }

  async function update() {
    if (s.busy) return;
    begin('update', 'Getting the latest virus definitions from Microsoft…');
    const r = await api.secUpdate();
    end(r.error || 'Virus definitions are up to date.');
    loadStatus();
  }

  const STATE = {
    present: ['still on your PC', 'danger'],
    allowed: ['allowed on this PC', 'warn'],
    quarantined: ['in quarantine', 'ok'],
    removed: ['removed', 'ok'],
    cleaned: ['cleaned', 'ok'],
    blocked: ['blocked', 'ok'],
    gone: ['file is gone', 'ok'],
    unknown: ['check in Windows Security', 'warn'],
  };
  const badge = (state) => {
    const [text, cls] = STATE[state] || STATE.unknown;
    return el('span', { class: `lbadge ${cls}`, text });
  };

  function renderThreats() {
    const box = $('#sec-threats');
    const r = s.scan;
    box.hidden = false;
    const what = { quick: 'Quick scan', full: 'Full scan', custom: 'Folder scan', downloads: 'Downloads scan' }[r.type] || 'Scan';
    const head = el('div', { class: 'gp-head' },
      el('div', { class: 'card-label', text: `${what} result` }),
      r.target ? el('span', { class: 'muted small tr-path', title: r.target, text: r.target }) : null);
    if (!r.threats.length) {
      box.replaceChildren(head, el('div', { class: 'sec-clean', text: 'Defender found no threats.' }));
      return;
    }
    const rows = r.threats.map((t) => {
      let cb = el('span', { class: 'tr-nocb' });
      if (t.canRemove) {
        cb = el('input', { type: 'checkbox', 'aria-label': `Select ${t.path}` });
        cb.checked = s.sel.has(t.path);
        cb.addEventListener('change', () => {
          if (cb.checked) s.sel.add(t.path);
          else s.sel.delete(t.path);
          updateSel();
        });
      }
      return el('label', { class: 'sec-row threat' },
        cb,
        el('div', { class: 'tr-main' },
          el('div', { class: 'tr-top' }, el('span', { class: 'tr-label', text: t.kind }), el('span', { class: 'muted small', text: t.name })),
          el('div', { class: 'tr-path', title: t.path, text: t.path || 'No file given' }),
          t.tip ? el('div', { class: 'tr-tip', text: t.tip }) : null),
        badge(t.state),
        el('div', { class: 'tr-act' }, t.canRemove ? el('button', { class: 'ghost small-btn', text: 'Show', onclick: (e) => { e.preventDefault(); api.reveal(t.path); } }) : null));
    });
    box.replaceChildren(head, ...rows, el('div', { class: 'gp-foot' },
      el('span', { class: 'muted small', text: 'Don’t open these files.' }),
      el('button', { id: 'sec-remove', class: 'primary danger-fill needs-idle', onclick: remove })));
    updateSel();
  }

  function updateSel() {
    const b = $('#sec-remove');
    if (!b) return;
    b.textContent = s.sel.size ? `Let Defender remove ${s.sel.size}…` : 'Let Defender remove…';
    b.disabled = Boolean(s.busy) || !s.sel.size;
  }

  async function remove() {
    if (s.busy || !s.sel.size) return;
    begin('remove', 'Defender is removing the selected files…');
    const r = await api.secRemove([...s.sel]);
    if (r.cancelled) return end('');
    if (r.error) return end(r.error);
    const gone = new Set(r.removed);
    for (const t of s.scan.threats) {
      if (!gone.has(t.path)) continue;
      t.canRemove = false;
      t.state = 'gone';
      s.sel.delete(t.path);
    }
    renderThreats();
    end(`Defender removed ${r.removed.length} file${r.removed.length === 1 ? '' : 's'}.` +
      (r.kept.length ? ` ${r.kept.length} left in place: open Windows Security to handle ${r.kept.length === 1 ? 'it' : 'them'}.` : ''));
    return loadStatus();
  }

  // Suspicious files
  const FROM = { file: 'file', startup: 'starts with Windows', task: 'scheduled task', running: 'running now' };

  api.onSecProgress((p) => {
    if (s.busy !== 'check') return;
    say(p.phase === 'startup' ? 'Reading startup apps and scheduled tasks…'
      : p.phase === 'signatures' ? 'Checking digital signatures…'
        : `Looking at file names… ${fmt.count(p.files)} files. ${p.current}`);
  });

  async function check() {
    if (s.busy) return;
    begin('check', 'Looking for suspicious files…');
    const r = await api.secCheck();
    if (r.cancelled) return end('Check stopped.');
    if (r.error) return end(r.error);
    renderSuspicious(r);
    return end('');
  }

  function renderSuspicious(r) {
    const missed = r.notes.length ? ` Could not read: ${r.notes.join(', ')}.` : '';
    $('#sus-sum').textContent = `${fmt.count(r.files)} file names and ${r.autostarts} auto-starting programs checked.${missed}`;
    if (!r.items.length) {
      $('#sus-list').replaceChildren(el('div', { class: r.notes.length ? 'tr-empty' : 'sec-clean', text: r.notes.length ? 'Nothing unusual in the parts that could be checked.' : 'Nothing unusual found.' }));
      return;
    }
    $('#sus-list').replaceChildren(...r.items.map((i) => el('div', { class: 'sec-row' },
      el('div', { class: 'tr-main' },
        el('div', { class: 'tr-top' }, el('span', { class: 'tr-label', text: i.name }), el('span', { class: 'badge', text: FROM[i.from] })),
        el('div', { class: 'tr-path', title: i.command || i.path, text: i.path }),
        ...i.why.map((w) => el('div', { class: 'tr-tip', text: w }))),
      el('span', { class: 'lbadge warn', text: i.level === 'high' ? 'check this first' : 'worth checking' }),
      el('div', { class: 'tr-act' },
        /^[a-z]:\\/i.test(i.path) ? el('button', { class: 'ghost small-btn', text: 'Show', onclick: () => api.reveal(i.path) }) : null,
        /^[a-z]:\\/i.test(i.path) ? el('button', { class: 'ghost small-btn needs-idle', text: 'Scan with Defender', onclick: () => scan('custom', i.path) }) : null,
        i.from === 'startup' ? el('button', { class: 'ghost small-btn', text: 'Startup apps', onclick: () => document.querySelector('[data-tab="ram"]').click() }) : null))));
  }

  // History
  function renderHistory() {
    const st = s.status;
    const list = $('#sec-history');
    if (st.error || !st.historyOk) {
      list.replaceChildren(el('div', { class: 'tr-empty', text: 'Defender’s history could not be read.' }));
      return;
    }
    if (!st.detections.length) {
      list.replaceChildren(el('div', { class: 'tr-empty', text: 'Defender has no past detections recorded.' }));
      return;
    }
    list.replaceChildren(...st.detections.slice(0, 50).map((d) => {
      const file = d.present[0] || d.files[0] || '';
      return el('div', { class: 'sec-row' },
        el('div', { class: 'tr-main' },
          el('div', { class: 'tr-top' }, el('span', { class: 'tr-label', text: d.kind }), el('span', { class: 'muted small', text: d.name })),
          el('div', { class: 'tr-path', title: d.files.join('\n'), text: `${fmt.date(d.time)}, ${file || 'no file recorded'}${d.files.length > 1 ? ` and ${d.files.length - 1} more` : ''}` }),
          d.tip ? el('div', { class: 'tr-tip', text: d.tip }) : null),
        badge(d.state),
        el('div', { class: 'tr-act' },
          d.state === 'present' ? el('button', { class: 'ghost small-btn needs-idle', text: 'Scan again', onclick: () => scan('custom', file) }) : null));
    }));
  }

  // Wiring
  $('#sec-quick').addEventListener('click', () => scan('quick'));
  $('#sec-full').addEventListener('click', () => scan('full'));
  $('#sec-downloads').addEventListener('click', () => scan('downloads'));
  $('#sec-folder').addEventListener('click', async () => {
    const p = await api.pickFolder();
    if (p) scan('custom', p);
  });
  $('#sec-check').addEventListener('click', check);
  $('#sec-stop').addEventListener('click', () => api.secStop());

  window.__selftestSecurity = async (folder) => {
    await loadStatus();
    await scan('custom', folder);
    await check();
  };

  let loaded = false;
  window.pageHooks = window.pageHooks || {};
  window.pageHooks.sec = {
    show() {
      if (loaded) return;
      loaded = true;
      loadStatus();
    },
    hide() {},
  };
})();
