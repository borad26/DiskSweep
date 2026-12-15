/* global api, fmt, el, $, refreshDrives */
// Duplicates page: find identical files, pick extra copies, then delete them (Recycle Bin or permanently).
(() => {
  const PAGE = 150;
  const s = {
    ready: false,
    running: false,
    groups: [],
    selected: new Set(),
    groupOf: new Map(), // path -> group
    shown: PAGE,
    checks: new Map(), // path -> checkbox
    folders: [], // copied folders: { dirs, groups }
    showMarked: false, // sets inside programs and code projects are hidden until asked for
  };
  const isMarked = (g) => g.program || g.project;

  const bar = $('#dupe-progress');
  function progress(mode, f = 0) {
    bar.className = `progress${mode === 'off' ? '' : ' active'}${mode === 'indeterminate' ? ' indeterminate' : ''}`;
    bar.firstElementChild.style.width = mode === 'determinate' ? `${Math.min(100, f * 100)}%` : '';
  }

  function split(p) {
    const i = p.lastIndexOf('\\');
    return { dir: p.slice(0, i), name: p.slice(i + 1) };
  }

  // Fills the folder list once. Returns the same promise to every caller, so a
  // folder picked while it loads is never wiped out.
  function init() {
    if (!s.ready) s.ready = fillRoots();
    return s.ready;
  }

  async function fillRoots() {
    const home = await api.home();
    const drives = await api.drives();
    $('#dupe-root').replaceChildren(
      el('option', { value: home, text: `Your user folder (${home})` }),
      ...drives.map((d) => el('option', { value: d.root, text: `Whole drive ${d.root.slice(0, 2)}` }))
    );
  }

  $('#dupe-pick').addEventListener('click', async () => {
    const p = await api.pickFolder();
    if (!p) return;
    const sel = $('#dupe-root');
    [...sel.options].filter((o) => o.dataset.custom).forEach((o) => o.remove());
    const o = el('option', { value: p, text: p });
    o.dataset.custom = '1';
    sel.append(o);
    sel.value = p;
  });

  api.onDupesProgress((p) => {
    if (!s.running) return;
    let text;
    if (p.phase === 'walk') {
      progress('indeterminate');
      text = `Looking at files… ${fmt.count(p.files)} so far. ${p.current}`;
    } else if (p.phase === 'cloud') {
      progress('indeterminate');
      text = 'Checking which OneDrive files are online-only (those are skipped, so nothing is downloaded)…';
    } else if (p.phase === 'quick') {
      progress('determinate', p.toHash ? p.hashed / p.toHash : 0);
      text = `Comparing ${fmt.count(p.toHash)} files with matching sizes… ${fmt.count(p.hashed)} done`;
    } else {
      progress('determinate', p.bytesToHash ? p.bytesHashed / p.bytesToHash : 0);
      text = `Checking full contents… ${fmt.bytes(p.bytesHashed)} of ${fmt.bytes(p.bytesToHash)}`;
    }
    $('#dupe-status').textContent = text;
  });

  async function run() {
    const root = $('#dupe-root').value;
    if (!root) return;
    s.running = true;
    $('#dupe-btn').textContent = 'Stop';
    $('#dupe-btn').classList.remove('primary');
    $('#dupe-status').textContent = 'Starting…';
    progress('indeterminate');
    const types = $('#dupe-types').value;
    const r = await api.findDupes(root, {
      minSize: Number($('#dupe-min').value),
      skipSystem: $('#dupe-skip').checked,
      types,
    });
    s.running = false;
    $('#dupe-btn').textContent = 'Find duplicates';
    $('#dupe-btn').classList.add('primary');
    progress('determinate', 1);
    setTimeout(() => !s.running && progress('off'), 700);
    if (r.error) {
      $('#dupe-status').textContent = r.error;
      return;
    }
    s.groups = r.groups;
    s.folders = (r.folders || []).map((f) => ({ dirs: f.dirs, groups: f.sets.map((i) => r.groups[i]) }));
    s.selected.clear();
    s.shown = PAGE;
    const extra = r.groupCount > r.groups.length ? ` (showing the ${fmt.count(r.groups.length)} biggest)` : '';
    const what = types === 'personal' ? 'photos, videos, music, documents and archives' : 'files';
    const prog = r.groups.filter((g) => g.program || g.project).length;
    $('#dupe-status').textContent =
      `${r.cancelled ? 'Stopped' : 'Done'}: ${fmt.count(r.filesScanned)} ${what} checked in ${fmt.duration(r.elapsed)}. ` +
      `Found ${fmt.count(r.groupCount)} sets of duplicates${extra}.` +
      (prog ? ` ${prog} of them are inside programs or code projects, so they're hidden and never selected automatically.` : '') +
      (r.onlineOnly ? ` ${fmt.count(r.onlineOnly)} online-only OneDrive files were skipped so nothing was downloaded.` : '');
    render();
  }

  $('#dupe-btn').addEventListener('click', () => (s.running ? api.cancelDupes() : run()));

  function render() {
    s.groupOf.clear();
    s.checks.clear();
    for (const g of s.groups) for (const f of g.files) s.groupOf.set(f.path, g);
    const wasted = s.groups.filter((g) => !g.program && !g.project).reduce((a, g) => a + g.wasted, 0);
    $('#dupe-wasted').textContent = fmt.bytes(wasted);
    const marked = s.groups.filter((g) => g.program || g.project).length;
    $('#dupe-groups').textContent = s.groups.length
      ? `${fmt.count(s.groups.length - marked)} sets` + (marked ? `, plus ${fmt.count(marked)} in programs or projects` : '')
      : 'No duplicates found';
    $('#dupe-empty').hidden = s.groups.length > 0;
    if (!s.groups.length) {
      $('#dupe-empty').querySelector('.empty-title').textContent = 'No duplicates found';
      $('#dupe-empty').querySelector('.empty-sub').textContent =
        'Try a smaller minimum size or another folder. Program and game folders are only searched when File types is set to All files.';
    }
    const shownGroups = s.showMarked ? s.groups : s.groups.filter((g) => !isMarked(g));
    const cards = shownGroups.slice(0, s.shown).map(groupCard);
    const markedCount = s.groups.length - s.groups.filter((g) => !isMarked(g)).length;
    if (markedCount) {
      cards.unshift(el('button', {
        class: 'ghost marked-toggle',
        text: s.showMarked
          ? `Hide the ${fmt.count(markedCount)} inside programs and code projects`
          : `Show ${fmt.count(markedCount)} more inside programs and code projects (these are usually needed)`,
        onclick: () => {
          s.showMarked = !s.showMarked;
          render();
        },
      }));
    }
    const folders = s.folders.filter((f) => f.groups.length);
    if (folders.length) {
      cards.unshift(el('div', { class: 'folder-section' },
        el('div', { class: 'section-title', text: 'Whole folders you have twice' }),
        el('div', { class: 'muted small', text: 'Pick the one to keep and the copies in the others get ticked.' }),
        ...folders.slice(0, 12).map(folderCard)));
    }
    if (shownGroups.length > s.shown) {
      cards.push(el('button', {
        class: 'ghost more', text: `Show ${Math.min(PAGE, shownGroups.length - s.shown)} more`,
        onclick: () => {
          s.shown += PAGE;
          render();
        },
      }));
    }
    $('#dupe-list').replaceChildren(...cards);
    updateSelection();
  }

  function folderCard(f) {
    const bytes = f.groups.reduce((a, g) => a + g.wasted, 0);
    return el('div', { class: 'fgroup panel' },
      el('div', { class: 'dg-head' },
        el('div', { class: 'dg-title' },
          el('b', { text: `${fmt.count(f.groups.length)} identical files in ${f.dirs.length} folders` })),
        el('span', { class: 'badge waste', text: `${fmt.bytes(bytes)} extra` })),
      ...f.dirs.map((d) => el('div', { class: 'fdir' },
        el('span', { class: 'fd-path', title: d, text: d }),
        el('button', { class: 'ghost small-btn', text: 'Show', onclick: () => api.reveal(d) }),
        el('button', {
          class: 'ghost small-btn keep', text: 'Keep this folder',
          onclick: () => keepFolder(f, d),
        }))));
  }

  // Select every copy of the folder's shared files except the ones in `dir`.
  function keepFolder(f, dir) {
    const low = dir.toLowerCase();
    for (const g of f.groups) {
      for (const file of g.files) {
        const inKeep = file.path.slice(0, file.path.lastIndexOf('\\')).toLowerCase() === low;
        if (inKeep) s.selected.delete(file.path);
        else s.selected.add(file.path);
      }
    }
    for (const [p, cb] of s.checks) cb.checked = s.selected.has(p);
    updateSelection();
    $('#dupe-status').textContent = `Selected the copies outside ${dir}. That folder keeps its files.`;
  }

  function groupCard(g) {
    const first = split(g.files[0].path);
    const warn = g.program
      ? { badge: 'part of a program', text: 'These files belong to installed programs or games. Each one needs its own copy, so deleting either can break it. To free this space, uninstall the program instead.' }
      : g.project
        ? { badge: 'in a code project', text: 'These files are inside a code project (a folder with package.json, .git or similar). The project or its build may need every copy, so check before deleting.' }
        : null;
    return el('div', { class: `dgroup panel${warn ? ' program' : ''}` },
      el('div', { class: 'dg-head' },
        el('div', { class: 'dg-title' },
          el('b', { text: first.name }),
          el('span', { class: 'muted', text: `  ${g.files.length} copies of ${fmt.bytes(g.size)}` })),
        warn
          ? el('span', { class: 'badge danger', text: warn.badge })
          : el('span', { class: 'badge waste', text: `${fmt.bytes(g.wasted)} extra` })),
      warn ? el('div', { class: 'dg-warn', text: warn.text }) : null,
      ...g.files.map((f, i) => {
        const cb = el('input', { type: 'checkbox', 'aria-label': `Select ${f.path}` });
        cb.checked = s.selected.has(f.path);
        s.checks.set(f.path, cb);
        cb.addEventListener('change', () => toggle(f.path, cb.checked, cb));
        const p = split(f.path);
        return el('label', { class: 'dfile' },
          cb,
          el('div', { class: 'df-path', title: f.path },
            el('span', { class: 'df-dir', text: `${p.dir}\\` }), el('span', { class: 'df-name', text: p.name })),
          i === 0 && g.files.length > 1 ? el('span', { class: 'badge', text: 'newest' }) : el('span'),
          el('span', { class: 'df-date', text: fmt.date(f.mtime) }),
          el('button', {
            class: 'ghost small-btn', text: 'Show',
            onclick: (e) => {
              e.preventDefault();
              api.reveal(f.path);
            },
          }));
      }));
  }

  function toggle(p, on, cb) {
    if (on) {
      const g = s.groupOf.get(p);
      const left = g.files.filter((f) => f.path !== p && !s.selected.has(f.path)).length;
      if (left === 0) {
        cb.checked = false;
        $('#dupe-status').textContent = 'Keep at least one copy of every file. Untick another copy first.';
        return;
      }
      s.selected.add(p);
    } else {
      s.selected.delete(p);
    }
    updateSelection();
  }

  function selectAllBut(pick) {
    s.selected.clear();
    for (const g of s.groups) {
      if (g.program || g.project) continue; // never auto-select files that programs or projects rely on
      const keep = pick(g.files);
      for (const f of g.files) if (f !== keep) s.selected.add(f.path);
    }
    for (const [p, cb] of s.checks) cb.checked = s.selected.has(p);
    updateSelection();
  }

  $('#dupe-keep-new').addEventListener('click', () => selectAllBut((files) => files[0]));
  $('#dupe-keep-old').addEventListener('click', () => selectAllBut((files) => files[files.length - 1]));
  $('#dupe-clear').addEventListener('click', () => {
    s.selected.clear();
    updateSelectionAndChecks();
  });

  function updateSelectionAndChecks() {
    for (const [p, cb] of s.checks) cb.checked = s.selected.has(p);
    updateSelection();
  }

  function selectedBytes() {
    let b = 0;
    for (const p of s.selected) b += s.groupOf.get(p).size;
    return b;
  }

  function updateSelection() {
    const n = s.selected.size;
    $('#dupe-sel').textContent = fmt.bytes(selectedBytes());
    $('#dupe-sel-count').textContent = n ? `${fmt.count(n)} file${n === 1 ? '' : 's'} selected` : 'No files selected';
    $('#dupe-trash').disabled = n === 0;
    const has = s.groups.length > 0;
    $('#dupe-keep-new').disabled = !has;
    $('#dupe-keep-old').disabled = !has;
    $('#dupe-clear').disabled = n === 0;
  }

  $('#dupe-trash').addEventListener('click', async () => {
    const paths = [...s.selected];
    const r = await api.trashDupes({ paths, total: selectedBytes() });
    if (r.cancelled) return;
    const moved = new Set(r.moved);
    for (const g of s.groups) {
      g.files = g.files.filter((f) => !moved.has(f.path));
      g.wasted = g.size * (g.files.length - 1);
    }
    s.groups = s.groups.filter((g) => g.files.length > 1);
    const left = new Set(s.groups);
    for (const f of s.folders) f.groups = f.groups.filter((g) => left.has(g));
    s.selected.clear();
    const freed = r.moved.length;
    const did = r.mode === 'delete' ? `Permanently deleted ${freed} files.` : `Moved ${freed} files to the Recycle Bin.`;
    $('#dupe-status').textContent = r.failed.length
      ? `${did} ${r.failed.length} could not be removed (in use or no permission).`
      : did;
    render();
    refreshDrives();
  });

  window.__selftestDupes = async (root, min, types = 'personal') => {
    await init();
    $('#dupe-types').value = types;
    const sel = $('#dupe-root');
    const o = el('option', { value: root, text: root });
    sel.append(o);
    sel.value = root;
    $('#dupe-min').append(el('option', { value: String(min), text: 'test' }));
    $('#dupe-min').value = String(min);
    await run();
    $('#dupe-keep-new').click();
    const keep = document.querySelector('.fgroup .keep');
    if (keep) keep.click();
  };

  window.pageHooks = window.pageHooks || {};
  window.pageHooks.dupes = { show: init, hide() {} };
})();
