// Leftover installers: repack folders, setup files, disk images, archives and
// .torrent files that stay behind after something was installed. Each find is
// checked against the list of installed programs and games.
const fsp = require('./realfs').promises;
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');
const { isCloudFolder } = require('./fsutil');

const MB = 1024 * 1024;
const FOLDER_LIMIT = 30000; // ms; a sleeping hard disk needs about 10 seconds to wake up
const ITEM_LIMIT = 120000;
const PROGRAM_LIMIT = 60000; // starting PowerShell alone can take a while on a busy PC
const MAX_STUCK = 3; // each stuck folder keeps one of Node's four file threads busy

// Folders that are never searched: Windows, installed programs and games, app data.
const SKIP_NAMES = new Set([
  '$recycle.bin', 'system volume information', '$windows.~bt', '$windows.~ws', '$sysreset', 'windows', 'windows.old',
  'program files', 'program files (x86)', 'programdata', 'appdata', 'node_modules', '.git', '.venv', 'venv',
  'steamapps', 'riot games', 'epic games', 'xboxgames', 'ea games', 'ubisoft', 'gog galaxy', 'battle.net',
  'recovery', 'perflogs', 'msocache', 'intel', 'amd', 'nvidia',
  // redistributables that ship inside games
  '_commonredist', 'commonredist', 'redist', '_redist', 'redistributables', 'directx', 'vcredist', 'prerequisites', 'prereqs',
]);

const PROJECT_MARKERS = new Set(['package.json', '.git', 'cargo.toml', 'pyproject.toml', 'go.mod', 'pom.xml', 'build.gradle', 'cmakelists.txt', 'composer.json']);

// A folder with an uninstaller in it is an installed program, not a leftover.
const UNINSTALLER = /^(unins\d{3}|uninstall|uninst|uninstaller)\.exe$/i;
const SETUP_EXE = /^(setup|install|installer|autorun|start)[\w\s.-]*\.exe$/i;
const INSTALLER_NAME = /(setup|install|installer|_x64|_x86|win64|win32|-x64|-amd64)/i;
const PACKAGE_EXT = new Set(['.msi', '.msix', '.msixbundle', '.appx', '.appxbundle']);
// Words inside a program's version info that mark it as a setup program.
const SETUP_INFO = /(setup|install|bootstrap|web ?installer|downloader)/i;
const IMAGE_EXT = new Set(['.iso', '.img', '.mdf', '.mds', '.nrg', '.cue', '.vhd']);
const ARCHIVE_EXT = new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.xz', '.bz2']);
// Data parts used by repacks: fg-01.bin, data1.bin, setup-fitgirl-02.bin, game.001, game.part1.rar
const PART = /(\.bin$|\.\d{3}$|\.part\d+\.rar$|\.r\d{2}$)/i;

// Installed programs

const INSTALLED_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$names = New-Object System.Collections.Generic.List[string]
foreach ($k in 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
               'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
               'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*') {
  foreach ($p in Get-ItemProperty $k) { if ($p.DisplayName) { $names.Add([string]$p.DisplayName) } }
}
# Steam libraries (every drive listed in libraryfolders.vdf)
$steam = (Get-ItemProperty 'HKCU:\\Software\\Valve\\Steam').SteamPath
$libs = @()
if ($steam) {
  $libs += (Join-Path $steam 'steamapps')
  $vdf = Join-Path $steam 'steamapps\\libraryfolders.vdf'
  if (Test-Path $vdf) {
    foreach ($m in [regex]::Matches((Get-Content $vdf -Raw), '"path"\\s+"([^"]+)"')) {
      $libs += (Join-Path ($m.Groups[1].Value -replace '\\\\\\\\', '\\') 'steamapps')
    }
  }
}
foreach ($l in $libs | Select-Object -Unique) {
  foreach ($d in Get-ChildItem -LiteralPath (Join-Path $l 'common') -Directory) { $names.Add($d.Name) }
}
# Epic Games
foreach ($f in Get-ChildItem 'C:\\ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests' -Filter *.item) {
  $j = Get-Content $f.FullName -Raw | ConvertFrom-Json
  if ($j.DisplayName) { $names.Add([string]$j.DisplayName) }
}
# Microsoft Store apps (WhatsApp, Spotify...). "5319275A.WhatsAppDesktop" -> "WhatsAppDesktop"
foreach ($a in Get-AppxPackage) {
  if ($a.IsFramework -or $a.SignatureKind -eq 'System') { continue }
  $names.Add(($a.Name -replace '^[^.]+\\.(?=.)', ''))
}
# Start menu shortcuts cover apps installed just for you
foreach ($dir in "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs", "$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs") {
  foreach ($l in Get-ChildItem -LiteralPath $dir -Recurse -Filter *.lnk) {
    if ($l.BaseName -notmatch 'uninstall|readme|help|website|manual|release notes|license') { $names.Add($l.BaseName) }
  }
}
ConvertTo-Json -InputObject @($names | Select-Object -Unique) -Compress
`;

function listInstalled() {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(INSTALLED_SCRIPT, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 120000, maxBuffer: 8 * MB },
      (err, stdout) => {
        try {
          resolve(JSON.parse(String(stdout).trim() || '[]'));
        } catch {
          resolve([]);
        }
      }
    );
  });
}

// Words that say nothing about *which* program a file is.
const STOP = new Set([
  'setup', 'install', 'installer', 'repack', 'fitgirl', 'dodi', 'elamigos', 'xatab', 'gog', 'codex', 'plaza', 'skidrow',
  'empress', 'tenoke', 'flt', 'razor1911', 'rune', 'cpy', 'mechanics', 'rg', 'torrent', 'crack', 'cracked', 'portable',
  'x64', 'x86', 'win64', 'win32', 'windows', 'win', 'pc', 'amd64', 'arm64', 'build', 'update', 'patch', 'hotfix',
  'edition', 'digital', 'deluxe', 'ultimate', 'complete', 'goty', 'definitive', 'remastered', 'enhanced', 'gold',
  'multi', 'multi2', 'multi5', 'multi10', 'multi12', 'rus', 'eng', 'english', 'full', 'version', 'v', 'dlc', 'dlcs',
  'incl', 'all', 'bonus', 'ost', 'the', 'of', 'and', 'a', 'an', 'for', 'to', 'en', 'us', 'web', 'online', 'offline',
  'release', 'final', 'latest', 'new', 'free', 'app', 'desktop', 'client', 'launcher', 'bit', 'msi', 'exe', 'zip',
  'rar', 'iso', 'part', 'data', 'files', 'file', 'fit', 'girl', 'repacks',
]);

// Words that are in too many file names to point at one program on their own:
// "Photos backup.zip" has nothing to do with the Windows Photos app.
const GENERIC = new Set([
  'photos', 'photo', 'pictures', 'camera', 'music', 'video', 'videos', 'movies', 'media', 'player', 'recorder', 'editor', 'viewer',
  'manager', 'studio', 'office', 'tools', 'tool', 'driver', 'drivers', 'browser', 'maps', 'mail', 'calendar', 'clock', 'notes',
  'backup', 'game', 'games', 'store', 'phone', 'people', 'paint', 'print', 'search', 'security', 'settings', 'control', 'center',
  'help', 'service', 'services', 'system', 'update', 'server', 'project', 'projects', 'documents', 'work', 'home', 'my',
]);

// Archives hold people's own files too, so only a name like this makes one an installer.
const INSTALLER_ARCHIVE = /(setup|install|repack|fitgirl|dodi|elamigos|portable|win64|win32|x64|x86)/i;

function tokens(s) {
  return s
    .replace(/\.(exe|msi|zip|rar|7z|iso|img|torrent|tar|gz|bin)$/i, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9ğüşöçıâ]+/gi, ' ')
    .split(' ')
    .filter((t) => t.length >= 2 && !STOP.has(t) && !/^v?\d[\d.]*[a-z]?$/.test(t) && !/^\d+$/.test(t))
    .filter((t) => !/^[0-9a-f]{16,}$/.test(t)); // torrent info-hashes and other ids say nothing
}

function matcher(installedNames) {
  const list = installedNames
    .map((name) => ({ name, t: tokens(name) }))
    .filter((x) => x.t.length && x.t.join('').length >= 3);
  return (itemName) => {
    const it = tokens(itemName);
    if (!it.length) return { tokens: it, match: null };
    const set = new Set(it);
    // Best: every word of the program's name is in the file name (longest name wins).
    // Fallback: the file's first two words both appear in the program's name.
    let best = null;
    let fallback = null;
    for (const x of list) {
      if (x.t.every((t) => set.has(t))) {
        if (x.t.every((t) => GENERIC.has(t)) && x.t.length !== set.size) continue;
        if (!best || x.t.length > best.t.length) best = x;
      } else if (
        (it.length >= 2 && it.slice(0, 2).every((t) => x.t.includes(t))) ||
        // One distinctive word, like ChromeSetup.exe for Google Chrome.
        (it.length === 1 && it[0].length >= 5 && !GENERIC.has(it[0]) && x.t.includes(it[0]))
      ) {
        if (!fallback || x.t.length < fallback.t.length) fallback = x;
      }
    }
    const hit = best || fallback;
    return { tokens: it, match: hit ? hit.name : null };
  };
}

// Setup file details

// Takes the paths on stdin: a long list doesn't fit on a command line.
const VERSION_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
foreach ($p in $paths) {
  $v = $null
  $v = [Diagnostics.FileVersionInfo]::GetVersionInfo($p)
  [Console]::Out.WriteLine((ConvertTo-Json @{ p = $v.ProductName; d = $v.FileDescription; c = $v.CompanyName; o = $v.OriginalFilename } -Compress))
}
`;

// One result per path, in order. Stops after `idle` ms without a new one, so the results
// can be shorter than the list when a file doesn't respond.
function readVersions(paths, { signal, onCount, idle }) {
  return new Promise((resolve) => {
    const out = [];
    const child = spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(VERSION_SCRIPT, 'utf16le').toString('base64')],
      { windowsHide: true, signal });
    let timer = setTimeout(() => child.kill(), idle);
    let rest = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      clearTimeout(timer);
      timer = setTimeout(() => child.kill(), idle);
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        try {
          out.push(JSON.parse(line.replace(/^\uFEFF/, '')));
        } catch {
          out.push({});
        }
      }
      onCount(out.length);
    });
    child.stderr.resume();
    const end = () => {
      clearTimeout(timer);
      resolve(out);
    };
    child.on('error', end);
    child.on('close', end);
    child.stdin.on('error', () => {});
    child.stdin.end(Buffer.from(JSON.stringify(paths)).toString('base64'));
  });
}

async function versionInfo(paths, { signal, onCount = () => {}, idle = PROGRAM_LIMIT } = {}) {
  const out = [];
  for (let tries = 0; tries < 4 && out.length < paths.length && !(signal && signal.aborted); tries++) {
    const before = out.length;
    out.push(...(await readVersions(paths.slice(before), { signal, idle, onCount: (n) => onCount(before + n) })));
    if (out.length < paths.length) out.push(null); // skip the file it got stuck on
  }
  return out;
}

// "Opera installer" -> "Opera", "Steam Setup" -> "Steam"
function cleanProduct(s) {
  return String(s)
    .replace(/\b(web ?installer|installer|setup|bootstrapper|install|downloader|\(x64\)|x64|x86|64-bit|32-bit)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// 'Opera GX Stable 141.0.6089.72' -> 'Opera GX Stable', 'WhatsAppDesktop' -> 'WhatsApp Desktop'
function prettyName(s) {
  if (!s) return '';
  return String(s)
    .replace(/\s*\(?v?\d+(\.\d+)+[^)]*\)?\s*$/i, '')
    .replace(/([a-z])(Desktop|Music|Player)\b/g, '$1 $2')
    .trim();
}

function titleCase(tokens) {
  return tokens.map((t) => t[0].toUpperCase() + t.slice(1)).join(' ');
}

// Scanning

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
    for (const s of sizes) total += s;
  }
  return total;
}

// The files in a .zip with their sizes, or null if it can't be read (zip64, damaged...).
async function zipEntries(file) {
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const { size } = await fh.stat();
    const tail = Buffer.alloc(Math.min(size, 65557));
    await fh.read(tail, 0, tail.length, size - tail.length);
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0) return null;
    const count = tail.readUInt16LE(end + 10);
    const dirSize = tail.readUInt32LE(end + 12);
    const dirStart = tail.readUInt32LE(end + 16);
    if (count === 0xffff || dirStart === 0xffffffff || dirSize > 64 * MB) return null;
    const dir = Buffer.alloc(dirSize);
    await fh.read(dir, 0, dirSize, dirStart);
    const out = [];
    for (let i = 0, at = 0; i < count; i++) {
      if (dir.readUInt32LE(at) !== 0x02014b50) return null;
      const nameLen = dir.readUInt16LE(at + 28);
      const name = dir.toString('utf8', at + 46, at + 46 + nameLen).replace(/\\/g, '/');
      if (!name.endsWith('/')) out.push({ name, size: dir.readUInt32LE(at + 24) });
      at += 46 + nameLen + dir.readUInt16LE(at + 30) + dir.readUInt16LE(at + 32);
    }
    return out;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close();
  }
}

// True only if every file in the zip is in the folder, with the same size.
async function zipMatchesFolder(file, dir) {
  const entries = await zipEntries(file);
  if (!entries || !entries.length) return false;
  const same = async (p, size) => {
    try {
      const st = await fsp.stat(p);
      return st.isFile() && st.size === size;
    } catch {
      return false;
    }
  };
  const unpacked = async (e) => {
    if (e.name.split('/').includes('..')) return false;
    // Some programs drop the zip's own top folder when they unpack it.
    const inner = e.name.slice(e.name.indexOf('/') + 1);
    return (await same(path.join(dir, e.name), e.size)) || same(path.join(dir, inner), e.size);
  };
  for (let i = 0; i < entries.length; i += 64) {
    if ((await Promise.all(entries.slice(i, i + 64).map(unpacked))).includes(false)) return false;
  }
  return true;
}

// An archive or disk image whose contents sit next to it in a folder of the same name.
async function extractedFolder(it) {
  const base = it.name
    .replace(/\s\(\d+ parts\)$/, '')
    .replace(/\.(zip|rar|7z|tar|gz|tgz|xz|bz2|iso|img|mdf|nrg|vhd)$/i, '')
    .replace(/\.tar$/i, '');
  const dir = path.dirname(it.path);
  for (const cand of [path.join(dir, base), path.join(dir, base.replace(/[-_. ]v?\d[\w.-]*$/, ''))]) {
    if (cand === dir) continue;
    try {
      const st = await fsp.stat(cand);
      if (st.isDirectory() && (await fsp.readdir(cand)).length) return cand;
    } catch {
      /* not there */
    }
  }
  return null;
}

// Files that are only in the cloud take no space here, and reading one downloads all of it.
// They have a size but nothing stored on the disk.
async function onlyInCloud(it) {
  try {
    const st = await fsp.lstat(it.path);
    return st.isFile() && st.size > 4096 && st.blocks === 0;
  } catch {
    return false;
  }
}

function commonRoots() {
  const home = os.homedir();
  const roots = [
    { dir: path.join(home, 'Downloads'), depth: 8 },
    { dir: path.join(home, 'Desktop'), depth: 6 },
    { dir: path.join(home, 'Documents'), depth: 5 },
    { dir: path.join(home, 'Videos'), depth: 4 },
    { dir: home, depth: 2 },
    // Windows often keeps Documents, Pictures and Desktop in OneDrive.
    ...(process.env.OneDrive ? [{ dir: process.env.OneDrive, depth: 5 }] : []),
  ];
  return roots;
}

class LeftoverFinder {
  constructor() {
    this.running = false;
    this.cancelled = false;
  }

  cancel() {
    this.cancelled = true;
    if (this.abort) this.abort.abort();
    if (this.giveUp) this.giveUp();
  }

  // Waits for `work`, but not longer than `ms` and not after Stop was pressed. Windows can
  // take forever to answer for a broken drive or a network folder that is gone.
  guard(work, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('stuck')), ms);
      this.giveUp = () => reject(new Error('stopped'));
      if (this.cancelled) this.giveUp();
      work.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  // mode: 'common' (Downloads, Desktop, Documents, Videos, drive roots) or a folder path to search fully.
  async find(mode, drives, onProgress = () => {}) {
    this.running = true;
    this.cancelled = false;
    this.abort = new AbortController();
    const stuck = [];
    const started = Date.now();
    const stats = { phase: 'installed', folders: 0, found: 0, current: '' };
    const tick = setInterval(() => onProgress({ ...stats }), 250);
    try {
      const installed = await this.guard(listInstalled(), 130000).catch(() => []);
      const match = matcher(installed);
      stats.phase = 'walk';

      const roots = mode === 'common'
        ? [...commonRoots(), ...drives.map((d) => ({ dir: d, depth: 3 }))]
        : [{ dir: mode, depth: Infinity }];

      const seen = new Set();
      const candidates = [];
      const exeCandidates = [];
      for (const root of roots) {
        const stack = [{ dir: root.dir, depth: 0 }];
        while (stack.length && !this.cancelled && stuck.length < MAX_STUCK) {
          const { dir, depth } = stack.pop();
          const key = dir.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          stats.current = dir;
          stats.folders++;
          let entries;
          try {
            entries = await this.guard(fsp.readdir(dir, { withFileTypes: true }), FOLDER_LIMIT);
          } catch (err) {
            if (err.message === 'stuck') stuck.push(dir);
            continue;
          }
          const files = entries.filter((e) => e.isFile()).map((e) => e.name);
          if (files.some((f) => UNINSTALLER.test(f))) continue; // an installed program
          // A code project: its archives and setup files are part of the work, not leftovers.
          if (entries.some((e) => PROJECT_MARKERS.has(e.name.toLowerCase()))) continue;

          // A repack or extracted installer: a setup program next to data parts.
          const setups = files.filter((f) => SETUP_EXE.test(f));
          const parts = files.filter((f) => PART.test(f));
          const isRoot = depth === 0 && mode === 'common';
          if (setups.length && parts.length >= 2 && !isRoot) {
            candidates.push({ kind: 'repack', path: dir, name: path.basename(dir), detail: `${setups[0]} with ${parts.length} data parts` });
            stats.found++;
            continue;
          }

          const multipart = new Map(); // archive base name -> parts
          for (const f of files) {
            const full = path.join(dir, f);
            const ext = path.extname(f).toLowerCase();
            const m = f.match(/^(.*?)(\.part\d+\.rar|\.\d{3}|\.r\d{2})$/i);
            if (m && !setups.length) {
              const base = m[1].replace(/\.(7z|zip|rar)$/i, '');
              if (!multipart.has(base)) multipart.set(base, []);
              multipart.get(base).push(full);
              continue;
            }
            let kind = null;
            if (ext === '.torrent') kind = 'torrent';
            else if (IMAGE_EXT.has(ext)) kind = 'image';
            else if (PACKAGE_EXT.has(ext) || (ext === '.exe' && INSTALLER_NAME.test(f))) kind = 'installer';
            else if (ext === '.exe') {
              // Any other program: its version info decides (e.g. "Opera installer").
              exeCandidates.push({ kind: 'installer', path: full, name: f, maybe: true });
              continue;
            }
            else if (ARCHIVE_EXT.has(ext)) kind = 'archive';
            if (!kind) continue;
            candidates.push({ kind, path: full, name: f });
            stats.found++;
          }
          for (const [base, list] of multipart) {
            if (list.length < 2) continue;
            candidates.push({ kind: 'archive', path: list[0], parts: list, name: `${base} (${list.length} parts)` });
            stats.found++;
          }

          if (depth + 1 <= root.depth) {
            for (const e of entries) {
              if (e.isSymbolicLink() ? !(await this.guard(isCloudFolder(path.join(dir, e.name)), FOLDER_LIMIT).catch(() => false)) : !e.isDirectory()) continue;
              if (SKIP_NAMES.has(e.name.toLowerCase())) continue;
              stack.push({ dir: path.join(dir, e.name), depth: depth + 1 });
            }
          }
        }
      }

      // Read the product name built into each program, and keep the ones that are setup programs.
      stats.phase = 'programs';
      const here = async (list) => {
        const out = [];
        for (let i = 0; i < list.length && !this.cancelled; i += 64) {
          const part = list.slice(i, i + 64);
          const cloud = await this.guard(Promise.all(part.map(onlyInCloud)), FOLDER_LIMIT).catch(() => part.map(() => true));
          out.push(...part.filter((_, n) => !cloud[n]));
        }
        return out;
      };
      const items = await here(candidates);
      const exes = [...items.filter((it) => it.kind === 'installer'), ...(await here(exeCandidates))];
      stats.done = 0;
      stats.total = exes.length;
      const info = await versionInfo(exes.map((it) => it.path), { signal: this.abort.signal, onCount: (n) => { stats.done = n; } });
      const unchecked = this.cancelled ? 0 : exes.filter((_, i) => !info[i]).length;
      exes.forEach((it, i) => {
        const v = info[i] || {};
        it.product = cleanProduct(v.p || v.d || '');
        it.company = v.c || null;
        // Windows' own programs (msiexec and the like) are not downloads.
        if (it.maybe && /microsoft/i.test(v.c || '') && (/operating system/i.test(v.p || '') || /^msiexec/i.test(v.o || ''))) return;
        if (it.maybe) {
          const text = [v.p, v.d, v.o].filter(Boolean).join(' ');
          if (SETUP_INFO.test(text)) {
            delete it.maybe;
            items.push(it);
            stats.found++;
          }
        }
      });

      // Sizes, dates and the installed check.
      stats.phase = 'measure';
      const check = async (it) => {
        stats.current = it.path;
        const paths = it.parts || [it.path];
        it.size = 0;
        it.mtime = 0;
        for (const p of paths) {
          it.size += await sizeOf(p);
          try {
            it.mtime = Math.max(it.mtime, (await fsp.stat(p)).mtimeMs);
          } catch {
            /* gone */
          }
        }
        let m = match(it.kind === 'repack' ? it.name : it.name.replace(/\s\(\d+ parts\)$/, ''));
        if (!m.match && it.product) {
          const byProduct = match(it.product);
          if (byProduct.match || byProduct.tokens.length) m = byProduct.match ? byProduct : { tokens: m.tokens.length ? m.tokens : byProduct.tokens, match: null };
        }
        it.app = prettyName(m.match || it.product || titleCase(m.tokens)) || null;
        const extractedTo = it.kind === 'archive' || it.kind === 'image' ? await extractedFolder(it) : null;
        const container = it.kind === 'archive' || it.kind === 'image';
        if (m.match && (!container || INSTALLER_ARCHIVE.test(it.name))) {
          it.status = 'installed';
          it.installedAs = m.match;
        } else if (extractedTo && /\.zip$/i.test(it.path) && (await zipMatchesFolder(it.path, extractedTo))) {
          it.status = 'extracted';
          it.extractedTo = extractedTo;
        } else if (container && (extractedTo || m.match)) {
          it.status = 'unknown'; // a hint, not enough to call it safe
          if (extractedTo) it.maybeExtractedTo = extractedTo;
          else it.maybeFor = m.match;
        } else if (!m.tokens.length || it.kind === 'archive' || it.kind === 'image') {
          it.status = 'unknown';
        } else {
          it.status = 'not-installed';
        }
      };
      const checked = [];
      for (const it of items) {
        if (this.cancelled) break;
        try {
          await this.guard(check(it), ITEM_LIMIT);
          checked.push(it);
        } catch (err) {
          if (err.message === 'stuck') stuck.push(it.path);
        }
      }

      // Setup files are listed at any size; everything else from 1 MB.
      const kept = checked.filter((it) => it.kind === 'torrent' || it.kind === 'installer' || it.size >= MB);
      kept.sort((a, b) => b.size - a.size);
      return {
        cancelled: this.cancelled,
        elapsed: Date.now() - started,
        folders: stats.folders,
        installedCount: installed.length,
        items: kept,
        stuck,
        unchecked,
      };
    } finally {
      clearInterval(tick);
      this.running = false;
    }
  }
}

module.exports = { LeftoverFinder, tokens, matcher, listInstalled, zipMatchesFolder, versionInfo };
