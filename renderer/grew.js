/* global api, fmt, el, $, state, startScan, navigate */
// What grew: compares two saved scans of the same drive.
(() => {
  const s = { records: [], drive: null, result: null, ask: 0 };
  const status = (t) => ($('#grew-status').textContent = t);
  const when = (ms) => new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const driveKey = (r) => `${r.root}|${r.volume}`;
  const letter = (root) => root.replace(/\\$/, '');

  const BADGE = {
    clean: ['safe to delete', 'ok'],
    cleaner: ['use the Cleaner', ''],
    game: ['installed game', ''],
    bin: ['Recycle Bin', ''],
    windows: ['Windows', ''],
    look: ['check yourself', 'warn'],
  };

  async function load() {
    const keepFrom = $('#grew-from').value;
    const newest = s.records.length ? s.records[s.records.length - 1].id : null;
    s.records = await api.historyList();
    const drives = new Map(s.records.map((r) => [driveKey(r), r])); // the last one per drive wins
    const fresh = s.records.length && s.records[s.records.length - 1].id !== newest;
    if (fresh || !drives.has(s.drive)) s.drive = s.records.length ? driveKey(s.records[s.records.length - 1]) : null;

    const sel = $('#grew-drive');
    sel.replaceChildren(...[...drives].map(([key, r]) => {
      const twins = [...drives.values()].filter((x) => x.root === r.root).length > 1;
      return el('option', { value: key, text: `${letter(r.root)}${twins ? ` (${fmt.bytes(r.total)} drive)` : ''}` });
    }));
    if (s.drive) sel.value = s.drive;
    $('#grew-clear').hidden = !s.records.length;
    fillDates(fresh ? null : keepFrom);
    await compare();
  }

  const ofDrive = () => s.records.filter((r) => driveKey(r) === s.drive);

  function fillDates(keepFrom) {
    const list = ofDrive();
    const option = (r) => el('option', { value: r.id, text: `${when(r.time)}, ${fmt.bytes(r.free)} free` });
    $('#grew-from').replaceChildren(...list.slice(0, -1).reverse().map(option));
    $('#grew-to').replaceChildren(...list.slice(1).reverse().map(option));
    if (list.some((r) => r.id === keepFrom)) $('#grew-from').value = keepFrom;
    $('#grew-filters').hidden = !s.records.length;
    $('#grew-dates').hidden = list.length < 2;
  }

  async function compare() {
    const list = ofDrive();
    const box = $('#grew-list');
    if (list.length < 2) {
      box.replaceChildren(el('div', { class: 'gpanel' }, ...(list.length ? [
        el('div', { class: 'tc-title', text: `First scan of ${letter(list[0].root)} saved on ${when(list[0].time)}` }),
        el('div', { class: 'muted', text: 'Scan it again another day, or after installing something, and the changes show up here.' }),
      ] : [
        el('div', { class: 'tc-title', text: 'No saved scans yet' }),
        el('div', { class: 'muted', text: 'DiskSweep saves the folder sizes each time you scan a whole drive. After the second scan, this page shows what grew and what shrank in between.' }),
      ])));
      return;
    }
    const from = list.find((r) => r.id === $('#grew-from').value);
    const to = list.find((r) => r.id === $('#grew-to').value);
    if (from.time >= to.time) {
      box.replaceChildren(el('div', { class: 'gpanel muted', text: 'Pick an earlier date on the left.' }));
      return;
    }
    const ask = ++s.ask;
    const r = await api.historyCompare(from.id, to.id);
    if (ask !== s.ask) return; // another date was picked meanwhile
    if (r.error) {
      box.replaceChildren(el('div', { class: 'gpanel muted', text: r.error }));
      return;
    }
    const onMap = to.id === list[list.length - 1].id && state.rootId != null && state.savedScan === to.id;
    render(r, letter(to.root), onMap);
  }

  function render(r, drive, onMap) {
    const diff = r.to.free - r.from.free;
    const same = Math.abs(diff) < 1024 * 1024;
    const notes = [];
    if (Math.abs(r.small) >= 100 * 1024 * 1024) {
      notes.push(`Many small changes together ${r.small > 0 ? 'added' : 'freed'} another ${fmt.bytes(Math.abs(r.small))}.`);
    }
    if (Math.abs(r.hidden) >= 200 * 1024 * 1024) {
      notes.push(`Another ${fmt.bytes(Math.abs(r.hidden))} was ${r.hidden > 0 ? 'used' : 'freed'} in places DiskSweep can’t read, such as Windows restore points.`);
    }
    if (r.adminDiffers) notes.push('Only one of these scans was run as administrator, so folders only administrators can read may look new or gone.');
    if (r.countedDiffers) notes.push('One of these scans is from before DiskSweep 0.7.0, which counted some Windows files twice. The Windows folder is left out of this comparison.');
    if (r.readerDiffers) notes.push('These scans were read in different ways, so online-only OneDrive files may look like a change.');
    $('#grew-list').replaceChildren(
      el('div', { class: 'gpanel' },
        el('div', { class: 'tc-title', text: same ? `${drive} has the same free space as before` : `${drive} has ${fmt.bytes(Math.abs(diff))} ${diff < 0 ? 'less' : 'more'} free space` }),
        el('div', { class: 'muted', text: `${fmt.bytes(r.from.free)} free on ${when(r.from.time)}, ${fmt.bytes(r.to.free)} on ${when(r.to.time)}.` }),
        ...notes.map((t) => el('div', { class: 'muted small', text: t }))),
      section('Grew', r.grew, onMap),
      section('Shrank', r.shrank, onMap));
  }

  function section(title, list, onMap) {
    const total = list.reduce((a, c) => a + Math.abs(c.delta), 0);
    return el('div', { class: 'gpanel' },
      el('div', { class: 'gp-head' },
        el('div', { class: 'card-label', text: title }),
        el('span', { class: 'muted small', text: list.length ? fmt.bytes(total) : '' })),
      ...(list.length ? list.map((c) => row(c, onMap)) : [el('div', { class: 'tr-empty', text: 'Nothing by 20 MB or more.' })]));
  }

  function row(c, onMap) {
    const up = c.delta > 0;
    const [badge, cls] = BADGE[c.kind] || BADGE.look;
    const act = [];
    if (!c.isGone) {
      act.push(el('button', { class: 'small-btn', text: 'Show', title: 'Show in Explorer', onclick: () => api.reveal(c.path) }));
      if (onMap && !c.isFile) act.push(el('button', { class: 'small-btn', text: 'Open on map', onclick: () => openOnMap(c.path) }));
    }
    return el('div', { class: 'grow-row' },
      el('div', { class: 'tr-main' },
        el('div', { class: 'tr-top' },
          el('span', { class: 'tr-label', text: c.label }),
          c.isNew || c.isGone ? el('span', { class: 'badge', text: c.isNew ? 'new' : 'gone' }) : null),
        el('div', { class: 'tr-path', title: c.path, text: c.path }),
        c.mostly ? el('div', { class: 'tr-path', title: c.mostly, text: `Mostly in ${c.mostly}` }) : null,
        up && c.tip ? el('div', { class: 'tr-tip', text: c.tip }) : null),
      up ? el('span', { class: `lbadge ${cls}`, text: badge }) : el('span'),
      el('div', { class: 'gr-was muted', text: `${fmt.bytes(c.before)} → ${fmt.bytes(c.after)}` }),
      el('div', { class: 'tr-size', text: `${up ? '+' : '−'}${fmt.bytes(Math.abs(c.delta))}` }),
      el('div', { class: 'tr-act' }, ...act));
  }

  async function openOnMap(p) {
    const id = await api.findFolder(p);
    if (id == null) {
      status('That folder isn’t there any more.');
      return;
    }
    $('[data-tab="map"]').click();
    navigate(id);
  }

  // The scan itself is the one on the Disk map page.
  function showScan() {
    $('#grew-scan').textContent = state.scanning ? 'Stop' : 'Scan now';
    $('#grew-scan').classList.toggle('primary', !state.scanning);
    const line = $('#scan-status').textContent;
    status(state.scanning || s.scanned ? line : '');
  }
  new MutationObserver(showScan).observe($('#scan-status'), { childList: true, characterData: true, subtree: true });

  $('#grew-scan').addEventListener('click', async () => {
    if (state.scanning) {
      api.cancelScan();
      return;
    }
    const r = ofDrive()[0];
    const sel = $('#drive-select');
    const root = r ? r.root : ((state.drives || [])[0] || {}).root;
    if (!root || ![...sel.options].some((o) => o.value === root)) {
      status(`${r ? letter(r.root) : 'That drive'} isn’t connected.`);
      return;
    }
    sel.value = root;
    s.scanned = true;
    await startScan();
    showScan();
  });

  $('#grew-drive').addEventListener('change', () => {
    s.drive = $('#grew-drive').value;
    fillDates();
    compare();
  });
  $('#grew-from').addEventListener('change', compare);
  $('#grew-to').addEventListener('change', compare);
  $('#grew-clear').addEventListener('click', async () => {
    if (await api.historyClear()) load();
  });

  window.addEventListener('scan-saved', load);
  window.pageHooks = window.pageHooks || {};
  window.pageHooks.grew = {
    show() {
      showScan();
      load();
    },
    hide() {
      s.scanned = false;
    },
  };
})();
