/* global api, fmt, el, $, refreshDrives */
// Leftovers page: setup files, repacks, disk images, archives and torrents that
// stay behind after installing. Each one is checked against installed programs.
(() => {
  const s = { running: false, items: [], selected: new Set(), checks: new Map() };

  const KIND = {
    repack: 'repack folder',
    installer: 'setup file',
    image: 'disk image',
    archive: 'archive',
    torrent: 'torrent file',
  };
  const isSafe = (it) => it.status === 'installed' || it.status === 'extracted';

  const bar = $('#left-progress');
  function progress(mode, f = 0) {
    bar.className = `progress${mode === 'off' ? '' : ' active'}${mode === 'indeterminate' ? ' indeterminate' : ''}`;
    bar.firstElementChild.style.width = mode === 'determinate' ? `${Math.min(100, f * 100)}%` : '';
  }

  $('#left-pick').addEventListener('click', async () => {
    const p = await api.pickFolder();
    if (!p) return;
    const sel = $('#left-root');
    [...sel.options].filter((o) => o.dataset.custom).forEach((o) => o.remove());
    const o = el('option', { value: p, text: `${p} (every subfolder)` });
    o.dataset.custom = '1';
    sel.append(o);
    sel.value = p;
  });

  api.onLeftoversProgress((p) => {
    if (!s.running) return;
    const text = p.phase === 'installed'
      ? 'Reading your installed programs and games…'
      : p.phase === 'walk'
        ? `Looking through folders… ${fmt.count(p.folders)} so far, ${fmt.count(p.found)} found. ${p.current}`
        : p.phase === 'programs'
          ? `Checking which programs are setup files… ${fmt.count(p.done || 0)} of ${fmt.count(p.total || 0)}`
          : `Measuring what was found… ${p.current}`;
    $('#left-status').textContent = text;
  });

  async function run() {
    s.running = true;
    $('#left-btn').textContent = 'Stop';
    $('#left-btn').classList.remove('primary');
    $('#left-status').textContent = 'Starting…';
    progress('indeterminate');
    const r = await api.findLeftovers($('#left-root').value);
    s.running = false;
    $('#left-btn').textContent = 'Find leftovers';
    $('#left-btn').classList.add('primary');
    progress('determinate', 1);
    setTimeout(() => !s.running && progress('off'), 700);
    if (r.error) {
      $('#left-status').textContent = r.error;
      return;
    }
    s.items = r.items;
    s.selected.clear();
    const safe = r.items.filter(isSafe).length;
    $('#left-status').textContent =
      `${r.cancelled ? 'Stopped' : 'Done'}: looked through ${fmt.count(r.folders)} folders in ${fmt.duration(r.elapsed)} ` +
      `and compared against ${fmt.count(r.installedCount)} installed programs and games. ` +
      `Found ${fmt.count(r.items.length)} leftover${r.items.length === 1 ? '' : 's'}` +
      (r.items.length ? `, ${fmt.count(safe)} of them safe to remove.` : '.') +
      (r.unchecked ? ` ${fmt.count(r.unchecked)} programs couldn't be checked, so try again when the PC is less busy.` : '') +
      (r.stuck.length ? ` Skipped because Windows didn't respond: ${r.stuck.join(', ')}` : '');
    render();
  }

  $('#left-btn').addEventListener('click', () => (s.running ? api.cancelLeftovers() : run()));
  $('#left-show').addEventListener('change', render);

  function visible() {
    const f = $('#left-show').value;
    if (f === 'all') return s.items;
    if (f === 'safe') return s.items.filter(isSafe);
    return s.items.filter((it) => it.kind === f);
  }

  function statusBadge(it) {
    const app = it.app;
    const setup = it.kind === 'installer' ? 'setup file' : it.kind === 'repack' ? 'repack' : 'file';
    if (it.status === 'installed') {
      return { cls: 'ok', tip: `${app || it.installedAs} is already installed, so you don't need this ${setup}.` };
    }
    if (it.status === 'extracted') {
      return { cls: 'ok', tip: `Already unpacked to ${it.extractedTo}. Every file in it is there.` };
    }
    if (it.status === 'not-installed') {
      return {
        cls: 'warn',
        tip: app
          ? `${app} isn't installed.`
          : "Doesn't match anything installed. You may still want it.",
      };
    }
    if (it.maybeExtractedTo) return { cls: '', tip: `There's a folder with the same name next to it, but DiskSweep couldn't confirm it holds everything. Compare them before deleting.` };
    if (it.maybeFor) return { cls: '', tip: `The name looks like ${it.maybeFor}, which is installed, but it could be your own files. Look inside first.` };
    return { cls: '', tip: "No idea what this is for. Have a look before deleting it." };
  }

  // A summary at the top of the list: which downloads are for apps you already have.
  function notice() {
    const setups = s.items.filter((it) => it.kind === 'installer' || it.kind === 'repack');
    const have = setups.filter((it) => it.status === 'installed');
    const never = setups.filter((it) => it.status === 'not-installed');
    if (!have.length && !never.length) return null;
    const names = (list) => {
      const n = [...new Set(list.map((it) => it.app || it.name))];
      return n.length > 4 ? `${n.slice(0, 4).join(', ')} and ${n.length - 4} more` : n.join(', ');
    };
    return el('div', { class: 'left-notice' },
      have.length
        ? el('div', { text: `You already have ${names(have)}. Deleting the setup files frees ${fmt.bytes(have.reduce((a, it) => a + it.size, 0))}.` })
        : null,
      never.length
        ? el('div', { class: 'muted', text: `Downloaded but not installed: ${names(never)}.` })
        : null);
  }

  function render() {
    s.checks.clear();
    const safe = s.items.filter(isSafe);
    const safeBytes = safe.reduce((a, it) => a + it.size, 0);
    const total = s.items.reduce((a, it) => a + it.size, 0);
    $('#left-safe').textContent = s.items.length ? fmt.bytes(safeBytes) : '0 B';
    $('#left-safe-sub').textContent = s.items.length
      ? `${fmt.count(safe.length)} of ${fmt.count(s.items.length)} items, out of ${fmt.bytes(total)}`
      : '';
    const list = visible();
    const empty = $('#left-empty');
    empty.hidden = list.length > 0;
    if (!list.length && !s.running) {
      empty.querySelector('.empty-title').textContent = s.items.length ? 'Nothing of this kind' : 'No leftovers found';
      empty.querySelector('.empty-sub').textContent = s.items.length
        ? 'Pick another option under Show to see the rest.'
        : 'No setup files, repacks, disk images or archives over 1 MB were found here. Installed programs, games and code projects are never listed.';
    }
    const top = $('#left-show').value === 'all' ? notice() : null;
    $('#left-list').replaceChildren(...(top ? [top] : []), ...list.map(row));
    updateSelection();
  }

  function row(it) {
    const cb = el('input', { type: 'checkbox', 'aria-label': `Select ${it.path}` });
    cb.checked = s.selected.has(it.path);
    s.checks.set(it.path, cb);
    cb.addEventListener('change', () => {
      if (cb.checked) s.selected.add(it.path);
      else s.selected.delete(it.path);
      updateSelection();
    });
    const b = statusBadge(it);
    const i = it.path.lastIndexOf('\\');
    const where = it.path.slice(0, i);
    const detail = it.kind === 'repack'
      ? it.detail
      : it.parts
        ? `${it.parts.length} parts`
        : null;
    return el('label', { class: `litem panel${isSafe(it) ? ' safe' : ''}` },
      cb,
      el('div', { class: 'l-main' },
        el('div', { class: 'l-top' },
          el('span', { class: 'l-name', text: it.name, title: it.path }),
          el('span', { class: 'l-kind', text: KIND[it.kind] })),
        el('div', { class: 'l-sub', title: it.path },
          el('span', { text: where }),
          detail ? el('span', { class: 'l-detail', text: `, ${detail}` }) : null),
        el('div', { class: `l-why ${b.cls}`, text: b.tip })),
      el('div', { class: 'l-right' },
        el('span', { class: 'l-size', text: fmt.bytes(it.size) }),
        el('span', { class: 'l-date', text: it.mtime ? fmt.date(it.mtime) : '' })),
      el('button', {
        class: 'ghost small-btn', text: 'Show',
        onclick: (e) => {
          e.preventDefault();
          api.reveal(it.path);
        },
      }));
  }

  function selectedItems() {
    return s.items.filter((it) => s.selected.has(it.path));
  }

  function updateSelection() {
    const items = selectedItems();
    const n = items.length;
    $('#left-sel-size').textContent = fmt.bytes(items.reduce((a, it) => a + it.size, 0));
    $('#left-sel-count').textContent = n ? `${fmt.count(n)} item${n === 1 ? '' : 's'} selected` : 'Nothing selected';
    $('#left-trash').disabled = n === 0;
    $('#left-clear').disabled = n === 0;
    $('#left-select-safe').disabled = !s.items.some(isSafe);
  }

  $('#left-select-safe').addEventListener('click', () => {
    for (const it of s.items) if (isSafe(it)) s.selected.add(it.path);
    for (const [p, cb] of s.checks) cb.checked = s.selected.has(p);
    updateSelection();
  });
  $('#left-clear').addEventListener('click', () => {
    s.selected.clear();
    for (const cb of s.checks.values()) cb.checked = false;
    updateSelection();
  });

  $('#left-trash').addEventListener('click', async () => {
    const items = selectedItems();
    const r = await api.trashLeftovers({ items });
    if (r.cancelled) return;
    const moved = new Set(r.moved);
    s.items = s.items.filter((it) => !(it.parts || [it.path]).every((p) => moved.has(p)));
    s.selected.clear();
    const n = `${r.moved.length} item${r.moved.length === 1 ? '' : 's'}`;
    const did = r.mode === 'delete'
      ? `Permanently deleted ${n}. The space is free now.`
      : `Moved ${n} to the Recycle Bin. Empty it to get the space back.`;
    $('#left-status').textContent = r.failed.length
      ? `${did} ${r.failed.length} could not be removed (in use or no permission).`
      : did;
    render();
    refreshDrives();
  });

  window.__selftestLeftovers = async (root) => {
    if (root !== 'common') {
      const o = el('option', { value: root, text: root });
      $('#left-root').append(o);
      $('#left-root').value = root;
    }
    await run();
    $('#left-select-safe').click();
  };

  window.pageHooks = window.pageHooks || {};
  window.pageHooks.left = { show() {}, hide() {} };
})();
