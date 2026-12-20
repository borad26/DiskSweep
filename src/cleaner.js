// Known caches that are safe to empty. Each item only deletes the *contents*
// of its folders, never the folder itself, and only paths listed here.
const fs = require('./realfs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const L = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const R = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const W = process.env.WINDIR || 'C:\\Windows';
const PD = process.env.PROGRAMDATA || 'C:\\ProgramData';

// Cache folders inside Chromium-style "User Data" dirs (Chrome, Edge, Brave, Opera).
function chromiumCaches(userData) {
  const out = [];
  let profiles = [];
  try {
    profiles = fs
      .readdirSync(userData, { withFileTypes: true })
      .filter((d) => d.isDirectory() && (d.name === 'Default' || /^Profile \d+$/.test(d.name)))
      .map((d) => path.join(userData, d.name));
  } catch {
    return out;
  }
  for (const base of [userData, ...profiles]) {
    for (const sub of ['Cache', 'Code Cache', 'GPUCache']) out.push(path.join(base, sub));
  }
  return out;
}

// Folders of a Microsoft Store app, e.g. Packages\SpotifyAB.SpotifyMusic_zpdnekdrzrea0
function storeApp(prefix, ...sub) {
  try {
    return fs
      .readdirSync(path.join(L, 'Packages'))
      .filter((n) => n.toLowerCase().startsWith(prefix.toLowerCase() + '_'))
      .map((n) => path.join(L, 'Packages', n, ...sub));
  } catch {
    return [];
  }
}

// Subfolders whose names match, e.g. Epic's webcache_4430.
function matching(dir, re) {
  try {
    return fs.readdirSync(dir).filter((n) => re.test(n)).map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

// Programs whose cache can't be cleaned while they run.
const PROCESSES = {
  Chrome: ['chrome.exe'],
  Edge: ['msedge.exe'],
  Opera: ['opera.exe', 'opera_gx.exe'],
  Brave: ['brave.exe'],
  Discord: ['discord.exe'],
  Spotify: ['spotify.exe'],
  Steam: ['steam.exe', 'steamwebhelper.exe'],
  'Epic Games Launcher': ['epicgameslauncher.exe', 'epicwebhelper.exe'],
  'VS Code': ['code.exe'],
};

async function runningApps() {
  const r = await run('tasklist', ['/fo', 'csv', '/nh']);
  const names = new Set([...r.stdout.matchAll(/^"([^"]+)"/gm)].map((m) => m[1].toLowerCase()));
  return new Set(Object.keys(PROCESSES).filter((app) => PROCESSES[app].some((p) => names.has(p))));
}

// Windows' own folders can only be read and cleaned by an administrator.
let adminCache = null;
async function isAdmin() {
  if (adminCache === null) {
    const r = await run('net', ['session']);
    adminCache = r.ok;
  }
  return adminCache;
}

const ITEMS = [
  {
    id: 'dxcache', group: 'Graphics', name: 'NVIDIA DirectX shader cache', checked: true,
    paths: () => [path.join(L, 'NVIDIA', 'DXCache')],
    note: 'Games rebuild it on the next launch, so the first few minutes may stutter.',
  },
  {
    id: 'glcache', group: 'Graphics', name: 'NVIDIA OpenGL / Vulkan shader cache', checked: true,
    paths: () => [path.join(L, 'NVIDIA', 'GLCache')],
    note: 'Games rebuild this on their own.',
  },
  {
    id: 'amdcache', group: 'Graphics', name: 'AMD shader cache', checked: true,
    paths: () => ['DxCache', 'DxcCache', 'VkCache', 'GLCache'].map((s) => path.join(L, 'AMD', s)),
    note: 'Games rebuild this on their own.',
  },
  {
    id: 'd3dscache', group: 'Graphics', name: 'Windows DirectX shader cache', checked: true,
    paths: () => [path.join(L, 'D3DSCache')],
    note: 'Windows rebuilds this on its own.',
  },
  {
    id: 'temp', group: 'System', name: 'Your temporary files', checked: true, olderThanHours: 24,
    paths: () => [os.tmpdir()],
    note: 'Newer files are left alone in case a program is still using them.',
  },
  {
    id: 'wintemp', group: 'System', name: 'Windows temporary files', checked: false, olderThanHours: 24, admin: true,
    paths: () => [path.join(W, 'Temp')],
    note: 'The same, but for Windows itself.',
  },
  {
    id: 'crash', group: 'System', name: 'Crash dumps', checked: true,
    paths: () => [path.join(L, 'CrashDumps')],
    note: 'Memory dumps left by crashed programs.',
  },
  {
    id: 'wer', group: 'System', name: 'Windows error reports', checked: true,
    paths: () => [
      path.join(L, 'Microsoft', 'Windows', 'WER', 'ReportArchive'),
      path.join(L, 'Microsoft', 'Windows', 'WER', 'ReportQueue'),
    ],
    note: 'Problem reports that were already sent or queued.',
  },
  {
    id: 'syswer', group: 'System', name: 'Windows error reports (all users)', checked: false, admin: true,
    paths: () => [
      path.join(PD, 'Microsoft', 'Windows', 'WER', 'ReportArchive'),
      path.join(PD, 'Microsoft', 'Windows', 'WER', 'ReportQueue'),
    ],
    note: 'Reports made by Windows itself and by programs running as other users.',
  },
  {
    id: 'thumbs', group: 'System', name: 'Thumbnail cache', checked: false, match: /^thumbcache_.*\.db$/i,
    paths: () => [path.join(L, 'Microsoft', 'Windows', 'Explorer')],
    note: 'Picture and video previews in File Explorer. Rebuilt as you browse folders; files Explorer is using are skipped.',
  },
  {
    id: 'wu', group: 'System', name: 'Windows Update downloads', checked: false, admin: true,
    paths: () => [path.join(W, 'SoftwareDistribution', 'Download')],
    note: 'Updates that are already installed.',
  },
  {
    id: 'squirrel', group: 'Apps', name: 'App updater leftovers (SquirrelTemp)', checked: true,
    paths: () => [path.join(L, 'SquirrelTemp')],
    note: 'Left behind by Discord, Teams and other apps after they update.',
  },
  {
    id: 'npm', group: 'Developer', name: 'npm cache', checked: true,
    paths: () => [path.join(L, 'npm-cache')],
    note: 'Packages are downloaded again on the next npm install. Projects are not affected.',
  },
  {
    id: 'pip', group: 'Developer', name: 'pip cache', checked: true,
    paths: () => [path.join(L, 'pip', 'cache')],
    note: 'Packages are downloaded again on the next pip install. Projects are not affected.',
  },
  {
    id: 'yarn', group: 'Developer', name: 'Yarn cache', checked: true,
    paths: () => [path.join(L, 'Yarn', 'Cache')],
    note: 'Packages are downloaded again when needed.',
  },
  {
    id: 'pnpm', group: 'Developer', name: 'pnpm store', checked: false,
    paths: () => [path.join(L, 'pnpm', 'store')],
    note: 'Projects installed with pnpm link here; run pnpm install again afterwards.',
  },
  {
    id: 'chrome', group: 'Browsers', name: 'Chrome cache', checked: false, closeFirst: 'Chrome',
    paths: () => chromiumCaches(path.join(L, 'Google', 'Chrome', 'User Data')),
    note: 'Only cached web files. Logins, history and bookmarks are kept.',
  },
  {
    id: 'edge', group: 'Browsers', name: 'Edge cache', checked: false, closeFirst: 'Edge',
    paths: () => chromiumCaches(path.join(L, 'Microsoft', 'Edge', 'User Data')),
    note: 'Only cached web files. Logins, history and bookmarks are kept.',
  },
  {
    id: 'opera', group: 'Browsers', name: 'Opera cache', checked: false, closeFirst: 'Opera',
    paths: () => [
      ...chromiumCaches(path.join(L, 'Opera Software', 'Opera Stable')),
      ...chromiumCaches(path.join(L, 'Opera Software', 'Opera GX Stable')),
    ],
    note: 'Only cached web files. Logins, history and bookmarks are kept.',
  },
  {
    id: 'brave', group: 'Browsers', name: 'Brave cache', checked: false, closeFirst: 'Brave',
    paths: () => chromiumCaches(path.join(L, 'BraveSoftware', 'Brave-Browser', 'User Data')),
    note: 'Only cached web files. Logins, history and bookmarks are kept.',
  },
  {
    id: 'discord', group: 'Apps', name: 'Discord cache', checked: false, closeFirst: 'Discord',
    paths: () => ['Cache', 'Code Cache', 'GPUCache'].map((s) => path.join(R, 'discord', s)),
    note: 'Cached images and media. Your account and messages are kept.',
  },
  {
    id: 'spotify', group: 'Apps', name: 'Spotify cache', checked: false, closeFirst: 'Spotify',
    paths: () => [path.join(L, 'Spotify', 'Data'), ...storeApp('SpotifyAB.SpotifyMusic', 'LocalCache', 'Spotify', 'Data')],
    note: 'Streamed songs are cached here. Downloaded playlists may need to download again.',
  },
  {
    id: 'steam', group: 'Games', name: 'Steam web cache', checked: false, closeFirst: 'Steam',
    paths: () => [path.join(L, 'Steam', 'htmlcache')],
    note: 'Store and community pages Steam has cached. Your games and logins are kept.',
  },
  {
    id: 'epic', group: 'Games', name: 'Epic Games Launcher web cache', checked: false, closeFirst: 'Epic Games Launcher',
    paths: () => matching(path.join(L, 'EpicGamesLauncher', 'Saved'), /^webcache/i),
    note: 'Store pages the launcher has cached. Your games and logins are kept.',
  },
  {
    id: 'vscode', group: 'Developer', name: 'VS Code cache', checked: false, closeFirst: 'VS Code',
    paths: () => ['Cache', 'CachedData', 'Code Cache', 'GPUCache'].map((s) => path.join(R, 'Code', s)),
    note: 'Rebuilt when VS Code starts. Settings, extensions and projects are kept.',
  },
];

async function sizeOf(p) {
  let st;
  try {
    st = await fsp.lstat(p);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let entries;
  try {
    entries = await fsp.readdir(p, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (let i = 0; i < entries.length; i += 64) {
    const sizes = await Promise.all(entries.slice(i, i + 64).map((e) => sizeOf(path.join(p, e.name))));
    total += sizes.reduce((a, b) => a + b, 0);
  }
  return total;
}

// The entries an item would delete: the top-level contents of each of its folders.
async function targets(item) {
  const cutoff = item.olderThanHours ? Date.now() - item.olderThanHours * 3600e3 : null;
  const out = [];
  for (const dir of item.paths()) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (item.match && !item.match.test(e.name)) continue;
      const full = path.join(dir, e.name);
      // A folder's own date doesn't change when files inside it do, so a program can
      // use a folder for days while it looks old. Look at the newest thing inside.
      if (cutoff && (await newestChange(full, cutoff)) > cutoff) continue;
      out.push(full);
    }
  }
  return out;
}

// The most recent change to p or anything inside it. Stops early once it passes `stopAt`.
async function newestChange(p, stopAt) {
  let newest = 0;
  const stack = [p];
  let seen = 0;
  while (stack.length) {
    const cur = stack.pop();
    let st;
    try {
      st = await fsp.lstat(cur);
    } catch {
      continue;
    }
    newest = Math.max(newest, st.mtimeMs, st.birthtimeMs || 0);
    if (newest > stopAt) return newest;
    if (st.isDirectory() && !st.isSymbolicLink()) {
      let names = [];
      try {
        names = await fsp.readdir(cur);
      } catch {
        return Infinity; // can't look inside: treat as in use and keep it
      }
      for (const n of names) stack.push(path.join(cur, n));
    }
    if (++seen > 20000) return Infinity; // huge folder: keep it rather than guess
  }
  return newest;
}

async function measure(item) {
  const list = await targets(item);
  let size = 0;
  for (const t of list) size += await sizeOf(t);
  const existing = item.paths().filter((p) => fs.existsSync(p));
  return { id: item.id, size, entries: list.length, found: existing.length > 0, paths: existing };
}

// Items grouped by their group, in the order each group first appears.
function describe() {
  const order = [...new Set(ITEMS.map((i) => i.group))];
  return ITEMS.map(({ paths, match, ...rest }) => rest).sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
}

async function analyze(ids) {
  const list = ids ? ITEMS.filter((i) => ids.includes(i.id)) : ITEMS;
  const [admin, running] = await Promise.all([isAdmin(), runningApps()]);
  return Promise.all(
    list.map(async (item) => {
      const blockedAdmin = item.admin && !admin;
      const r = blockedAdmin
        ? { id: item.id, size: 0, entries: 0, found: item.paths().some((p) => fs.existsSync(p)), paths: [] }
        : await measure(item);
      r.needsAdmin = blockedAdmin;
      r.running = item.closeFirst && running.has(item.closeFirst) ? item.closeFirst : null;
      return r;
    })
  );
}

async function clean(ids, onItem) {
  const results = [];
  const [admin, running] = await Promise.all([isAdmin(), runningApps()]);
  for (const item of ITEMS.filter((i) => ids.includes(i.id))) {
    const skip = item.admin && !admin
      ? 'needs administrator'
      : item.closeFirst && running.has(item.closeFirst)
        ? `${item.closeFirst} is open`
        : null;
    if (skip) {
      const r = { id: item.id, name: item.name, freed: 0, left: 0, failed: 0, skipped: skip };
      results.push(r);
      onItem && onItem(r);
      continue;
    }
    const before = await measure(item);
    let failed = 0;
    for (const t of await targets(item)) {
      try {
        await fsp.rm(t, { recursive: true, force: true });
      } catch {
        failed++;
      }
    }
    const after = await measure(item);
    const r = { id: item.id, name: item.name, freed: Math.max(0, before.size - after.size), left: after.size, failed };
    results.push(r);
    onItem && onItem(r);
  }
  return results;
}

// Recycle Bin

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 120000 }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') })
    );
  });
}

let cachedSid = null;
async function userSid() {
  if (cachedSid) return cachedSid;
  // By full path: Git and other Unix tools put their own whoami on the PATH.
  const r = await run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  const m = r.stdout.match(/"(S-1-[\d-]+)"/);
  cachedSid = m ? m[1] : null;
  return cachedSid;
}

async function recycleBinSize(drives) {
  const sid = await userSid();
  if (!sid) return { size: 0, known: false };
  let size = 0;
  for (const d of drives) size += await sizeOf(path.join(d, '$Recycle.Bin', sid));
  return { size, known: true };
}

async function emptyRecycleBin() {
  return run('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    'Clear-RecycleBin -Force -ErrorAction SilentlyContinue',
  ]);
}

module.exports = { describe, analyze, clean, recycleBinSize, emptyRecycleBin, isAdmin, newestChange };
