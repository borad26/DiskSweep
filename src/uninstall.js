// Uninstall: lists installed programs, starts a program's own uninstaller, and then finds
// the folders it left behind. Folders are matched by the program's registered location or by
// its exact name. Nothing is offered while the program is still installed, when another
// program uses the folder, or when it holds files that look like saves.
const fs = require('./realfs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const games = require('./games');
const { psJson } = require('./security');

const MIN_SHOWN = 64 * 1024;

const LIST_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$sub = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
$roots = @(
  @{ hive = 'HKLM'; path = "HKLM:\\$sub"; reg = "HKLM\\$sub" },
  @{ hive = 'HKLM32'; path = 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'; reg = 'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall' },
  @{ hive = 'HKCU'; path = "HKCU:\\$sub"; reg = "HKCU\\$sub" }
)
$out = foreach ($r in $roots) {
  foreach ($k in Get-ChildItem -LiteralPath $r.path) {
    $n = [string]$k.GetValue('DisplayName'); $u = [string]$k.GetValue('UninstallString')
    if (-not $n -or -not $u -or $k.GetValue('SystemComponent') -eq 1 -or $k.GetValue('ParentKeyName')) { continue }
    [pscustomobject]@{
      id = $r.hive + '|' + $k.PSChildName; regKey = $r.reg + '\\' + $k.PSChildName
      name = $n; publisher = [string]$k.GetValue('Publisher'); version = [string]$k.GetValue('DisplayVersion')
      location = [string]$k.GetValue('InstallLocation'); command = $u; icon = [string]$k.GetValue('DisplayIcon')
      sizeKB = [double]$k.GetValue('EstimatedSize')
    }
  }
}
ConvertTo-Json -Compress -InputObject @($out)
`;

const LAUNCH_SCRIPT = `
$ErrorActionPreference = 'Stop'
$j = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
try {
  $p = @{ FilePath = $j.file; WorkingDirectory = $j.cwd }
  if ($j.args) { $p.ArgumentList = $j.args }
  Start-Process @p
  '{"ok":true}'
} catch { ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ ok = $false; error = $_.Exception.Message }) }
`;

// Names

const norm = (s) => String(s || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// "Opera GX Stable 142.0.6098.36" -> "Opera GX Stable"; "WinRAR 7.20 (64 bit)" -> "WinRAR"
function cleanName(name) {
  return String(name)
    .replace(/\((user|x64|x86|64[ -]?bit|32[ -]?bit)\)/gi, ' ')
    .replace(/\s+-\s+[a-z]{2}-[a-z]{2}$/i, '')
    .replace(/\s+(version\s+)?v?\d+(\.\d+)+[\w.-]*/gi, ' ')
    .replace(/[\s-]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Folder and file names that say nothing about which program they belong to.
const GENERIC = new Set(('app apps application applications bin client common current data default game games install installer ' +
  'launcher live main program programs resources setup stable system uninst uninstall uninstaller unins000 update updater user users ' +
  'win64 win32 x64 x86 windows microsoft google icon helper service services tools temp cache logs config documents desktop downloads ' +
  'packages steam steamapps plugins drivers driver media player music video videos photos pictures backup backups shared').split(' '));

function publisherNames(pub) {
  const full = String(pub || '').replace(/[,.]?\s*\b(inc|llc|ltd|gmbh|corp|corporation|co|ab|s\.?r\.?l|e\.?u|limited|foundation|software|games|studios?|entertainment|interactive)\b\.?/gi, ' ').trim();
  const legal = String(pub || '').replace(/[,.]?\s*\b(inc|llc|ltd|gmbh|corp|corporation|co|ab|limited)\b\.?/gi, ' ');
  return new Set([norm(pub), norm(legal), norm(full), norm(String(pub || '').split(/[\s,]+/)[0])].filter((x) => x.length >= 2));
}

const SYSTEM_PART = /redistributable|\bruntime\b|frameview|physx|driver|sürücü|compatibility fix|gameinput|xna framework|xbox service|epic online services|directx|\.net\b|windows sdk/i;

function cleanPath(p) {
  let s = String(p || '').trim().replace(/^"+|"+$/g, '').replace(/\//g, '\\').replace(/(.)\\{2,}/g, '$1\\');
  s = s.replace(/%([^%]+)%/g, (m, v) => process.env[v] || m);
  return /^[a-z]:\\/i.test(s) ? s.replace(/\\+$/, '') : '';
}

// Splits `"C:\x y\un.exe" /a b` and also the unquoted `C:\x y\un.exe /a b`.
function splitCommand(cmd, exists = fs.existsSync) {
  const s = String(cmd || '').trim();
  const q = s.match(/^"([^"]+)"\s*(.*)$/s);
  let file;
  let args;
  if (q) [, file, args] = q;
  else {
    const ends = [...s.matchAll(/\.exe(?=\s|$)/gi)].map((m) => m.index + 4);
    const end = ends.find((e) => exists(s.slice(0, e))) || ends[0];
    if (!end) return null;
    file = s.slice(0, end);
    args = s.slice(end).trim();
  }
  // Windows Installer registers "/I" (change); "/X" goes straight to uninstalling.
  if (/(^|\\)msiexec(\.exe)?$/i.test(file)) args = args.replace(/^\/I\s*(?=\{)/i, '/X');
  return { file, args: args.trim() };
}

const iconFile = (icon) => cleanPath(String(icon || '').replace(/,\s*-?\d+\s*$/, ''));
const isInside = (p, dir) => p.toLowerCase().startsWith(`${dir.toLowerCase()}\\`);
const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();

// The places programs keep their files

function defaultPlaces(documents) {
  const e = process.env;
  const home = os.homedir();
  const local = e.LOCALAPPDATA;
  const docs = documents || path.join(home, 'Documents');
  return [
    { dir: e.ProgramFiles, kind: 'program' },
    { dir: e['ProgramFiles(x86)'], kind: 'program' },
    { dir: local && path.join(local, 'Programs'), kind: 'program' },
    { dir: local, kind: 'data' },
    { dir: local && path.join(path.dirname(local), 'LocalLow'), kind: 'data' },
    { dir: e.APPDATA, kind: 'data' },
    { dir: e.ProgramData, kind: 'data' },
    { dir: path.join(docs, 'My Games'), kind: 'personal' },
    { dir: docs, kind: 'personal' },
    { dir: path.join(home, 'Saved Games'), kind: 'personal' },
  ].filter((p) => p.dir);
}

async function realFolder(p) {
  try {
    return (await fsp.lstat(p)).isDirectory(); // false for links and junctions
  } catch {
    return false;
  }
}

async function subfolders(dir) {
  try {
    return (await fsp.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

// Uninstaller

class Uninstaller {
  // Tests pass their own `readRegistry`, `places`, `launch` and `steamRoot`.
  constructor({ storeFile, places, documents, readRegistry, steamRoot, listGames, openUrl, own = [] }) {
    this.storeFile = storeFile;
    this.places = places || defaultPlaces(documents);
    this.readRegistry = readRegistry || (() => psJson(LIST_SCRIPT, undefined, 60000));
    this.steamRoot = steamRoot;
    this.listGames = listGames || (() => games.listGames(steamRoot));
    this.openUrl = openUrl || (() => {});
    this.own = own.filter(Boolean);
    this.programs = [];
    this.result = null;
  }

  // Program list

  async readPrograms() {
    const raw = await this.readRegistry();
    if (!raw) return null;
    const launcher = await this.listGames().catch(() => []);
    const steam = new Map(launcher.filter((g) => g.launcher === 'Steam').map((g) => [String(g.appid), g]));
    const out = [];
    for (const r of [].concat(raw)) {
      if (/^disksweep\b/i.test(r.name)) continue; // it can't uninstall itself while running
      const appid = (r.command.match(/steam:\/\/uninstall\/(\d+)/i) || [])[1] || null;
      const game = appid && steam.get(appid);
      if (appid) steam.delete(appid);
      const icon = iconFile(r.icon);
      const cmd = splitCommand(r.command);
      const name = r.name.trim();
      const p = {
        id: r.id,
        regKey: r.regKey,
        name,
        publisher: r.publisher || '',
        version: r.version || '',
        source: appid ? 'Steam' : 'Windows',
        appid,
        command: r.command,
        icon: /\.(exe|ico)$/i.test(icon) ? icon : '',
        dir: (game && game.path) || cleanPath(r.location),
        size: (game && game.size) || (r.sizeKB > 0 ? r.sizeKB * 1024 : null),
        system: SYSTEM_PART.test(name),
      };
      // Many programs don't register their folder. Use the uninstaller's own folder, but only
      // when its name is the program's name.
      if (!p.dir && !appid && cmd) {
        for (const f of [cleanPath(cmd.file), icon].filter(Boolean)) {
          const d = path.dirname(f);
          if (norm(path.basename(d)) === norm(cleanName(name)) && norm(cleanName(name)).length >= 4) p.dir = d;
        }
      }
      p.files = [cmd && cleanPath(cmd.file), icon].filter(Boolean);
      p.names = this.namesOf(p, ...p.files);
      out.push(p);
    }
    for (const g of [...steam.values(), ...launcher.filter((x) => x.launcher === 'Epic')]) {
      const p = {
        id: `${g.launcher}|${g.appid}`, regKey: null, name: g.name, publisher: '', version: '', source: g.launcher,
        appid: String(g.appid), command: '', icon: '', dir: cleanPath(g.path), size: g.size || null, system: false,
      };
      p.names = this.namesOf(p);
      out.push(p);
    }
    return out;
  }

  namesOf(p, ...files) {
    const names = new Set([norm(cleanName(p.name)), norm(p.name)]);
    // "Epic Games" is the maker's folder, not the launcher's name.
    if (p.dir && !this.isMakerFolder(p.dir, p)) names.add(norm(path.basename(p.dir)));
    // An exe inside the program's own folder, like Code.exe for Visual Studio Code.
    for (const f of files) {
      if (f && p.dir && /\.exe$/i.test(f) && isInside(cleanPath(f), p.dir)) names.add(norm(path.basename(f, path.extname(f))));
    }
    return [...names].filter((n) => n.length >= 3 && !GENERIC.has(n) && !/^unins\d*$/.test(n));
  }

  isMakerFolder(dir, p) {
    const n = norm(path.basename(dir));
    return publisherNames(p.publisher).has(n) && n !== norm(cleanName(p.name));
  }

  async list() {
    const programs = await this.readPrograms();
    if (!programs) return { error: 'Windows did not return the list of installed programs.' };
    this.programs = programs;
    const removed = await this.updateInventory(programs);
    return { programs: programs.map(({ command, regKey, names, files, ...p }) => p), removed: removed.map((r) => ({ id: r.id, name: r.name, source: r.source, gone: r.gone })) };
  }

  async sizeOf(id) {
    const p = this.programs.find((x) => x.id === id);
    if (!p || !p.dir || !(await this.allowed(p.dir, p, this.others(p)))) return null;
    return games.sizeOf(p.dir);
  }

  // Remembering programs, so ones removed outside DiskSweep can be checked too

  async readStore() {
    try {
      const s = JSON.parse(await fsp.readFile(this.storeFile, 'utf8'));
      return { programs: s.programs || [], removed: s.removed || [] };
    } catch {
      return { programs: [], removed: [] };
    }
  }

  async writeStore(s) {
    await fsp.mkdir(path.dirname(this.storeFile), { recursive: true });
    await fsp.writeFile(this.storeFile, JSON.stringify(s));
  }

  // Updates often register a program again under another key, so compare names and folders too.
  stillThere(p, programs) {
    const n = norm(cleanName(p.name));
    return programs.some((q) => q.id === p.id || norm(cleanName(q.name)) === n || (p.dir && q.dir && samePath(p.dir, q.dir)));
  }

  async updateInventory(programs) {
    const s = await this.readStore();
    const known = new Set(s.removed.map((r) => r.id));
    for (const p of s.programs) {
      if (p.system || known.has(p.id) || this.stillThere(p, programs)) continue;
      s.removed.unshift({ ...p, gone: Date.now() });
    }
    s.removed = s.removed.filter((r) => !this.stillThere(r, programs)).slice(0, 20);
    s.programs = programs;
    await this.writeStore(s);
    return s.removed;
  }

  async dismiss(id) {
    const s = await this.readStore();
    s.removed = s.removed.filter((r) => r.id !== id);
    await this.writeStore(s);
  }

  // Uninstalling

  find(id) {
    return this.programs.find((p) => p.id === id) || null;
  }

  async start(id) {
    const p = this.find(id);
    if (!p) return { error: 'That program is no longer in the list. Press Refresh.' };
    if (p.source === 'Steam') {
      await this.openUrl(`steam://uninstall/${p.appid}`);
      return { ok: true, via: 'Steam' };
    }
    if (p.source === 'Epic') {
      await this.openUrl('com.epicgames.launcher://apps');
      return { ok: true, via: 'Epic' };
    }
    const cmd = splitCommand(p.command);
    if (!cmd) return { error: 'This program registered no usable uninstaller. Try Windows Settings > Apps.' };
    if (/^[a-z]:\\/i.test(cmd.file) && !fs.existsSync(cmd.file)) return { error: 'Its uninstaller file is missing, so the program was probably already deleted by hand. Windows Settings > Apps can clear the entry.' };
    const r = await psJson(LAUNCH_SCRIPT, { file: cmd.file, args: cmd.args, cwd: os.tmpdir() }, 180000);
    if (!r) return { error: 'The uninstaller could not be started.' };
    return r.ok ? { ok: true, via: 'own' } : { error: `The uninstaller didn’t start: ${r.error}` };
  }

  // A quick look at one program, used while its uninstaller is open.
  async isInstalled(p) {
    if (p.source !== 'Windows') return (await this.listGames()).some((g) => g.launcher === p.source && String(g.appid) === p.appid);
    if (!p.regKey) return (await this.readPrograms() || [p]).some((q) => q.id === p.id);
    return new Promise((resolve) => {
      execFile('reg', ['query', p.regKey, '/v', 'UninstallString', '/reg:64'], { windowsHide: true, timeout: 10000 },
        (err) => resolve(!err || err.code !== 1)); // 1 = the key is gone; anything else: assume installed
    });
  }

  async state(id) {
    const p = this.find(id);
    return p ? { installed: await this.isInstalled(p) } : { installed: false };
  }

  // Guards

  others(p) {
    const n = norm(cleanName(p.name));
    return this.programs.filter((q) => q.id !== p.id && norm(cleanName(q.name)) !== n);
  }

  // Folders that are never one program's own.
  sharedRoots() {
    const e = process.env;
    const home = os.homedir();
    const list = [home, path.join(home, 'Desktop'), path.join(home, 'Downloads'), path.join(home, 'Documents'), e.PUBLIC, e.OneDrive,
      e.ProgramFiles && path.join(e.ProgramFiles, 'Common Files'), e['ProgramFiles(x86)'] && path.join(e['ProgramFiles(x86)'], 'Common Files'),
      e.LOCALAPPDATA && path.join(e.LOCALAPPDATA, 'Temp'), e.LOCALAPPDATA && path.join(e.LOCALAPPDATA, 'Packages'),
      ...this.places.map((x) => x.dir)];
    return list.filter(Boolean).map((x) => x.replace(/\\+$/, ''));
  }

  async allowed(dir, p, others) {
    if (!/^[a-z]:\\[^\\]/i.test(dir)) return false;
    const win = (process.env.SystemRoot || 'C:\\Windows');
    if (samePath(dir, win) || isInside(dir, win)) return false;
    if (/\\steamapps(\\common)?$/i.test(dir)) return false;
    for (const r of this.sharedRoots()) if (samePath(dir, r) || isInside(r, dir)) return false;
    for (const o of this.own) if (samePath(dir, o) || isInside(o, dir) || isInside(dir, o)) return false;
    if (this.isMakerFolder(dir, p)) return false;
    for (const q of others) {
      if ((q.files || []).some((f) => isInside(f, dir) && fs.existsSync(f))) return false;
      if (!q.dir || !(samePath(q.dir, dir) || isInside(q.dir, dir))) continue;
      if (fs.existsSync(q.dir)) return false; // another program or game lives in it
    }
    // A launcher's folder can hold games it no longer lists.
    if (/\\steam$/i.test(dir) && fs.existsSync(path.join(dir, 'steamapps', 'common'))) return false;
    return realFolder(dir);
  }

  // Finding what's left

  async candidates(p, others) {
    const found = new Map();
    const add = (dir, kind) => {
      const k = dir.toLowerCase();
      if (!found.has(k)) found.set(k, { path: dir, kind });
    };
    if (p.dir) {
      const usual = this.places.some((x) => x.kind !== 'personal' && isInside(p.dir, x.dir)) || /\\steamapps\\common\\[^\\]+$/i.test(p.dir);
      add(p.dir, usual ? 'program' : 'elsewhere');
    }
    const names = new Set(p.names);
    const pubs = publisherNames(p.publisher);
    const samePublisher = others.some((q) => [...publisherNames(q.publisher)].some((x) => pubs.has(x)));
    const otherNames = new Set(others.flatMap((q) => q.names || []));
    for (const place of this.places) {
      for (const sub of await subfolders(place.dir)) {
        const n = norm(sub);
        const full = path.join(place.dir, sub);
        if (names.has(n) && !otherNames.has(n)) {
          // "Discord" by Discord Inc. is fine; a maker's folder shared by several programs isn't.
          if (!(pubs.has(n) && samePublisher)) add(full, place.kind);
        }
        if (pubs.has(n)) {
          for (const child of await subfolders(full)) {
            const c = norm(child);
            if (names.has(c) && !otherNames.has(c)) add(path.join(full, child), place.kind);
          }
        }
      }
    }
    return [...found.values()];
  }

  async leftoversOf(p) {
    const others = this.others(p);
    const out = [];
    const all = await this.candidates(p, others);
    if (p.source === 'Steam' && p.appid) {
      for (const l of await games.steamLeftovers({ [p.appid]: p.name }, this.steamRoot)) {
        if (l.appid === p.appid) all.push({ path: l.path, kind: 'steam', what: l.what });
      }
    }
    for (const c of all) {
      if (all.some((x) => x !== c && isInside(c.path, x.path))) continue; // listed with its parent
      if (!(await this.allowed(c.path, p, others))) continue;
      const size = await games.sizeOf(c.path);
      const saves = await games.findSaves(c.path);
      if (size < MIN_SHOWN && !saves.length) continue;
      out.push({ ...c, size, saves, protected: saves.length > 0, suggested: !saves.length && (c.kind === 'program' || c.kind === 'steam') });
    }
    return out.sort((a, b) => b.size - a.size);
  }

  // Works for a program just uninstalled here, or one from the "removed" list.
  async check(id) {
    const removed = (await this.readStore()).removed.find((r) => r.id === id);
    const p = this.find(id) || removed;
    if (!p) return { error: 'DiskSweep has no record of that program.' };
    const now = await this.readPrograms();
    if (!now) return { error: 'Windows did not return the list of installed programs, so nothing was checked.' };
    if (this.stillThere(p, now)) return { installed: true, name: p.name };
    this.programs = [...now, ...this.programs.filter((q) => q.id === p.id)]; // keep it findable
    const items = await this.leftoversOf(p);
    this.result = { program: p, items };
    await this.updateInventory(now);
    return { id, name: p.name, items };
  }

  // Runs again right before deleting, on the paths the last check offered.
  async verify(id, paths) {
    if (!this.result || this.result.program.id !== id) return [];
    const p = this.result.program;
    const now = await this.readPrograms();
    if (!now || this.stillThere(p, now)) return [];
    this.programs = [...now, p];
    const want = new Set(paths.map((x) => String(x).toLowerCase()));
    const ok = [];
    for (const it of this.result.items) {
      if (!want.has(it.path.toLowerCase()) || it.protected) continue;
      if (!(await this.allowed(it.path, p, this.others(p)))) continue;
      if ((await games.findSaves(it.path)).length) continue;
      ok.push(it);
    }
    return ok;
  }
}

module.exports = { Uninstaller, cleanName, splitCommand, cleanPath, norm, SYSTEM_PART };
