// Games: installed Steam and Epic games, files left behind by uninstalled Steam games,
// and "tracking": a size map of the whole drive taken before installing a game, compared
// with a new one after uninstalling it, to show where the space went.
const fs = require('./realfs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const { Scanner } = require('./scanner');

const MB = 1024 * 1024;
const KEEP_MIN = 2 * MB; // folders smaller than this are left out of the size map
const KEEP_DEPTH = 9; // and so are folders deeper than this below the drive root
const SHOW_MIN = 20 * MB; // growth smaller than this isn't listed

function run(cmd, args, timeout = 30000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 8 * MB }, (err, stdout) => resolve(String(stdout || '')));
  });
}

// Steam

// Reads a value like  "name"		"Counter-Strike 2"  from Steam's text files.
function vdfValue(text, key) {
  const m = text.match(new RegExp(`"${key}"\\s+"([^"]*)"`, 'i'));
  return m ? m[1].replace(/\\\\/g, '\\') : null;
}

let steamRootCache;
async function steamRoot() {
  if (steamRootCache !== undefined) return steamRootCache;
  const out = await run('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath']);
  const m = out.match(/SteamPath\s+REG_SZ\s+(.+)/i);
  steamRootCache = m ? path.normalize(m[1].trim()) : null;
  return steamRootCache;
}

async function steamLibraries(root) {
  root = root || (await steamRoot());
  if (!root) return [];
  const libs = [path.join(root, 'steamapps')];
  try {
    const text = await fsp.readFile(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8');
    for (const m of text.matchAll(/"path"\s+"([^"]+)"/gi)) libs.push(path.join(m[1].replace(/\\\\/g, '\\'), 'steamapps'));
  } catch {
    /* only the main library */
  }
  const seen = new Set();
  return libs.filter((l) => {
    const k = l.toLowerCase();
    if (seen.has(k) || !fs.existsSync(l)) return false;
    seen.add(k);
    return true;
  });
}

// Steam's StateFlags: 4 = fully installed; 2/1024/... = updating or downloading.
async function steamApps(root) {
  const apps = [];
  for (const lib of await steamLibraries(root)) {
    let names = [];
    try {
      names = (await fsp.readdir(lib)).filter((n) => /^appmanifest_\d+\.acf$/i.test(n));
    } catch {
      continue;
    }
    for (const n of names) {
      let text;
      try {
        text = await fsp.readFile(path.join(lib, n), 'utf8');
      } catch {
        continue;
      }
      const appid = vdfValue(text, 'appid');
      const installdir = vdfValue(text, 'installdir');
      if (!appid) continue;
      const flags = Number(vdfValue(text, 'StateFlags') || 0);
      const toDl = Number(vdfValue(text, 'BytesToDownload') || 0);
      const done = Number(vdfValue(text, 'BytesDownloaded') || 0);
      apps.push({
        launcher: 'Steam',
        appid,
        name: vdfValue(text, 'name') || `Steam app ${appid}`,
        installdir,
        library: lib,
        path: installdir ? path.join(lib, 'common', installdir) : null,
        size: Number(vdfValue(text, 'SizeOnDisk') || 0),
        lastPlayed: Number(vdfValue(text, 'LastPlayed') || 0) * 1000,
        downloading: flags !== 4 && toDl > done,
        progress: toDl ? done / toDl : null,
        tool: /^(228980|1070560|1391110|1628350|1493710)$/.test(appid) || /redistributable|steamworks|proton|steam linux runtime/i.test(vdfValue(text, 'name') || ''),
      });
    }
  }
  return apps;
}

async function epicGames() {
  const dir = path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests');
  const out = [];
  let names = [];
  try {
    names = (await fsp.readdir(dir)).filter((n) => n.toLowerCase().endsWith('.item'));
  } catch {
    return out;
  }
  for (const n of names) {
    try {
      const j = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8'));
      if (!j.DisplayName || !j.InstallLocation) continue;
      out.push({
        launcher: 'Epic',
        appid: j.AppName || j.CatalogItemId || n,
        name: j.DisplayName,
        path: j.InstallLocation,
        size: Number(j.InstallSize || 0),
        lastPlayed: 0,
        downloading: Boolean(j.bIsIncompleteInstall),
      });
    } catch {
      /* unreadable manifest */
    }
  }
  return out;
}

// Folder and file names games use for saves, worlds and characters. Config folders inside
// Unreal's "Saved" folder are settings, not saves.
const SAVE_DIR = /^(saves?|savegames?|saved ?games|savedata|players?|profiles?|worlds?|universe|storage|cloud_?saves?(_files)?|characters?|slots?|remote)$/i;
const SAVE_FILE = /(save|\.sav$|\.cgp$|\.player$|\.world$|\.ess$|\.sl2$|\.backup$|\.ksav$|\.rpgsave$|\.dat\.bak$)/i;
const NOT_SAVE_UNDER = /^(config|logs?|crashes|crashreportclient|webcache|shadercache|mods)$/i;

// Finds save files in a folder. Returns up to 3 examples (paths below the folder), or [].
async function findSaves(dir) {
  const found = [];
  const queue = [[dir, false]];
  let seen = 0;
  while (queue.length && found.length < 3 && seen < 20000) {
    const [d, inSaveDir] = queue.shift();
    let entries;
    try {
      entries = await fsp.readdir(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      seen++;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (NOT_SAVE_UNDER.test(e.name)) continue;
        queue.push([p, inSaveDir || SAVE_DIR.test(e.name)]);
      } else if (e.isFile() && (inSaveDir || SAVE_FILE.test(e.name))) {
        found.push(p.slice(dir.length + 1));
        if (found.length >= 3) break;
      }
    }
  }
  return found;
}

const MIN_LEFTOVER = 1024 * 1024; // smaller leftovers aren't worth listing

async function sizeOf(p) {
  let st;
  try {
    st = await fsp.lstat(p);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let names;
  try {
    names = await fsp.readdir(p);
  } catch {
    return 0;
  }
  let total = 0;
  for (let i = 0; i < names.length; i += 64) {
    const sizes = await Promise.all(names.slice(i, i + 64).map((n) => sizeOf(path.join(p, n))));
    for (const s of sizes) total += s;
  }
  return total;
}

// Folders Steam keeps per game. When the game is uninstalled they often stay.
const PER_GAME = [
  { dir: 'shadercache', what: 'Shader cache' },
  { dir: path.join('workshop', 'content'), what: 'Workshop items (mods, maps)' },
  { dir: 'downloading', what: 'Unfinished download' },
  { dir: 'temp', what: 'Download leftovers' },
];
const STEAM_OWN = new Set(['steam controller configs', 'steamworks shared', 'steamvr']);

// Files left behind by Steam games that are no longer installed.
// `knownNames` maps appid -> name for games seen earlier (from a tracking snapshot).
async function steamLeftovers(knownNames = {}, root) {
  const apps = await steamApps(root);
  const installed = new Map(apps.map((a) => [a.appid, a]));
  const ownedDirs = new Set(apps.filter((a) => a.installdir).map((a) => a.installdir.toLowerCase()));
  const out = [];
  for (const lib of await steamLibraries(root)) {
    for (const { dir, what } of PER_GAME) {
      let ids = [];
      try {
        ids = (await fsp.readdir(path.join(lib, dir))).filter((n) => /^\d+$/.test(n));
      } catch {
        continue;
      }
      for (const id of ids) {
        if (installed.has(id)) continue;
        const p = path.join(lib, dir, id);
        out.push({ path: p, appid: id, game: knownNames[id] || null, what, size: await sizeOf(p) });
      }
    }
    let common = [];
    try {
      common = await fsp.readdir(path.join(lib, 'common'), { withFileTypes: true });
    } catch {
      /* none */
    }
    for (const e of common) {
      if (!e.isDirectory() || ownedDirs.has(e.name.toLowerCase()) || STEAM_OWN.has(e.name.toLowerCase())) continue;
      const p = path.join(lib, 'common', e.name);
      const saves = await findSaves(p);
      out.push({
        path: p,
        appid: null,
        game: e.name,
        what: saves.length ? 'Your saves for this game' : 'Game folder left behind (settings, logs)',
        saves,
        size: await sizeOf(p),
      });
    }
  }
  // Saves are always shown, even small ones, so you know they're there.
  return out.filter((l) => l.size >= MIN_LEFTOVER || (l.saves && l.saves.length)).sort((a, b) => b.size - a.size);
}

// Windows' own big files

async function systemFiles(drives) {
  const list = drives.flatMap((d) => ['pagefile.sys', 'hiberfil.sys', 'swapfile.sys'].map((f) => path.join(d, f)));
  const script =
    "$ErrorActionPreference='SilentlyContinue'; foreach ($p in $args) { $i = Get-Item -LiteralPath $p -Force; " +
    "if ($i) { [Console]::Out.WriteLine($p + '|' + $i.Length) } }";
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `& { ${script} }`, ...list]);
  const res = {};
  for (const line of out.split(/\r?\n/)) {
    const [p, n] = line.split('|');
    if (p && n) res[p.trim().toLowerCase()] = Number(n);
  }
  return res;
}

const SYSTEM_LABELS = {
  'pagefile.sys': {
    label: 'Windows page file',
    tip: 'Windows grows it when RAM runs short, for example while a big game runs. It shrinks again by itself, usually after a restart.',
  },
  'hiberfil.sys': {
    label: 'Windows hibernation file',
    tip: 'Used by Hibernate and Fast Startup. Its size follows your RAM, not your games.',
  },
  'swapfile.sys': { label: 'Windows app swap file', tip: 'Managed by Windows for Store apps.' },
};

// Used for files at the top of a drive.
function systemLabel(p) {
  const name = path.basename(p);
  const info = SYSTEM_LABELS[name.toLowerCase()];
  return info ? { ...info, kind: 'windows' } : { label: name, tip: '', kind: 'look' };
}

// Size maps and comparing them

function depthOf(p) {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).length - 1;
}

// Scans the drives and keeps every folder that is big enough to matter.
async function takeMap(roots, onProgress, scannerRef) {
  const folders = {};
  let files = 0;
  for (const root of roots) {
    const sc = new Scanner();
    scannerRef.current = sc;
    await sc.scan(root, (p) => onProgress({ phase: 'scan', root, files: files + p.files, bytes: p.bytes, current: p.current }),
      // The page file changes size by itself, which says nothing about a game. Always the same
      // reader, so two maps can be compared.
      { fast: false, locked: false, once: false });
    if (sc.cancelled) return null;
    files += sc.stats.files;
    for (const n of sc.nodes) {
      if (n.size < KEEP_MIN && n !== sc.root) continue;
      if (depthOf(n.path) - depthOf(root) > KEEP_DEPTH) continue;
      folders[n.path.toLowerCase()] = [n.path, n.size];
    }
  }
  scannerRef.current = null;
  return { folders, files };
}

// Picks the folders that explain the growth: the deepest folder that holds most of a
// change is listed, rather than every parent above it.
function explainGrowth(before, after, roots = []) {
  const rootKeys = new Set(roots.map((r) => r.toLowerCase()));
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const grew = [];
  for (const k of keys) {
    const b = before[k] ? before[k][1] : 0;
    const a = after[k] ? after[k][1] : 0;
    if (a - b < SHOW_MIN) continue;
    if (depthOf(k) === 0 || rootKeys.has(k)) continue; // a whole drive explains nothing
    grew.push({ key: k, path: (after[k] || before[k])[0], before: b, after: a, delta: a - b, isNew: !before[k] });
  }
  grew.sort((x, y) => depthOf(y.key) - depthOf(x.key));
  const chosen = [];
  for (const c of grew) {
    const inside = chosen.filter((x) => x.key.startsWith(c.key + '\\'));
    const covered = inside.reduce((s, x) => s + x.delta, 0);
    if (covered >= 0.6 * c.delta) continue; // its subfolders already explain it
    for (const x of inside) chosen.splice(chosen.indexOf(x), 1);
    chosen.push(c);
  }
  return chosen.sort((x, y) => y.delta - x.delta);
}

// Naming what grew

// Rules for naming what grew, most specific first. `unit` lifts a deep folder to the folder
// that belongs together (a game's whole shader cache, one download), so it can be deleted
// in one go. kind: 'clean' (safe to delete here), 'cleaner' (use the Cleaner page),
// 'game' (installed game: uninstall it in its launcher), 'bin', 'look' (yours to check), 'windows'.
const STEAM_WHAT = {
  shadercache: 'Steam shader cache',
  'workshop\\content': 'Steam Workshop items',
  downloading: 'Unfinished Steam download',
  temp: 'Steam download leftovers',
};
const RULES = [
  {
    re: /^(.*\\steamapps\\(shadercache|workshop\\content|downloading|temp)\\(\d+))(\\|$)/,
    name(m, p, ctx) {
      const id = m[3];
      const game = ctx.names[id] || `Steam game ${id}`;
      const inst = ctx.installed.get(id);
      const what = STEAM_WHAT[m[2]];
      if (inst && inst.downloading && /downloading|temp/.test(m[2])) return { label: `${what}: ${game}`, kind: 'look', tip: 'This game is still downloading. Steam needs these files.' };
      if (inst && m[2] === 'shadercache') return { label: `${what}: ${game}`, kind: 'clean', tip: `${game} is installed. The cache is rebuilt when you play, so the first minutes may stutter.` };
      if (inst) return { label: `${what}: ${game}`, kind: 'look', tip: `${game} is still installed and uses these.` };
      return { label: `${what}: ${game}`, kind: 'clean', tip: `${game} isn't installed any more, so this was left behind.` };
    },
  },
  {
    re: /^(.*\\steamapps\\common\\([^\\]+))(\\|$)/,
    name(m, p, ctx) {
      const dir = m[2];
      const app = [...ctx.installed.values()].find((a) => a.installdir && a.installdir.toLowerCase() === dir.toLowerCase());
      if (app) return { label: `Game: ${app.name}`, kind: 'game', appid: app.appid, tip: app.downloading ? 'Still downloading.' : 'Installed. Uninstall it from Steam to free this space.' };
      return { label: `Leftover game folder: ${path.basename(m[1])}`, kind: 'clean', tip: 'No installed Steam game uses this folder any more.' };
    },
  },
  { re: /^(.*\\nvidia\\(dxcache|glcache))(\\|$)/, name: () => ({ label: 'NVIDIA shader cache', kind: 'clean', tip: 'Graphics data built while games run. Rebuilt automatically; the first minutes of a game may stutter.' }) },
  { re: /^(.*\\amd\\(dxcache|dxccache|vkcache|glcache))(\\|$)/, name: () => ({ label: 'AMD shader cache', kind: 'clean', tip: 'Rebuilt automatically by games.' }) },
  { re: /^(.*\\d3dscache)(\\|$)/, name: () => ({ label: 'Windows DirectX shader cache', kind: 'clean', tip: 'Rebuilt automatically.' }) },
  { re: /^(.*\\documents\\my games\\[^\\]+)(\\|$)/, name: (m) => ({ label: `Game saves and settings: ${path.basename(m[1])}`, kind: 'look', tip: 'Saves and settings. Delete them only if you won’t play again.' }) },
  { re: /^(.*\\saved games\\[^\\]+)(\\|$)/, name: (m) => ({ label: `Game saves: ${path.basename(m[1])}`, kind: 'look', tip: 'Saves. Delete them only if you won’t play again.' }) },
  { re: /^(.*\\downloads\\[^\\]+)(\\|$)/, name: (m) => ({ label: `Download: ${path.basename(m[1])}`, kind: 'look', tip: 'Something you downloaded. Setup files and repacks also show up on the Leftovers page.' }) },
  { re: /^(.*\\downloads)$/, name: () => ({ label: 'Downloads folder', kind: 'look', tip: 'Files you downloaded.' }) },
  { re: /^([a-z]:\\\$recycle\.bin)(\\|$)/, name: () => ({ label: 'Recycle Bin', kind: 'bin', tip: 'Things you deleted still take space until the Recycle Bin is emptied.' }) },
  { re: /^(.*\\appdata\\local\\temp)(\\|$)/, name: () => ({ label: 'Temporary files', kind: 'cleaner', tip: 'Clean these on the Cleaner page; files in use are kept.' }) },
  { re: /^([a-z]:\\windows\\temp)(\\|$)/, name: () => ({ label: 'Windows temporary files', kind: 'cleaner', tip: 'Clean these on the Cleaner page (needs administrator).' }) },
  {
    re: /^(.*\\appdata\\(local|roaming)\\(google\\chrome|microsoft\\edge|bravesoftware\\brave-browser|opera software\\[^\\]+)|.*\\appdata\\roaming\\discord|.*\\steam\\htmlcache)(\\|$)/,
    unit: false,
    name: () => ({ label: 'Browser and app caches', kind: 'cleaner', tip: 'These grow while you use your PC. Clean them on the Cleaner page.' }),
  },
  { re: /^([a-z]:\\windows\\softwaredistribution)(\\|$)/, name: () => ({ label: 'Windows Update downloads', kind: 'windows', tip: 'Windows downloaded updates meanwhile. Disk Cleanup can remove old ones.' }) },
  { re: /^([a-z]:\\windows\\(winsxs|installer))(\\|$)/, name: () => ({ label: 'Windows updates', kind: 'windows', tip: 'Installed Windows updates. Disk Cleanup can remove superseded ones.' }) },
  { re: /^([a-z]:\\windows\\system32\\driverstore)(\\|$)/, name: () => ({ label: 'Device drivers', kind: 'windows', tip: 'Windows keeps older drivers here too. Disk Cleanup can remove the ones it no longer needs.' }) },
  { re: /^([a-z]:\\windows)(\\|$)/, unit: false, name: () => ({ label: 'Windows', kind: 'windows', tip: 'Changed by Windows itself.' }) },
  { re: /^([a-z]:\\program files( \(x86\))?\\(microsoft|common files|windowsapps))(\\|$)/, name: (m) => ({ label: `Shared program files: ${path.basename(m[1])}`, kind: 'windows', tip: 'Used by Windows, Edge or several apps at once. Updates change its size, so leave it alone.' }) },
  { re: /^([a-z]:\\program files( \(x86\))?\\[^\\]+)(\\|$)/, name: (m) => ({ label: `Program: ${path.basename(m[1])}`, kind: 'look', tip: 'An installed program. Remove it in Settings > Apps if you don’t need it.' }) },
  { re: /^([a-z]:\\programdata\\nvidia corporation\\nvidia app\\updateframework\\ota-artifacts)(\\|$)/, name: () => ({ label: 'NVIDIA driver downloads', kind: 'look', tip: 'Driver installers the NVIDIA app downloaded. It can keep several old ones.' }) },
  { re: /^([a-z]:\\programdata\\[^\\]+)(\\|$)/, unit: false, name: (m) => ({ label: `App data: ${path.basename(m[1])}`, kind: 'look', tip: 'Data an app keeps for everyone who uses this PC. Check what it is before deleting.' }) },
  { re: /^(.*\\appdata\\(local|roaming|locallow)\\[^\\]+)(\\|$)/, unit: false, name: (m) => ({ label: `App data: ${path.basename(m[1])}`, kind: 'look', tip: 'Data an app keeps for itself. Check what it is before deleting.' }) },
];

// Name a folder and find the folder it belongs to (`unit`).
function describe(p, ctx) {
  for (const r of RULES) {
    const m = p.match(new RegExp(r.re.source, 'i')); // original case, so names keep their capitals
    if (!m) continue;
    const info = r.name(m, p, ctx);
    const unit = r.unit === false ? p : p.slice(0, m[1].length);
    return { ...info, unit };
  }
  return { label: path.basename(p) || p, kind: 'look', tip: '', unit: p };
}

// Tracking

class GameTracker {
  constructor(storeFile, { roots, steamRootPath } = {}) {
    this.file = storeFile;
    this.rootsOverride = roots;
    this.steamRootPath = steamRootPath;
    this.scanner = { current: null };
    this.busy = false;
  }

  cancel() {
    if (this.scanner.current) this.scanner.current.cancel();
  }

  async status() {
    try {
      const s = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      return { startedAt: s.startedAt, label: s.label, free: s.free, drives: s.drives.map((d) => d.root) };
    } catch {
      return null;
    }
  }

  async names() {
    try {
      return JSON.parse(await fsp.readFile(this.file, 'utf8')).steamNames || {};
    } catch {
      return {};
    }
  }

  async stop() {
    await fsp.rm(this.file, { force: true });
  }

  async drives(listDrives) {
    if (this.rootsOverride) return this.rootsOverride.map((root) => ({ root, free: 0 }));
    return listDrives();
  }

  async start(label, listDrives, onProgress) {
    if (this.busy) return { error: 'Already scanning.' };
    this.busy = true;
    try {
      const drives = await this.drives(listDrives);
      const map = await takeMap(drives.map((d) => d.root), onProgress, this.scanner);
      if (!map) return { cancelled: true };
      const apps = await steamApps(this.steamRootPath);
      const snap = {
        version: 1,
        startedAt: Date.now(),
        label: label || '',
        drives,
        free: drives.reduce((s, d) => s + d.free, 0),
        system: this.rootsOverride ? {} : await systemFiles(drives.map((d) => d.root)),
        steamNames: Object.fromEntries(apps.map((a) => [a.appid, a.name])),
        steamInstalled: apps.map((a) => a.appid),
        folders: map.folders,
      };
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      await fsp.writeFile(this.file, JSON.stringify(snap));
      return { ok: true, status: await this.status(), files: map.files };
    } finally {
      this.busy = false;
    }
  }

  async check(listDrives, onProgress) {
    if (this.busy) return { error: 'Already scanning.' };
    let snap;
    try {
      snap = JSON.parse(await fsp.readFile(this.file, 'utf8'));
    } catch {
      return { error: 'Nothing is being tracked. Press Start tracking first.' };
    }
    this.busy = true;
    const started = Date.now();
    try {
      const drives = await this.drives(listDrives);
      const map = await takeMap(snap.drives.map((d) => d.root), onProgress, this.scanner);
      if (!map) return { cancelled: true };
      const apps = await steamApps(this.steamRootPath);
      const names = { ...snap.steamNames, ...Object.fromEntries(apps.map((a) => [a.appid, a.name])) };
      const ctx = { names, installed: new Map(apps.map((a) => [a.appid, a])) };

      const units = new Map();
      for (const c of explainGrowth(snap.folders, map.folders, snap.drives.map((d) => d.root))) {
        const info = describe(c.path, ctx);
        const key = info.unit.toLowerCase();
        const u = units.get(key);
        if (u) {
          u.delta += c.delta;
          continue;
        }
        // Use the whole unit's own numbers when the size map has them.
        const b = snap.folders[key] ? snap.folders[key][1] : null;
        const a = map.folders[key] ? map.folders[key][1] : null;
        units.set(key, { ...c, ...info, path: info.unit, ...(key !== c.key && a !== null ? { before: b || 0, after: a, isNew: b === null } : {}) });
      }
      for (const u of units.values()) if (u.after !== undefined && u.before !== undefined && u.after - u.before > u.delta) u.delta = u.after - u.before;
      const changes = [...units.values()].filter((c) => c.delta >= SHOW_MIN).sort((a, b) => b.delta - a.delta).slice(0, 60);
      for (const c of changes) {
        if (c.kind !== 'clean') continue;
        const saves = await findSaves(c.path);
        if (!saves.length) continue;
        c.kind = 'saves';
        c.saves = saves;
        c.tip = `Contains your saves (for example ${saves[0]}). Back them up before deleting this yourself.`;
      }

      // Windows' page and hibernation files aren't seen by the folder scan.
      const sysNow = this.rootsOverride ? {} : await systemFiles(snap.drives.map((d) => d.root));
      for (const [p, now] of Object.entries(sysNow)) {
        const was = snap.system[p] || 0;
        if (now - was < SHOW_MIN) continue;
        const info = SYSTEM_LABELS[path.basename(p)] || { label: path.basename(p), tip: '' };
        changes.push({ path: p, before: was, after: now, delta: now - was, isNew: !was, label: info.label, kind: 'windows', tip: info.tip });
      }
      changes.sort((a, b) => b.delta - a.delta);

      const removedGames = snap.steamInstalled.filter((id) => !ctx.installed.has(id)).map((id) => names[id] || `Steam game ${id}`);
      const addedGames = apps.filter((a) => !snap.steamInstalled.includes(a.appid)).map((a) => a.name);
      const freeNow = drives.reduce((s, d) => s + d.free, 0);
      return {
        startedAt: snap.startedAt,
        label: snap.label,
        freeBefore: snap.free,
        freeNow,
        changes,
        listed: changes.reduce((s, c) => s + c.delta, 0),
        removedGames,
        addedGames,
        elapsed: Date.now() - started,
      };
    } finally {
      this.busy = false;
    }
  }
}

async function listGames(steamRootPath) {
  const [steam, epic] = await Promise.all([steamApps(steamRootPath), epicGames()]);
  return [...steam.filter((a) => !a.tool), ...epic].sort((a, b) => b.size - a.size);
}

// The main process only deletes paths that are confirmed leftovers or caches right now.
async function isSafeToDelete(p, steamRootPath, knownNames = {}) {
  const apps = await steamApps(steamRootPath);
  const ctx = { names: knownNames, installed: new Map(apps.map((a) => [a.appid, a])) };
  const info = describe(p, ctx);
  if (info.kind !== 'clean' || info.unit.toLowerCase() !== p.toLowerCase()) return false;
  // Never delete a folder that holds saves.
  return (await findSaves(p)).length === 0;
}

module.exports = { findSaves, sizeOf, GameTracker, listGames, steamLeftovers, steamApps, explainGrowth, describe, depthOf, systemLabel, isSafeToDelete };
