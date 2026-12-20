const { app, BrowserWindow, Menu, clipboard, ipcMain, shell, dialog, Notification, nativeImage, nativeTheme } = require('electron');
const path = require('path');
const fsp = require('./src/realfs').promises;
const { spawn } = require('child_process');
const os = require('os');
const { Scanner } = require('./src/scanner');
const { windowsNeeds } = require('./src/lockedfiles');
const { removePath: removeSafely } = require('./src/remove');
const cleaner = require('./src/cleaner');
const memory = require('./src/memory');
const settingsFile = require('./src/settings');
const { History } = require('./src/history');
const { DuplicateFinder, isProgramFile } = require('./src/duplicates');

const scanner = new Scanner();
const monitor = new memory.MemoryMonitor();
const dupes = new DuplicateFinder();
const { LeftoverFinder } = require('./src/leftovers');
const games = require('./src/games');
const security = require('./src/security');
const { SuspicionFinder } = require('./src/suspicious');
// Self-tests can swap in a fake scanner so no real threat is ever needed.
const FAKE_DEFENDER = process.env.DISKSWEEP_SELFTEST && process.env.DISKSWEEP_FAKE_DEFENDER;
const defender = new security.DefenderScanner(FAKE_DEFENDER ? { exe: 'node', preArgs: [FAKE_DEFENDER] } : {});
const suspicion = new SuspicionFinder();
// Self-tests point these at a fake drive and a fake Steam folder.
const TRACK_ROOTS = process.env.DISKSWEEP_SELFTEST && process.env.DISKSWEEP_TRACK_ROOTS ? process.env.DISKSWEEP_TRACK_ROOTS.split('|') : undefined;
const STEAM_ROOT = (process.env.DISKSWEEP_SELFTEST && process.env.DISKSWEEP_STEAM_ROOT) || undefined;
let tracker = null;
function getTracker() {
  if (!tracker) {
    // Self-tests keep their tracking file in the test folder, never in your real settings.
    const dir = process.env.DISKSWEEP_SELFTEST || app.getPath('userData');
    tracker = new games.GameTracker(path.join(dir, 'game-tracking.json'), { roots: TRACK_ROOTS, steamRootPath: STEAM_ROOT });
  }
  return tracker;
}
const leftovers = new LeftoverFinder();
const { Uninstaller } = require('./src/uninstall');
let uninstaller = null;
function getUninstaller() {
  if (uninstaller) return uninstaller;
  const test = process.env.DISKSWEEP_SELFTEST;
  const opts = {
    storeFile: path.join(test || app.getPath('userData'), 'programs.json'),
    documents: app.getPath('documents'),
    steamRoot: STEAM_ROOT,
    openUrl: (u) => shell.openExternal(u),
    own: [path.dirname(process.execPath), app.getAppPath()],
  };
  // Self-tests use a fake program list and fake folders.
  if (test && process.env.DISKSWEEP_FAKE_PROGRAMS) {
    const fake = process.env.DISKSWEEP_FAKE_PROGRAMS;
    opts.readRegistry = async () => JSON.parse(await fsp.readFile(path.join(fake, 'programs.json'), 'utf8'));
    opts.listGames = async () => [];
    opts.places = [{ dir: path.join(fake, 'Program Files'), kind: 'program' }, { dir: path.join(fake, 'Local'), kind: 'data' }];
  }
  uninstaller = new Uninstaller(opts);
  return uninstaller;
}
let win;
let settings = settingsFile.clean();
const settingsPath = () => path.join(process.env.DISKSWEEP_SELFTEST || app.getPath('userData'), 'settings.json');
// Lets Windows show notifications under DiskSweep's name and icon.
if (process.platform === 'win32') app.setAppUserModelId('app.disksweep.desktop');

// DiskSweep's own processes are never offered for "End task".
monitor.protectedPids = () => new Set([process.pid, ...app.getAppMetrics().map((m) => m.pid)]);
monitor.listeners.add((data) => {
  if (win && !win.isDestroyed()) win.webContents.send('ram:update', data);
});

function fmt(bytes) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i ? 1 : 0)} ${u[i]}`;
}

// The title bar buttons are drawn by Windows, so they need the theme's colours too.
function windowColors() {
  return nativeTheme.shouldUseDarkColors
    ? { color: settings.titleBar.dark, symbolColor: '#ececec', height: 36 }
    : { color: settings.titleBar.light, symbolColor: '#1c1c1c', height: 36 };
}

function createWindow() {
  settings = settingsFile.load(settingsPath());
  nativeTheme.themeSource = process.env.DISKSWEEP_THEME || settings.theme; // the variable is for testing
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1040,
    minHeight: 640,
    backgroundColor: windowColors().color,
    title: 'DiskSweep',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: windowColors(),
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: !process.env.DISKSWEEP_SELFTEST,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (process.env.DISKSWEEP_SELFTEST) {
    const size = (process.env.DISKSWEEP_SELFTEST_SIZE || '').split('x').map(Number); // such as 1040x640
    if (size[1]) win.setSize(...size);
    selfTest();
  }
}

async function confirm(title, message, detail, okLabel) {
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    title,
    message,
    detail,
    buttons: ['Cancel', okLabel],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return r.response === 1;
}

// Asks how to delete: 'trash' (Recycle Bin), 'delete' (permanently) or null (cancelled).
// Cancel is the default button, so pressing Enter never deletes anything.
async function askDelete(title, message, detail) {
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    title,
    message,
    detail:
      `${detail}\n\nMove to Recycle Bin: you can restore it until you empty the bin.` +
      '\nDelete permanently: frees the space right away, but it cannot be undone.',
    buttons: ['Cancel', 'Move to Recycle Bin', 'Delete permanently'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return r.response === 1 ? 'trash' : r.response === 2 ? 'delete' : null;
}

// Every delete of a chosen file or folder ends up here.
const removePath = (p, mode) => removeSafely(p, mode, (x) => shell.trashItem(x));

async function listDrives() {
  const out = [];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`;
    try {
      const s = await fsp.statfs(root);
      out.push({ root, total: s.blocks * s.bsize, free: s.bavail * s.bsize });
    } catch {
      /* no drive */
    }
  }
  return out;
}

// Long jobs report a failure as { error }, so the page can show it instead of waiting forever.
const job = (fn) => async (...args) => {
  try {
    return await fn(...args);
  } catch (err) {
    return { error: `Something went wrong: ${err.message}` };
  }
};

// Drives and scanning

ipcMain.handle('drives:list', listDrives);

ipcMain.handle('folder:pick', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('scan:start', job(async (e, root) => {
  if (scanner.running) return { error: 'A scan is already running.' };
  const result = await scanner.scan(root, (p) => {
    if (!e.sender.isDestroyed()) e.sender.send('scan:progress', p);
  }).finally(() => {
    scanner.running = false;
  });
  return { ...result, ...(await hiddenSpace(root, result)), ...(await saveScan(root, result)) };
}));
ipcMain.handle('scan:cancel', () => scanner.cancel());
ipcMain.handle('scan:node', (e, id, depth) => scanner.getNode(id, depth));
ipcMain.handle('scan:trail', (e, id) => scanner.getTrail(id));
ipcMain.handle('scan:bigfiles', () => scanner.getBigFiles());
ipcMain.handle('scan:find', (e, p) => scanner.findFolder(p));

// Saved scans, for the What grew page

const isDrive = (root) => /^[a-z]:\\?$/i.test(root);
const scans = () => new History(path.join(process.env.DISKSWEEP_SELFTEST || app.getPath('userData'), 'scans'));

// How much of a drive is used by things the scan couldn't see.
async function hiddenSpace(root, result) {
  if (result.cancelled || result.onDisk == null || !isDrive(root)) return {};
  const [space, admin] = await Promise.all([fsp.statfs(root), cleaner.isAdmin()]);
  return { hidden: Math.max(0, (space.blocks - space.bfree) * space.bsize - result.onDisk), admin };
}

// Only finished scans of a whole drive are saved. A scan is still useful if this fails.
async function saveScan(root, result) {
  if (result.cancelled || !(isDrive(root) || process.env.DISKSWEEP_SELFTEST)) return {};
  try {
    const [space, info, admin, steam] = await Promise.all([
      fsp.statfs(root), fsp.stat(root), cleaner.isAdmin(), games.steamApps(STEAM_ROOT).catch(() => []),
    ]);
    const saved = await scans().add(scanner, {
      root,
      volume: info.dev, // two USB sticks can share a letter
      free: space.bavail * space.bsize,
      total: space.blocks * space.bsize,
      admin,
      names: Object.fromEntries(steam.map((a) => [a.appid, a.name])),
    });
    return { saved: saved.id };
  } catch (err) {
    return { notSaved: err.message };
  }
}

ipcMain.handle('history:list', () => scans().list());
ipcMain.handle('history:compare', job(async (e, from, to) =>
  scans().compare(from, to, await games.steamApps(STEAM_ROOT).catch(() => []))));
ipcMain.handle('history:clear', async () => {
  const ok = await confirm(
    'Delete saved scans',
    'Delete all saved scans?',
    'What grew will start again from your next scan. None of your own files are touched.',
    'Delete'
  );
  if (ok) await scans().clear();
  return ok;
});

// Explorer and Recycle Bin actions

ipcMain.handle('item:reveal', (e, p) => shell.showItemInFolder(p));
ipcMain.handle('item:open', (e, p) => shell.openPath(p));

// The right-click menu. Resolves with 'inside' or 'delete' for the page to do, or null.
ipcMain.handle('item:menu', (e, { path: p, name, kind, inside, remove }) => new Promise((resolve) => {
  const reason = windowsNeeds(p);
  const items = [];
  if (inside) items.push({ label: 'Look inside', click: () => resolve('inside') });
  if (kind === 'folder') items.push({ label: 'Open in Explorer', click: () => shell.openPath(p) });
  else items.push({ label: 'Show in Explorer', click: () => shell.showItemInFolder(p) });
  items.push({ label: 'Copy path', click: () => clipboard.writeText(p) });
  if (remove) {
    items.push({ type: 'separator' });
    if (reason) items.push({ label: `Can't be deleted. ${reason}`, enabled: false });
    else items.push({ label: `Delete ${name.length > 40 ? `${name.slice(0, 40)}…` : name}…`.replace(/&/g, '&&'), click: () => resolve('delete') });
  }
  // Windows can report the menu as closed just before the click arrives.
  Menu.buildFromTemplate(items).popup({ window: win, callback: () => setTimeout(() => resolve(null), 300) });
}));

const SYSTEM_DIRS = [
  process.env.WINDIR || 'C:\\Windows',
  process.env.ProgramFiles || 'C:\\Program Files',
  process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
  process.env.ProgramData || 'C:\\ProgramData',
].map((d) => d.toLowerCase());

function systemWarning(p) {
  const lp = p.toLowerCase();
  const root = /^[a-z]:\\?$/.test(lp);
  if (root || SYSTEM_DIRS.some((d) => lp === d || lp.startsWith(d + '\\'))) {
    return '\n\n⚠ This is inside a Windows or program folder. Deleting it can break Windows or an installed app. To remove a program, uninstall it from Settings → Apps instead.';
  }
  return '';
}

ipcMain.handle('item:trash', async (e, { path: p, size, kind, nodeId }) => {
  const reason = windowsNeeds(p);
  if (reason) return { error: `${reason} DiskSweep won't delete it.` };
  const mode = await askDelete(
    `Delete ${kind}`,
    `Delete this ${kind} (${fmt(size)})?`,
    `${p}${systemWarning(p)}`
  );
  if (!mode) return { cancelled: true };
  try {
    await removePath(p, mode);
  } catch (err) {
    return { error: err.message };
  }
  if (kind === 'folder') scanner.removeFolder(nodeId);
  else scanner.removeFile(p);
  return { ok: true, mode };
});

// Cleaner

ipcMain.handle('clean:items', () => cleaner.describe());
ipcMain.handle('clean:analyze', (e, ids) => cleaner.analyze(ids));

ipcMain.handle('clean:run', async (e, { ids, summary }) => {
  const ok = await confirm(
    'Clean caches',
    `Permanently delete ${summary.total} of cache files?`,
    `${summary.lines.join('\n')}\n\nThese files skip the Recycle Bin. They are caches that programs rebuild or download again when needed.`,
    'Delete'
  );
  if (!ok) return { cancelled: true };
  const results = await cleaner.clean(ids, (r) => {
    if (!e.sender.isDestroyed()) e.sender.send('clean:item-done', r);
  });
  return { results };
});

// Start DiskSweep again with administrator rights (Windows asks you first), then close this copy.
// drive: scan this one right after starting again, for example "C:\\".
ipcMain.handle('app:elevate', async (e, drive) => {
  const args = app.isPackaged ? [] : [app.getAppPath()];
  if (isDrive(String(drive))) args.push(`--scan=${drive[0]}`);
  const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const cmd = `Start-Process -FilePath ${quote(process.env.PORTABLE_EXECUTABLE_FILE || process.execPath)} -Verb RunAs` +
    (args.length ? ` -ArgumentList ${args.map((a) => quote(`"${a}"`)).join(',')}` : '');
  app.releaseSingleInstanceLock(); // the new one needs it
  const ok = await new Promise((resolve) => {
    require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { windowsHide: true }, (err) => resolve(!err));
  });
  if (ok) app.quit();
  else app.requestSingleInstanceLock();
  return { ok };
});

ipcMain.handle('app:start-scan', () => {
  const arg = process.argv.find((a) => /^--scan=[a-z]$/i.test(a));
  return arg ? `${arg.slice(-1).toUpperCase()}:\\` : null;
});

ipcMain.handle('bin:size', async () => {
  const drives = (await listDrives()).map((d) => d.root);
  return cleaner.recycleBinSize(drives);
});

ipcMain.handle('bin:empty', async (e, size) => {
  const ok = await confirm(
    'Empty Recycle Bin',
    'Permanently delete everything in the Recycle Bin?',
    `About ${fmt(size)} on all drives.\n\nThis cannot be undone.`,
    'Empty Recycle Bin'
  );
  if (!ok) return { cancelled: true };
  const r = await cleaner.emptyRecycleBin();
  return { ok: r.ok, error: r.ok ? null : r.stderr };
});

ipcMain.handle('tools:cleanmgr', () => {
  spawn('cleanmgr.exe', [], { detached: true, stdio: 'ignore' }).unref();
});
ipcMain.handle('tools:storage', () => shell.openExternal('ms-settings:storagesense'));

// Memory

const iconCache = new Map();
ipcMain.handle('sys:icon', async (e, p) => {
  if (!p) return null;
  if (iconCache.has(p)) return iconCache.get(p);
  let target = p;
  if (/\.lnk$/i.test(p)) {
    try {
      target = shell.readShortcutLink(p).target || p;
    } catch {
      /* keep the shortcut itself */
    }
  }
  // Windows shows a blank page for .ico files, so load the picture itself.
  if (/\.ico$/i.test(target)) {
    const img = nativeImage.createFromPath(target);
    const pic = img.isEmpty() ? null : img.resize({ width: 32, height: 32, quality: 'best' }).toDataURL();
    iconCache.set(p, pic);
    return pic;
  }
  let url = null;
  try {
    const img = await app.getFileIcon(target, { size: 'normal' });
    const generic = await genericIcon();
    url = generic && img.toPNG().equals(generic) ? null : img.toDataURL();
  } catch {
    url = null;
  }
  // Electron sometimes returns Windows' blank icon even for programs that have one,
  // so read the icon straight from the file. Files with no icon stay null.
  if (!url) url = await extractIcon(target);
  iconCache.set(p, url);
  return url;
});

const ICON_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class DsIcon {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern uint ExtractIconEx(string file, int index, IntPtr[] large, IntPtr[] small, uint count);
}
"@
$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
foreach ($p in $paths) {
  $out = ''
  if ((Test-Path -LiteralPath $p) -and [DsIcon]::ExtractIconEx($p, -1, $null, $null, 0) -gt 0) {
    $icon = [System.Drawing.Icon]::ExtractAssociatedIcon($p)
    if ($icon) {
      $ms = New-Object IO.MemoryStream
      $icon.ToBitmap().Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $out = [Convert]::ToBase64String($ms.ToArray())
    }
  }
  [Console]::Out.WriteLine("$out")
}
`;

let iconQueue = new Map(); // path -> [resolve]
let iconTimer = null;
function extractIcon(p) {
  return new Promise((resolve) => {
    if (!iconQueue.has(p)) iconQueue.set(p, []);
    iconQueue.get(p).push(resolve);
    clearTimeout(iconTimer);
    iconTimer = setTimeout(flushIcons, 150);
  });
}

function flushIcons() {
  const batch = iconQueue;
  iconQueue = new Map();
  const paths = [...batch.keys()];
  const done = (urls) => paths.forEach((p, i) => batch.get(p).forEach((r) => r(urls[i] || null)));
  const child = require('child_process').execFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(ICON_SCRIPT, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024 },
    (err, stdout) => {
      const lines = String(stdout || '').split(/\r?\n/);
      done(paths.map((_, i) => (lines[i] && lines[i].trim() ? `data:image/png;base64,${lines[i].trim()}` : null)));
    }
  );
  child.stdin.on('error', () => {});
  // On stdin, because a long list doesn't fit on a command line.
  child.stdin.end(Buffer.from(JSON.stringify(paths)).toString('base64'));
}

let genericPng;
async function genericIcon() {
  if (genericPng === undefined) {
    try {
      genericPng = (await app.getFileIcon('C:\\__disksweep_no_such_file__.exe', { size: 'normal' })).toPNG();
    } catch {
      genericPng = null;
    }
  }
  return genericPng;
}

ipcMain.handle('ram:quick', () => memory.quickStats());
ipcMain.handle('ram:start', () => {
  monitor.start();
  return monitor.latest;
});
ipcMain.handle('ram:stop', () => monitor.stop());

ipcMain.handle('ram:endtask', async (e, { name, pids, bytes }) => {
  const ok = await confirm(
    'End task',
    `End ${name}?`,
    `This closes ${pids.length} process${pids.length === 1 ? '' : 'es'} using about ${fmt(bytes)} of memory.\n\nAny unsaved work in ${name} will be lost.`,
    'End task'
  );
  if (!ok) return { cancelled: true };
  return memory.endTask(pids);
});

ipcMain.handle('startup:list', async () => {
  const r = await memory.listStartup();
  return r;
});
ipcMain.handle('startup:set', (e, item, enabled) => memory.setStartup(item, enabled));

// Duplicates

ipcMain.handle('sys:home', () => os.homedir());

ipcMain.handle('dupes:find', job(async (e, root, opts) => {
  if (dupes.running) return { error: 'A search is already running.' };
  return dupes.find(root, opts, (p) => {
    if (!e.sender.isDestroyed()) e.sender.send('dupes:progress', p);
  });
}));
ipcMain.handle('dupes:cancel', () => dupes.cancel());

ipcMain.handle('dupes:trash', async (e, { paths, total }) => {
  const list = paths.slice(0, 12).map((p) => `•  ${p}`);
  if (paths.length > 12) list.push(`…and ${paths.length - 12} more`);
  const mode = await askDelete(
    'Delete duplicates',
    `Delete ${paths.length} duplicate file${paths.length === 1 ? '' : 's'} (${fmt(total)})?`,
    `${list.join('\n')}\n\nOne copy of every file is always kept.` +
      (paths.some(isProgramFile)
        ? '\n\n⚠ Some of these belong to installed programs or games. Removing them can stop those programs from working.'
        : '')
  );
  if (!mode) return { cancelled: true };
  const moved = [];
  const failed = [];
  for (const p of paths) {
    try {
      await removePath(p, mode);
      moved.push(p);
    } catch (err) {
      failed.push({ path: p, error: err.message });
    }
  }
  return { moved, failed, mode };
});

// Leftover installers

ipcMain.handle('left:find', job(async (e, mode) => {
  if (leftovers.running) return { error: 'A search is already running.' };
  const drives = (await listDrives()).map((d) => d.root);
  const r = await leftovers.find(mode, drives, (p) => {
    if (!e.sender.isDestroyed()) e.sender.send('left:progress', p);
  });
  notifyLeftovers(r);
  return r;
}));

// A Windows notification with what the scan found, so it's seen even if DiskSweep is in the background.
function notifyLeftovers(r) {
  if (process.env.DISKSWEEP_SELFTEST || r.cancelled || !Notification.isSupported()) return;
  const setups = r.items.filter((it) => it.kind === 'installer' || it.kind === 'repack');
  const have = setups.filter((it) => it.status === 'installed');
  const never = setups.filter((it) => it.status === 'not-installed');
  if (!have.length && !never.length) return;
  const list = (items) => {
    const n = [...new Set(items.map((it) => it.app || it.name))];
    return n.length > 3 ? `${n.slice(0, 3).join(', ')} +${n.length - 3}` : n.join(', ');
  };
  const lines = [];
  if (have.length) {
    lines.push(`Already installed: ${list(have)}. Their setup files (${fmt(have.reduce((a, it) => a + it.size, 0))}) can be deleted.`);
  }
  if (never.length) lines.push(`Never installed: ${list(never)}.`);
  const n = new Notification({
    title: `DiskSweep found ${setups.length} setup file${setups.length === 1 ? '' : 's'}`,
    body: lines.join('\n'),
    icon: path.join(__dirname, 'build', 'icon.png'),
  });
  n.on('click', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.webContents.executeJavaScript(`document.querySelector('[data-tab="left"]').click()`).catch(() => {});
  });
  n.show();
}
ipcMain.handle('left:cancel', () => leftovers.cancel());

ipcMain.handle('left:trash', async (e, { items }) => {
  const total = items.reduce((a, it) => a + it.size, 0);
  const list = items.slice(0, 12).map((it) => `•  ${it.path}${it.parts ? ` (+${it.parts.length - 1} more parts)` : ''}`);
  if (items.length > 12) list.push(`…and ${items.length - 12} more`);
  const notInstalled = items.filter((it) => it.status !== 'installed' && it.status !== 'extracted').length;
  const mode = await askDelete(
    'Delete leftovers',
    `Delete ${items.length} item${items.length === 1 ? '' : 's'} (${fmt(total)})?`,
    `${list.join('\n')}` +
      (notInstalled
        ? `\n\n⚠ ${notInstalled} of these don't look installed yet. If you still want to install them, keep them.`
        : '')
  );
  if (!mode) return { cancelled: true };
  const moved = [];
  const failed = [];
  for (const it of items) {
    for (const p of it.parts || [it.path]) {
      try {
        await removePath(p, mode);
        moved.push(p);
      } catch (err) {
        failed.push({ path: p, error: err.message });
      }
    }
  }
  return { moved, failed, mode };
});

// Games

ipcMain.handle('games:list', async () => {
  const t = getTracker();
  const [list, leftovers, tracking] = await Promise.all([
    games.listGames(STEAM_ROOT),
    t.names().then((names) => games.steamLeftovers(names, STEAM_ROOT)),
    t.status(),
  ]);
  return { games: list, leftovers, tracking };
});

const gamesProgress = (e) => (p) => {
  if (!e.sender.isDestroyed()) e.sender.send('games:progress', p);
};
ipcMain.handle('games:track-start', job((e, label) => getTracker().start(label, listDrives, gamesProgress(e))));
ipcMain.handle('games:track-check', job((e) => getTracker().check(listDrives, gamesProgress(e))));
ipcMain.handle('games:track-stop', () => getTracker().stop());
ipcMain.handle('games:cancel', () => getTracker().cancel());

// Opens Steam's own uninstall dialog for the game.
ipcMain.handle('games:uninstall', (e, appid) => {
  if (!/^\d+$/.test(String(appid))) return { error: 'Not a Steam game.' };
  shell.openExternal(`steam://uninstall/${appid}`);
  return { ok: true };
});

ipcMain.handle('games:delete', async (e, { items }) => {
  const names = await getTracker().names();
  const safe = [];
  for (const it of items) if (await games.isSafeToDelete(it.path, STEAM_ROOT, names)) safe.push(it);
  if (!safe.length) return { cancelled: true, refused: items.length };
  const total = safe.reduce((s, it) => s + (it.size || 0), 0);
  const list = safe.slice(0, 12).map((it) => `•  ${it.label || ''}${it.label ? ': ' : ''}${it.path}`);
  if (safe.length > 12) list.push(`…and ${safe.length - 12} more`);
  const mode = await askDelete(
    'Delete game leftovers',
    `Delete ${safe.length} item${safe.length === 1 ? '' : 's'} (${fmt(total)})?`,
    list.join('\n')
  );
  if (!mode) return { cancelled: true };
  const moved = [];
  const failed = [];
  for (const it of safe) {
    try {
      await removePath(it.path, mode);
      moved.push(it.path);
    } catch (err) {
      failed.push({ path: it.path, error: err.message });
    }
  }
  return { moved, failed, mode, refused: items.length - safe.length };
});

// Uninstall

ipcMain.handle('app:version', () => app.getVersion());

// Asked for while the page loads, so it never shows the wrong colours first.
ipcMain.on('settings:get', (e) => {
  e.returnValue = settings;
});
ipcMain.handle('settings:save', (e, s) => {
  settings = settingsFile.clean(s);
  settingsFile.save(settingsPath(), settings);
  nativeTheme.themeSource = settings.theme;
  win.setTitleBarOverlay(windowColors());
});
ipcMain.handle('uninst:list', () => getUninstaller().list());
ipcMain.handle('uninst:size', (e, id) => getUninstaller().sizeOf(id));
ipcMain.handle('uninst:state', (e, id) => getUninstaller().state(id));
ipcMain.handle('uninst:check', (e, id) => getUninstaller().check(id));
ipcMain.handle('uninst:dismiss', (e, id) => getUninstaller().dismiss(id));
ipcMain.handle('uninst:settings', () => shell.openExternal('ms-settings:appsfeatures'));

ipcMain.handle('uninst:start', async (e, id) => {
  const u = getUninstaller();
  const p = u.find(id);
  if (!p) return { error: 'That program is no longer in the list. Press Refresh.' };
  const ok = process.env.DISKSWEEP_SELFTEST || (await confirm(
    'Uninstall',
    `Uninstall ${p.name}?`,
    (p.system ? 'This looks like a driver or a part of Windows that other programs may need. Only remove it if you know why it is there.\n\n' : '') +
      (p.source === 'Windows'
        ? 'This starts the program\'s own uninstaller. Some start removing right away, without asking again.'
        : `This opens ${p.source}, where you confirm it.`) +
      '\n\nIf you may use it again, back up anything you want to keep first.',
    'Uninstall'
  ));
  return ok ? u.start(id) : { cancelled: true };
});

ipcMain.handle('uninst:delete', async (e, { id, paths }) => {
  const u = getUninstaller();
  const wanted = Array.isArray(paths) ? paths : [];
  const safe = await u.verify(id, wanted);
  if (!safe.length) return { cancelled: true, refused: wanted.length };
  const mode = await askDelete(
    'Delete leftovers',
    `Delete ${safe.length} folder${safe.length === 1 ? '' : 's'} (${fmt(safe.reduce((a, it) => a + it.size, 0))})?`,
    safe.map((it) => `•  ${it.path}`).join('\n')
  );
  if (!mode) return { cancelled: true };
  const moved = [];
  const failed = [];
  for (const it of safe) {
    try {
      await removePath(it.path, mode);
      moved.push(it.path);
    } catch (err) {
      failed.push({ path: it.path, error: err.message });
    }
  }
  return { moved, failed, mode };
});

// Security

ipcMain.handle('sec:status', () => security.status());

ipcMain.handle('sec:scan', async (e, type, target) => {
  const downloads = type === 'downloads';
  const r = await defender.scan(downloads ? 'custom' : type, downloads ? app.getPath('downloads') : target);
  if (downloads && r.type) r.type = 'downloads';
  notifyScan(r);
  return r;
});

// Scans can take long, so tell the user when one ends while they're doing something else.
function notifyScan(r) {
  if (process.env.DISKSWEEP_SELFTEST || r.cancelled || !Notification.isSupported()) return;
  if (win && !win.isDestroyed() && win.isFocused()) return;
  const n = r.threats ? r.threats.length : 0;
  const note = new Notification({
    title: r.error ? 'The virus scan did not finish' : n ? `Defender found ${n} threat${n === 1 ? '' : 's'}` : 'Defender found no threats',
    body: r.error || (n ? 'Open DiskSweep to see what was found.' : 'The scan you started in DiskSweep has finished.'),
    icon: path.join(__dirname, 'build', 'icon.png'),
  });
  note.on('click', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  note.show();
}

ipcMain.handle('sec:stop', () => {
  defender.cancel();
  suspicion.cancel();
});
ipcMain.handle('sec:update', () => defender.update());

ipcMain.handle('sec:remove', async (e, paths) => {
  const list = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && path.isAbsolute(p));
  if (!list.length) return { cancelled: true };
  const names = list.slice(0, 12).map((p) => `•  ${p}`);
  if (list.length > 12) names.push(`…and ${list.length - 12} more`);
  const ok = await confirm(
    'Remove threats',
    `Let Microsoft Defender remove ${list.length} file${list.length === 1 ? '' : 's'}?`,
    `${names.join('\n')}\n\nDefender usually puts them in quarantine, where they can't run. You can see them in Windows Security under Protection history.`,
    'Remove'
  );
  return ok ? defender.remove(list) : { cancelled: true };
});

ipcMain.handle('sec:check', (e) => {
  const only = process.env.DISKSWEEP_SELFTEST && process.env.DISKSWEEP_SELFTEST_SUSPICIOUS;
  return suspicion.find(
    {
      dirs: { downloads: app.getPath('downloads'), desktop: app.getPath('desktop'), documents: app.getPath('documents') },
      only: only ? [{ dir: only, depth: 4, kind: 'user' }] : undefined,
      own: [process.execPath, process.env.PORTABLE_EXECUTABLE_FILE],
    },
    (p) => {
      if (!e.sender.isDestroyed()) e.sender.send('sec:progress', p);
    }
  );
});

ipcMain.handle('sec:open', () => shell.openExternal('windowsdefender://threat/'));

// Self-test: scan a folder, screenshot each tab, quit

async function selfTest() {
  const outDir = process.env.DISKSWEEP_SELFTEST;
  const target = process.env.DISKSWEEP_SELFTEST_PATH || app.getAppPath();
  const shot = async (name) => {
    win.focus();
    await new Promise((r) => setTimeout(r, 1200));
    // Hidden windows pause repaints, so never wait more than a second for one.
    await win.webContents.executeJavaScript(
      'new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(r)); setTimeout(r, 1000); })'
    );
    win.webContents.invalidate();
    await new Promise((r) => setTimeout(r, 300));
    let img;
    try {
      img = await win.webContents.capturePage();
    } catch {
      return; // screen capture can fail on some GPUs; the state.json check still runs
    }
    await fsp.writeFile(path.join(outDir, name), img.toPNG());
  };
  const log = (m) => require('fs').appendFileSync(path.join(outDir, 'console.log'), `${m}\n`);
  win.webContents.on('console-message', (event) => log(`[${event.level}] ${event.message} (${event.sourceId}:${event.lineNumber})`));
  win.webContents.on('preload-error', (e, p, err) => log(`preload error: ${err}`));
  win.webContents.on('render-process-gone', (e, d) => log(`renderer gone: ${d.reason}`));
  win.webContents.once('did-finish-load', async () => {
    try {
      await new Promise((r) => setTimeout(r, 1000));
      win.webContents.executeJavaScript(`window.__selftestScan(${JSON.stringify(target)}); 0`);
      const isDone = `/^(Done|Stopped)/.test(document.querySelector('#scan-status').textContent)`;
      for (let i = 0; !(await win.webContents.executeJavaScript(isDone)); i++) {
        if (i % 6 === 0) log(`waiting: ${await win.webContents.executeJavaScript(`document.querySelector('#scan-status').textContent`)}`);
        await new Promise((r) => setTimeout(r, 500));
      }
      await shot('1-map.png');
      await win.webContents.executeJavaScript(
        `(async () => { const n = await api.node(state.rootId, 1); const big = n.children[0]; if (big) await navigate(big.id, { dir: 'in', x: 200, y: 200 }); })()`
      );
      await shot('1b-map-zoomed.png');
      await win.webContents.executeJavaScript('zoomOut()');
      await win.webContents.executeJavaScript(`document.querySelector('[data-tab="files"]').click()`);
      await shot('2-files.png');
      await win.webContents.executeJavaScript(`document.querySelector('[data-tab="grew"]').click()`);
      await shot('2b-grew.png');
      await win.webContents.executeJavaScript(`document.querySelector('[data-tab="clean"]').click()`);
      await new Promise((r) => setTimeout(r, 6000));
      await shot('3-clean.png');
      const dupesPath = process.env.DISKSWEEP_SELFTEST_DUPES;
      if (dupesPath) {
        await win.webContents.executeJavaScript(`document.querySelector('[data-tab="dupes"]').click()`);
        await win.webContents.executeJavaScript(`window.__selftestDupes(${JSON.stringify(dupesPath)}, 102400)`);
        await shot('4-dupes.png');
      }
      const leftPath = process.env.DISKSWEEP_SELFTEST_LEFTOVERS;
      if (leftPath) {
        await win.webContents.executeJavaScript(`document.querySelector('[data-tab="left"]').click()`);
        await win.webContents.executeJavaScript(`window.__selftestLeftovers(${JSON.stringify(leftPath)})`);
        await shot('4b-leftovers.png');
      }
      if (process.env.DISKSWEEP_SELFTEST_GAMES) {
        await win.webContents.executeJavaScript(`document.querySelector('[data-tab="games"]').click()`);
        await win.webContents.executeJavaScript('window.__selftestGamesStart()');
        const mutate = process.env.DISKSWEEP_SELFTEST_GAMES_MUTATE;
        if (mutate) require(mutate)();
        await win.webContents.executeJavaScript('window.__selftestGamesCheck()');
        await shot('4c-games.png');
      }
      if (process.env.DISKSWEEP_FAKE_PROGRAMS || process.env.DISKSWEEP_SELFTEST_UNLIST) {
        await win.webContents.executeJavaScript(`document.querySelector('[data-tab="un"]').click()`);
        await new Promise((r) => setTimeout(r, 6000));
        if (process.env.DISKSWEEP_FAKE_PROGRAMS) await win.webContents.executeJavaScript(`window.__selftestUninstall('Fake Game 1.2.3')`);
        await shot('4e-uninstall.png');
      }
      if (process.env.DISKSWEEP_SELFTEST_SECURITY) {
        await win.webContents.executeJavaScript(`document.querySelector('[data-tab="sec"]').click()`);
        await win.webContents.executeJavaScript(`window.__selftestSecurity(${JSON.stringify(process.env.DISKSWEEP_SELFTEST_SECURITY)})`);
        await shot('4d-security.png');
      }
      await win.webContents.executeJavaScript(`document.querySelector('[data-tab="look"]').click()`);
      await shot('6-appearance.png');
      await win.webContents.executeJavaScript(`document.querySelector('[data-tab="ram"]').click()`);
      await new Promise((r) => setTimeout(r, 12000));
      await shot('5-ram.png');
      const state = await win.webContents.executeJavaScript(`({
        activeTab: document.querySelector('.tab.active').id,
        cleanItems: document.querySelectorAll('.citem').length,
        cleanTotal: document.querySelector('#clean-total').textContent,
        binSize: document.querySelector('#bin-size').textContent,
        scanStatus: document.querySelector('#scan-status').textContent,
        grew: document.querySelector('#grew-list').innerText.slice(0, 3000),
        largeFiles: document.querySelectorAll('#files-body tr').length,
        keptFiles: [...document.querySelectorAll('#files-body .keep')].map((x) => x.closest('tr').innerText),
        dupeStatus: document.querySelector('#dupe-status').textContent,
        dupeGroups: document.querySelectorAll('.dgroup').length,
        dupeSelected: document.querySelector('#dupe-sel-count').textContent,
        leftStatus: document.querySelector('#left-status').textContent,
        leftItems: [...document.querySelectorAll('.litem')].map((r) => r.querySelector('.l-name').textContent + ' | ' + r.querySelector('.l-why').textContent + ' | ' + r.querySelector('.l-size').textContent + (r.querySelector('input').checked ? ' | selected' : '')),
        leftSelected: document.querySelector('#left-sel-size').textContent,
        gamesStatus: document.querySelector('#games-status').textContent,
        gamesList: [...document.querySelectorAll('.game-row')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim()),
        trackRows: [...document.querySelectorAll('.track-row')].map((r) => r.querySelector('.tr-label').textContent + ' | ' + r.querySelector('.tr-size').textContent + ' | ' + r.dataset.kind),
        gameLeftovers: [...document.querySelectorAll('.gl-row')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim()),
        version: document.querySelector('#app-version').textContent,
        unStatus: document.querySelector('#un-status').textContent,
        unCount: document.querySelector('#un-count').textContent,
        unLeft: [...document.querySelectorAll('.un-left')].map((r) => r.querySelector('.tr-label').textContent + ' | ' + r.querySelector('.tr-path').textContent.split(String.fromCharCode(92)).slice(-2).join('/') + ' | ' + r.querySelector('.lbadge').textContent + (r.querySelector('input') ? (r.querySelector('input').checked ? ' | ticked' : ' | unticked') : ' | no checkbox')),
        secCard: document.querySelector('#sec-card').innerText,
        secThreats: [...document.querySelectorAll('#sec-threats .sec-row, #sec-threats .sec-clean')].map((r) => r.innerText),
        secSuspicious: [...document.querySelectorAll('#sus-list .sec-row, #sus-list .sec-clean')].map((r) => r.innerText),
        secHistory: document.querySelectorAll('#sec-history .sec-row').length,
        ramPct: document.querySelector('#ram-pct').textContent,
        programs: document.querySelectorAll('.prog').length,
        startupApps: document.querySelectorAll('.st-row').length,
        advice: [...document.querySelectorAll('.tip-title')].map((t) => t.textContent),
        icons: [...document.querySelectorAll('.prog')].slice(0, 16).map((r) =>
          r.querySelector('.p-name').textContent + ' = ' +
          (r.querySelector('img') ? 'icon' : r.querySelector('.win-ico') ? 'windows tile' : 'letter tile')),
      })`);
      await fsp.writeFile(path.join(outDir, 'state.json'), JSON.stringify(state, null, 2));
    } catch (err) {
      console.error('SELFTEST FAILED', err);
    }
    app.quit();
  });
}

nativeTheme.on('updated', () => {
  if (win && !win.isDestroyed()) win.setTitleBarOverlay(windowColors());
});
// Opening DiskSweep again shows the window that's already there.
if (process.env.DISKSWEEP_SELFTEST || app.requestSingleInstanceLock()) {
  app.whenReady().then(createWindow);
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
} else {
  app.quit();
}
app.on('window-all-closed', () => {
  monitor.stop();
  app.quit();
});
app.on('before-quit', () => {
  monitor.stop();
  defender.cancel();
});
