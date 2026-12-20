/* global api, fmt, el, Treemap */
const $ = (s) => document.querySelector(s);

const state = {
  scanning: false,
  rootId: null,
  view: null, // node currently shown in the map
  scanVersion: 0,
  filesVersion: -1,
  cleanReady: false,
};

// Tabs

document.querySelectorAll('.tab-btn').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${b.dataset.tab}`));
    if (b.dataset.tab === 'files') loadFiles();
    if (b.dataset.tab === 'clean') initCleaner();
    if (b.dataset.tab === 'map') map.draw();
    for (const [name, hooks] of Object.entries(window.pageHooks || {})) {
      if (name === b.dataset.tab) hooks.show();
      else hooks.hide();
    }
  })
);

// Drives

async function refreshDrives() {
  const drives = await api.drives();
  state.drives = drives;
  const box = $('#drives');
  box.replaceChildren(
    ...drives.map((d) => {
      const used = d.total - d.free;
      const p = d.total ? used / d.total : 0;
      return el('div', { class: 'drive', title: `${fmt.bytes(used)} used of ${fmt.bytes(d.total)}` },
        el('b', { text: d.root.slice(0, 2) }),
        el('div', { class: 'meter' }, el('span', { class: p > 0.9 ? 'full' : p > 0.75 ? 'high' : '', style: { width: `${p * 100}%` } })),
        el('span', { class: 'free', text: `${fmt.bytes(d.free)} free` }));
    })
  );
  const sel = $('#drive-select');
  const label = (d) => `${d.root.slice(0, 2)}  (${fmt.bytes(d.free)} free)`;
  // With the same drives, only change the text: rebuilding the list would close it while it's open.
  const shown = [...sel.options].filter((o) => !o.dataset.custom);
  if (shown.length === drives.length && drives.every((d, i) => shown[i].value === d.root)) {
    drives.forEach((d, i) => {
      if (shown[i].textContent !== label(d)) shown[i].textContent = label(d);
    });
    return drives;
  }
  const keep = sel.value;
  const custom = [...sel.options].filter((o) => o.dataset.custom);
  sel.replaceChildren(
    ...drives.map((d) => el('option', { value: d.root, text: label(d) })),
    ...custom
  );
  if (keep) sel.value = keep;
  if (sel.selectedIndex < 0) sel.selectedIndex = 0; // that drive was unplugged
  return drives;
}

// Other programs use and free space too, so look again while the window is in view.
const lookAgain = () => document.visibilityState === 'visible' && refreshDrives();
setInterval(lookAgain, 15000);
window.addEventListener('focus', lookAgain);
document.addEventListener('visibilitychange', lookAgain);

function setCustomFolder(p) {
  const sel = $('#drive-select');
  [...sel.options].filter((o) => o.dataset.custom).forEach((o) => o.remove());
  const o = el('option', { value: p, text: p });
  o.dataset.custom = '1';
  sel.append(o);
  sel.value = p;
}

$('#pick-folder').addEventListener('click', async () => {
  const p = await api.pickFolder();
  if (p) setCustomFolder(p);
});

// Scan

// A whole drive has a known used size, so its scan gets a real percentage.
const bar = $('#scan-progress');
function setProgress(mode, fraction = 0) {
  bar.className = `progress${mode === 'off' ? '' : ' active'}${mode === 'indeterminate' ? ' indeterminate' : ''}`;
  bar.firstElementChild.style.width = mode === 'determinate' ? `${Math.min(100, fraction * 100)}%` : '';
}

api.onScanProgress((p) => {
  if (!state.scanning) return;
  let pct = '';
  if (state.expectedBytes) {
    const f = Math.min(0.99, p.bytes / state.expectedBytes);
    setProgress('determinate', f);
    pct = `${Math.round(f * 100)}%, `;
  }
  $('#scan-status').textContent =
    `Scanning… ${pct}${fmt.bytes(p.bytes)} in ${fmt.count(p.files)} files, ${fmt.count(p.dirs)} folders. ${p.current}`;
});

async function startScan() {
  const root = $('#drive-select').value;
  if (!root) return;
  const drive = (state.drives || []).find((d) => d.root === root);
  state.expectedBytes = drive ? drive.total - drive.free : 0;
  setProgress(drive ? 'determinate' : 'indeterminate', 0);
  state.scanning = true;
  $('#scan-btn').textContent = 'Stop';
  $('#scan-btn').classList.remove('primary');
  $('#scan-status').textContent = 'Starting…';
  const r = await api.scan(root);
  state.scanning = false;
  setProgress('determinate', 1);
  setTimeout(() => !state.scanning && setProgress('off'), 700);
  $('#scan-btn').textContent = 'Scan';
  $('#scan-btn').classList.add('primary');
  if (r.error) {
    $('#scan-status').textContent = r.error;
    return;
  }
  state.rootId = r.rootId;
  state.scanVersion++;
  showHidden(r, root);
  const errs = r.errors ? ` ${fmt.count(r.errors)} items couldn't be read.` : '';
  $('#scan-status').textContent =
    `${r.cancelled ? 'Stopped' : 'Done'}: ${fmt.bytes(r.bytes)} in ${fmt.count(r.files)} files and ${fmt.count(r.dirs)} folders, ${fmt.duration(r.elapsed)}.${errs}`;
  $('#map-empty').hidden = true;
  if (r.notSaved) $('#scan-status').textContent += ` This scan couldn't be saved for What grew: ${r.notSaved}`;
  state.savedScan = r.saved || null;
  refreshDrives();
  await renderTree();
  await navigate(r.rootId);
  if (r.saved) window.dispatchEvent(new Event('scan-saved'));
}

$('#scan-btn').addEventListener('click', () => (state.scanning ? api.cancelScan() : startScan()));

window.__selftestScan = async (p) => {
  setCustomFolder(p);
  await startScan();
};

// Tree

const rows = new Map(); // id -> { node, line, kids, open }

async function renderTree() {
  rows.clear();
  const root = await api.node(state.rootId, 1);
  $('#tree').replaceChildren(buildRow(root, 0, root.size));
  await expand(root.id, root);
}

function buildRow(node, depth, parentSize) {
  const hasKids = node.childCount > 0;
  const toggle = el('span', { class: 'toggle', text: hasKids ? '▸' : '' });
  const line = el('div', { class: 'row', title: node.about ? `${node.path}\n${node.about.text}` : node.path },
    el('div', { class: 'name', style: { paddingLeft: `${8 + depth * 16}px` } },
      toggle, el('span', { class: `fold${node.error ? ' err' : ''}` }), el('span', { class: 'label', text: node.name })),
    el('div', { class: 'size' },
      el('div', { class: 'bar' }, el('span', { style: { width: fmt.pct(node.size, parentSize) } })),
      el('span', { text: fmt.bytes(node.size) })),
    el('div', { class: 'cnt', text: fmt.count(node.count) }));
  const kids = el('div', { hidden: '' });
  const wrap = el('div', {}, line, kids);
  rows.set(node.id, { node, line, kids, toggle, depth, open: false });
  line.addEventListener('click', () => navigate(node.id));
  line.addEventListener('contextmenu', async () => {
    line.classList.add('menu-open');
    await folderMenu(node);
    line.classList.remove('menu-open');
  });
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    const r = rows.get(node.id);
    if (r.open) collapse(node.id);
    else expand(node.id);
  });
  return wrap;
}

// Files and small folders that don't get their own row. Their menu is about the folder they're in.
function looseRow(text, size, count, depth, parentSize, folder) {
  return el('div', { class: 'row dim', oncontextmenu: () => looseMenu(folder) },
    el('div', { class: 'name', style: { paddingLeft: `${8 + depth * 16}px` } },
      el('span', { class: 'toggle' }), el('span', { class: 'fold files' }), el('span', { class: 'label', text })),
    el('div', { class: 'size' },
      el('div', { class: 'bar' }, el('span', { class: 'loose', style: { width: fmt.pct(size, parentSize) } })),
      el('span', { text: fmt.bytes(size) })),
    el('div', { class: 'cnt', text: count != null ? fmt.count(count) : '' }));
}

async function expand(id, preloaded) {
  const r = rows.get(id);
  if (!r || r.node.childCount === 0) return;
  const node = preloaded && preloaded.children ? preloaded : await api.node(id, 1);
  r.node = node;
  const d = r.depth + 1;
  const list = node.children.map((c) => buildRow(c, d, node.size));
  if (node.hiddenChildren > 0) list.push(looseRow(`${node.hiddenChildren} smaller folders`, node.hiddenBytes, null, d, node.size, node));
  if (node.fileBytes > 0) list.push(looseRow(`${fmt.count(node.fileCount)} files`, node.fileBytes, node.fileCount, d, node.size, node));
  r.kids.replaceChildren(...list);
  r.kids.hidden = false;
  r.toggle.textContent = '▾';
  r.open = true;
}

function collapse(id) {
  const r = rows.get(id);
  if (!r) return;
  r.kids.hidden = true;
  r.toggle.textContent = '▸';
  r.open = false;
}

async function revealInTree(id) {
  const trail = await api.trail(id);
  for (const step of trail.slice(0, -1)) {
    const r = rows.get(step.id);
    if (r && !r.open) await expand(step.id);
  }
  document.querySelectorAll('.row.sel').forEach((x) => x.classList.remove('sel'));
  const r = rows.get(id);
  if (r) {
    r.line.classList.add('sel');
    r.line.scrollIntoView({ block: 'nearest' });
  }
}

// Map

const tip = $('#tip');
const map = new Treemap($('#map'), {
  onHover(h, e) {
    if (!h) {
      tip.hidden = true;
      return;
    }
    const it = h.item;
    const parent = state.view ? state.view.size : 0;
    tip.replaceChildren(
      el('b', { text: it.isFiles ? `${it.name} in ${it.owner.name}` : it.name }), el('br'),
      `${fmt.bytes(it.size)}, ${fmt.pct(it.size, parent)} of this view`,
      it.count != null && !it.isFiles ? `, ${fmt.count(it.count)} files` : '', el('br'),
      el('span', { class: 'p', text: it.path }),
      ...(it.about && !it.isFiles ? [el('div', { text: it.about.text })] : []));
    tip.hidden = false;
    const wrap = $('.canvas-wrap').getBoundingClientRect();
    const tx = Math.min(h.px + 14, wrap.width - tip.offsetWidth - 6);
    const ty = h.py + 18 + tip.offsetHeight > wrap.height ? h.py - tip.offsetHeight - 10 : h.py + 18;
    tip.style.left = `${Math.max(4, tx)}px`;
    tip.style.top = `${Math.max(4, ty)}px`;
  },
  onClick(h) {
    const target = h.item.isFiles ? h.item.owner : h.item;
    if (state.view && target.id !== state.view.id) {
      navigate(target.id, { dir: 'in', x: h.x + h.w / 2, y: h.y + h.h / 2 });
    }
  },
  onMenu(h) {
    tip.hidden = true;
    if (h.item.isFiles) looseMenu(h.item.owner);
    else folderMenu(h.item);
  },
});

const SAFE = { yes: 'Safe to delete.', care: 'Check before deleting.', no: 'Leave it alone.' };
function showAbout(about) {
  $('#about').hidden = !about;
  if (about) $('#about').replaceChildren(`${about.text} `, el('b', { class: about.safe, text: SAFE[about.safe] }));
}

function showHidden(r, root) {
  const show = r.hidden > 500 * 1024 * 1024;
  $('#hidden-space').hidden = !show;
  if (!show) return;
  state.hiddenRoot = root;
  $('#hidden-text').textContent = r.admin
    ? `${fmt.bytes(r.hidden)} more is used by things that can’t be listed, such as the drive’s own index.`
    : `${fmt.bytes(r.hidden)} more is in places only an administrator can open, such as restore points and Store apps.`;
  $('#hidden-scan').hidden = r.admin;
}
$('#hidden-scan').addEventListener('click', async () => {
  const r = await api.restartAsAdmin(state.hiddenRoot);
  if (!r.ok) $('#scan-status').textContent = 'DiskSweep wasn’t started as administrator.';
});

function mapCenter() {
  const c = $('#map');
  return { x: c.clientWidth / 2, y: c.clientHeight / 2 };
}

function zoomOut() {
  if (state.view && state.view.parentId != null) navigate(state.view.parentId, { dir: 'out', ...mapCenter() });
}

async function navigate(id, anim) {
  if (id == null) return;
  const node = await api.node(id, 2);
  if (!node) return;
  state.view = node;
  map.setData(node, anim);
  tip.hidden = true;
  const trail = await api.trail(id);
  const crumbs = [];
  trail.forEach((t, i) => {
    if (i) crumbs.push(el('span', { class: 'sep', text: '›' }));
    crumbs.push(el('a', {
      class: t.id === id ? 'cur' : '', text: t.name,
      onclick: () => t.id !== id && navigate(t.id, { dir: 'out', ...mapCenter() }),
    }));
  });
  crumbs.push(el('span', { class: 'muted', text: `  ${fmt.bytes(node.size)}` }));
  $('#crumbs').replaceChildren(...crumbs);
  showAbout(node.about);
  $('#up-btn').disabled = node.parentId == null;
  $('#reveal-btn').disabled = false;
  $('#trash-btn').disabled = node.parentId == null || !!node.keep;
  $('#trash-btn').title = node.keep || '';
  revealInTree(id);
}

$('#up-btn').addEventListener('click', zoomOut);
// Backspace or Alt+Left goes up a level while the map page is open.
document.addEventListener('keydown', (e) => {
  if (!$('#tab-map').classList.contains('active')) return;
  if (e.target.closest && e.target.closest('input, select, textarea')) return;
  if (e.key === 'Backspace' || (e.altKey && e.key === 'ArrowLeft')) {
    e.preventDefault();
    zoomOut();
  }
});
$('#reveal-btn').addEventListener('click', () => state.view && api.open(state.view.path));
$('#trash-btn').addEventListener('click', () => state.view && deleteFolder(state.view));

async function deleteFolder(node) {
  if (state.scanning || node.parentId == null) return;
  // If the map is showing the folder itself or something in it, go up to its parent afterwards.
  const trail = state.view ? await api.trail(state.view.id) : [];
  const r = await api.trash({ path: node.path, size: node.size, kind: 'folder', nodeId: node.id });
  if (r.error) $('#scan-status').textContent = `Could not delete: ${r.error}`;
  if (!r.ok) return;
  state.scanVersion++;
  $('#scan-status').textContent = r.mode === 'delete'
    ? `Deleted ${node.name} permanently and freed ${fmt.bytes(node.size)}.`
    : `Moved ${node.name} (${fmt.bytes(node.size)}) to the Recycle Bin.`;
  const open = [...rows].filter(([, row]) => row.open).map(([id]) => id);
  await renderTree();
  for (const id of open) if (rows.has(id) && !rows.get(id).open) await expand(id); // parents come first
  await navigate(trail.some((t) => t.id === node.id) ? node.parentId : state.view.id);
  refreshDrives();
}

const looseMenu = (folder) => !state.scanning && api.menu({ path: folder.path, name: folder.name, kind: 'folder', remove: false });

async function folderMenu(node) {
  if (state.scanning) return;
  const scanned = node.parentId == null; // the drive or folder the whole map is about
  const pick = await api.menu({
    path: node.path, name: node.name, kind: 'folder', inside: state.view && state.view.id !== node.id, remove: !scanned,
  });
  if (pick === 'inside') navigate(node.id);
  if (pick === 'delete') deleteFolder(node);
}

// Large files

let bigFiles = [];

async function loadFiles() {
  if (state.rootId == null) return;
  if (state.filesVersion !== state.scanVersion) {
    bigFiles = await api.bigFiles();
    state.filesVersion = state.scanVersion;
  }
  renderFiles();
}

function dirOf(p) {
  const i = p.lastIndexOf('\\');
  return i > 0 ? p.slice(0, i) : p;
}

function renderFiles() {
  const q = $('#file-filter').value.trim().toLowerCase();
  const list = q ? bigFiles.filter((f) => f.path.toLowerCase().includes(q)) : bigFiles;
  $('#files-empty').hidden = bigFiles.length > 0;
  const total = list.reduce((s, f) => s + f.size, 0);
  $('#files-status').textContent = bigFiles.length
    ? `${fmt.count(list.length)} files, ${fmt.bytes(total)} together`
    : '';
  $('#files-body').replaceChildren(
    ...list.map((f) =>
      el('tr', { oncontextmenu: () => fileMenu(f) },
        el('td', { text: f.name, title: f.name }),
        el('td', { class: 'num', text: fmt.bytes(f.size) }),
        el('td', { text: fmt.date(f.mtime) }),
        el('td', { class: 'dir', text: dirOf(f.path), title: f.path }),
        el('td', { class: 'act' },
          el('button', { text: 'Show', title: 'Show in Explorer', onclick: () => api.reveal(f.path) }),
          f.keep ? el('span', { class: 'muted keep', title: f.keep, text: 'Windows file' }) : el('button', {
            class: 'danger', text: 'Delete',
            onclick: () => deleteFile(f),
          }))))
  );
}

async function deleteFile(f) {
  if (state.scanning) return;
  const r = await api.trash({ path: f.path, size: f.size, kind: 'file' });
  if (r.error) $('#files-status').textContent = `Could not delete: ${r.error}`;
  if (!r.ok) return;
  bigFiles = bigFiles.filter((x) => x.path !== f.path);
  state.scanVersion++;
  state.filesVersion = state.scanVersion;
  renderFiles();
  refreshDrives();
  if (state.view) navigate(state.view.id);
}

async function fileMenu(f) {
  if ((await api.menu({ path: f.path, name: f.name, kind: 'file', remove: true })) === 'delete') deleteFile(f);
}

$('#file-filter').addEventListener('input', renderFiles);

// Cleaner

const clean = { items: [], sizes: new Map(), checks: new Map(), lines: new Map(), busy: false };

async function initCleaner() {
  if (state.cleanReady) return;
  state.cleanReady = true;
  clean.items = await api.cleanItems();
  const list = $('#clean-list');
  let group = null;
  for (const it of clean.items) {
    if (it.group !== group) {
      group = it.group;
      list.append(el('div', { class: 'group-title', text: group }));
    }
    const cb = el('input', { type: 'checkbox', 'aria-label': it.name });
    cb.checked = it.checked;
    const size = el('div', { class: 's', text: '…' });
    const state = el('div', { class: 'cstate', hidden: '' });
    const badges = [];
    if (it.admin) badges.push(el('span', { class: 'badge admin', text: 'needs administrator' }));
    if (it.closeFirst) badges.push(el('span', { class: 'badge close', text: `close ${it.closeFirst} first` }));
    if (it.olderThanHours) badges.push(el('span', { class: 'badge', text: `older than ${it.olderThanHours} hours only` }));
    const line = el('label', { class: 'citem' },
      cb,
      el('div', {}, el('div', { class: 't' }, it.name, ...badges), el('div', { class: 'n', text: it.note }), state),
      size);
    cb.addEventListener('change', updateCleanTotal);
    clean.checks.set(it.id, cb);
    clean.lines.set(it.id, { line, size, state });
    list.append(line);
  }
  analyze();
  refreshBin();
}

async function analyze() {
  if (clean.busy) return;
  clean.busy = true;
  $('#analyze-btn').disabled = true;
  $('#clean-btn').disabled = true;
  $('#clean-status').textContent = 'Checking sizes…';
  for (const { size } of clean.lines.values()) size.textContent = '…';
  const res = await api.analyze();
  let adminNeeded = false;
  for (const r of res) {
    clean.sizes.set(r.id, r);
    const { line, size, state } = clean.lines.get(r.id);
    const cb = clean.checks.get(r.id);
    const blocked = r.needsAdmin || r.running;
    const empty = !r.found || (!r.needsAdmin && r.size === 0);
    line.classList.toggle('off', empty && !blocked);
    line.classList.toggle('blocked', Boolean(blocked) && r.found);
    cb.disabled = empty || blocked;
    if (r.needsAdmin && r.found) adminNeeded = true;
    if (r.needsAdmin) {
      size.replaceChildren(r.found ? '?' : 'Not found');
      state.textContent = r.found ? 'Can\'t look in here without administrator rights.' : '';
    } else if (r.running) {
      size.replaceChildren(fmt.bytes(r.size));
      state.textContent = `${r.running} is open. Close it, then press Re-check sizes to clean this.`;
    } else {
      size.replaceChildren(r.found ? fmt.bytes(r.size) : 'Not found');
      state.textContent = '';
    }
    state.hidden = !state.textContent;
  }
  $('#admin-btn').hidden = !adminNeeded;
  clean.busy = false;
  $('#analyze-btn').disabled = false;
  $('#clean-status').textContent = '';
  updateCleanTotal();
}

function selectedItems() {
  return clean.items.filter((it) => {
    const cb = clean.checks.get(it.id);
    const s = clean.sizes.get(it.id);
    return cb.checked && !cb.disabled && s && s.size > 0;
  });
}

function updateCleanTotal() {
  const sel = selectedItems();
  const total = sel.reduce((s, it) => s + clean.sizes.get(it.id).size, 0);
  $('#clean-total').textContent = fmt.bytes(total);
  $('#clean-count').textContent = `${sel.length} item${sel.length === 1 ? '' : 's'} selected`;
  $('#clean-btn').disabled = clean.busy || sel.length === 0;
}

$('#analyze-btn').addEventListener('click', () => {
  analyze();
  refreshBin();
});
$('#select-safe').addEventListener('click', () => {
  for (const it of clean.items) clean.checks.get(it.id).checked = it.checked;
  updateCleanTotal();
});
$('#select-none').addEventListener('click', () => {
  for (const cb of clean.checks.values()) cb.checked = false;
  updateCleanTotal();
});

api.onCleanItem((r) => {
  const l = clean.lines.get(r.id);
  if (!l) return;
  if (r.skipped) {
    l.size.replaceChildren(el('small', { text: `Skipped: ${r.skipped}` }));
    return;
  }
  const extra = r.failed ? `${fmt.count(r.failed)} in use, kept` : 'done';
  l.size.replaceChildren(el('span', { class: 'freed', text: `${fmt.bytes(r.freed)} freed` }), el('small', { text: extra }));
});

$('#clean-btn').addEventListener('click', async () => {
  const sel = selectedItems();
  if (!sel.length) return;
  const total = sel.reduce((s, it) => s + clean.sizes.get(it.id).size, 0);
  const lines = sel.map((it) => `•  ${it.name}: ${fmt.bytes(clean.sizes.get(it.id).size)}`);
  clean.busy = true;
  $('#clean-btn').disabled = true;
  $('#clean-status').textContent = 'Cleaning…';
  const r = await api.clean({ ids: sel.map((i) => i.id), summary: { total: fmt.bytes(total), lines } });
  clean.busy = false;
  if (r.cancelled) {
    $('#clean-status').textContent = '';
    updateCleanTotal();
    return;
  }
  const freed = r.results.reduce((s, x) => s + x.freed, 0);
  const kept = r.results.reduce((s, x) => s + x.failed, 0);
  const skipped = r.results.filter((x) => x.skipped).map((x) => `${x.name} (${x.skipped})`);
  await refreshDrives();
  setTimeout(async () => {
    await analyze();
    $('#clean-status').textContent =
      `Freed ${fmt.bytes(freed)}.${kept ? ` ${fmt.count(kept)} items were in use and were kept.` : ''}` +
      (skipped.length ? ` Skipped: ${skipped.join(', ')}.` : '');
  }, 1500);
  $('#clean-status').textContent = `Freed ${fmt.bytes(freed)}.`;
});

async function refreshBin() {
  $('#bin-size').textContent = '…';
  $('#bin-btn').disabled = true;
  const r = await api.binSize();
  $('#bin-size').textContent = r.known ? fmt.bytes(r.size) : 'Unknown';
  $('#bin-btn').disabled = r.known && r.size === 0;
  $('#bin-btn').dataset.size = r.size;
}

$('#bin-btn').addEventListener('click', async () => {
  const r = await api.emptyBin(Number($('#bin-btn').dataset.size || 0));
  if (r.cancelled) return;
  await refreshBin();
  refreshDrives();
});
$('#cleanmgr-btn').addEventListener('click', () => api.diskCleanup());
$('#admin-btn').addEventListener('click', () => api.restartAsAdmin());
$('#storage-btn').addEventListener('click', () => api.storageSettings());

// Start

refreshDrives().then((d) => {
  if (d.length) $('#drive-select').value = d[0].root;
  return api.startScan();
}).then((root) => {
  if (!root) return;
  $('#drive-select').value = root;
  if ($('#drive-select').value === root) startScan();
});
