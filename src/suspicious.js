// A second, separate check next to Defender: things that malware often does, but harmless
// programs sometimes do too. It only points them out; it never calls them a virus.
const fs = require('./realfs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { isCloudFolder, onlineOnly } = require('./fsutil');
const { listStartup, exeFromCommand } = require('./memory');
const { psJson } = require('./security');

const RUNS = 'exe|scr|com|pif|bat|cmd|vbs|vbe|jse|wsf|hta|msi';
// "photo.jpg.exe", also with spaces pushed in to hide the real ending.
const DISGUISED = new RegExp(`\\.(pdf|docx?|xlsx?|pptx?|txt|rtf|jpe?g|png|gif|bmp|webp|mp3|mp4|avi|mkv|mov|wav|zip|rar|7z)\\s*\\.(${RUNS})$`, 'i');
const PADDED = new RegExp(`\\s{6,}\\.?(${RUNS})$`, 'i');
const REVERSED = /[\u202A-\u202E\u2066-\u2069]/; // characters that reverse how a name is shown
const ODD_TYPES = /\.(scr|pif|vbs|vbe|jse|wsf|hta)$/i;
const SYSTEM_EXE = /^(svchost|lsass|csrss|winlogon|services|smss|wininit|explorer|taskhostw|spoolsv|dwm|conhost|rundll32|runtimebroker|sihost|ctfmon|lsm)\.exe$/i;
const SKIP_DIR = /^(node_modules|\.git|\.venv|venv|site-packages|\$recycle\.bin|system volume information)$/i;
const MAX_ENTRIES = 80000;

const windir = (process.env.SystemRoot || 'C:\\Windows').toLowerCase() + '\\';
const inWindows = (p) => p.toLowerCase().startsWith(windir);
const under = (p, dir) => Boolean(dir) && p.toLowerCase().startsWith(dir.toLowerCase().replace(/\\+$/, '') + '\\');

// What a file name alone gives away. `top` = directly in Downloads or Desktop.
function checkName(name, top) {
  if (REVERSED.test(name)) return { level: 'high', why: 'Its name contains hidden characters that make the ending look different from what it is.' };
  if (DISGUISED.test(name)) {
    const m = name.match(DISGUISED);
    return { level: 'high', why: `It looks like a .${m[1].toLowerCase()} file, but it is really a program (.${m[2].toLowerCase()}).` };
  }
  if (PADDED.test(name)) return { level: 'high', why: 'Its name has many spaces before the ending, which hides that it is a program.' };
  if (top && ODD_TYPES.test(name)) return { level: 'check', why: `Opening a ${path.extname(name).toLowerCase()} file runs code. This type is rarely needed as a download.` };
  return null;
}

// What a command that starts by itself gives away.
function checkCommand(cmd) {
  const c = String(cmd || '');
  if (/(powershell|pwsh)(\.exe)?["']?\s.*(-e(nc|ncodedcommand)?\s+[a-z0-9+/=]{24,}|frombase64string|downloadstring|downloadfile|invoke-webrequest|\biwr\b|\biex\b)/i.test(c)) {
    return { level: 'high', why: 'It starts PowerShell with hidden or downloaded instructions.' };
  }
  if (/mshta(\.exe)?["']?\s+.*(https?:|javascript:|vbscript:)/i.test(c)) return { level: 'high', why: 'It runs a script straight from the internet or from the command itself.' };
  if (/(wscript|cscript)(\.exe)?["']?\s/i.test(c) && /\\(appdata|temp|downloads|public)\\/i.test(c)) return { level: 'check', why: 'It runs a script from a folder programs don’t normally start from.' };
  if (/(regsvr32|rundll32)(\.exe)?["']?\s/i.test(c) && /(https?:|\\temp\\|\\downloads\\|\\public\\)/i.test(c)) return { level: 'high', why: 'It uses a Windows tool to load code from an unusual place.' };
  return null;
}

const AUTORUN_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$tasks = @(Get-ScheduledTask | Where-Object { $_.TaskPath -notlike '\\Microsoft\\*' -and $_.State -ne 'Disabled' } | ForEach-Object {
  $t = $_
  foreach ($a in $t.Actions) { if ($a.Execute) { [pscustomobject]@{ name = $t.TaskName; exe = [string]$a.Execute; args = [string]$a.Arguments } } }
})
$procs = @(Get-Process | Where-Object { $_.Path } | Sort-Object Path -Unique | ForEach-Object { [pscustomobject]@{ name = $_.ProcessName; path = $_.Path } })
ConvertTo-Json -Compress -Depth 4 -InputObject ([pscustomobject]@{ tasks = $tasks; procs = $procs })
`;

// Expands %VARS%, follows shortcuts, and reads each file's digital signature.
const SIGN_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$list = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$sh = New-Object -ComObject WScript.Shell
$out = foreach ($p in $list) {
  $real = [Environment]::ExpandEnvironmentVariables($p).Trim('"')
  if ($real -like '*.lnk') { $t = $sh.CreateShortcut($real).TargetPath; if ($t) { $real = $t } }
  $ok = [IO.File]::Exists($real)
  $st = ''; $by = ''
  if ($ok) { $g = Get-AuthenticodeSignature -LiteralPath $real; $st = [string]$g.Status; $by = [string]$g.SignerCertificate.Subject }
  [pscustomobject]@{ asked = $p; path = $real; exists = $ok; status = $st; signer = $by }
}
ConvertTo-Json -Compress -InputObject @($out)
`;

async function signatures(paths) {
  const list = [...new Set(paths)];
  if (!list.length) return new Map();
  const r = await psJson(SIGN_SCRIPT, list, 180000);
  return r ? new Map(r.map((x) => [x.asked, x])) : null;
}

class SuspicionFinder {
  constructor() {
    this.cancelled = false;
    this.running = false;
  }

  cancel() {
    this.cancelled = true;
  }

  // roots: [{ dir, depth, kind }]; kind 'user' = Downloads/Desktop, 'base' = AppData-style roots.
  async walk(roots, onProgress) {
    const hits = [];
    const exes = [];
    let files = 0;
    let last = 0;
    const seen = new Set();
    for (const root of roots) {
      const queue = [[root.dir, 0]];
      let entriesSeen = 0;
      while (queue.length && !this.cancelled && entriesSeen < MAX_ENTRIES) {
        const [dir, depth] = queue.shift();
        if (seen.has(dir.toLowerCase())) continue;
        seen.add(dir.toLowerCase());
        let entries;
        try {
          entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of entries) {
          entriesSeen++;
          const p = path.join(dir, e.name);
          if (e.isDirectory() || (e.isSymbolicLink() && (await isCloudFolder(p)))) {
            if (depth < root.depth && !SKIP_DIR.test(e.name)) queue.push([p, depth + 1]);
            continue;
          }
          if (!e.isFile() && !e.isSymbolicLink()) continue; // online-only files look like links
          files++;
          const top = depth === 0 && root.kind === 'user';
          const bad = checkName(e.name, top);
          if (bad) hits.push({ path: p, name: e.name, from: 'file', ...bad });
          else if (SYSTEM_EXE.test(e.name) && !inWindows(p)) exes.push({ path: p, name: e.name, rule: 'system' });
          else if (depth === 0 && root.kind === 'base' && /\.(exe|scr|com)$/i.test(e.name)) exes.push({ path: p, name: e.name, rule: 'loose' });
        }
        if (Date.now() - last > 150) {
          last = Date.now();
          onProgress({ files, current: dir });
        }
      }
    }
    return { hits, exes, files };
  }

  defaultRoots(dirs) {
    const home = os.homedir();
    return [
      { dir: dirs.downloads, depth: 6, kind: 'user' },
      { dir: dirs.desktop, depth: 6, kind: 'user' },
      { dir: dirs.documents, depth: 4, kind: 'docs' },
      { dir: process.env.APPDATA, depth: 2, kind: 'base' },
      { dir: process.env.LOCALAPPDATA, depth: 2, kind: 'base' },
      { dir: os.tmpdir(), depth: 2, kind: 'temp' },
      { dir: process.env.PUBLIC, depth: 3, kind: 'base' },
      { dir: process.env.ProgramData, depth: 1, kind: 'base' },
      { dir: home, depth: 0, kind: 'base' },
    ].filter((r) => r.dir && fs.existsSync(r.dir));
  }

  // `only` limits the check to given folders (used by tests): no startup apps or processes.
  async find({ dirs = {}, only, own = [] } = {}, onProgress = () => {}) {
    if (this.running) return { error: 'This check is already running.' };
    this.running = true;
    this.cancelled = false;
    const started = Date.now();
    try {
      const notes = [];
      const { hits, exes, files } = await this.walk(only || this.defaultRoots(dirs), onProgress);
      if (this.cancelled) return { cancelled: true };

      const autos = []; // things that start by themselves
      let procs = [];
      if (!only) {
        onProgress({ phase: 'startup' });
        const [st, auto] = await Promise.all([listStartup(), psJson(AUTORUN_SCRIPT)]);
        if (st.error) notes.push('startup apps');
        for (const it of st.items || []) if (it.enabled && it.target) autos.push({ name: it.name, cmd: it.command, exe: it.target, from: 'startup' });
        if (!auto) notes.push('scheduled tasks and running programs');
        else {
          for (const t of [].concat(auto.tasks || [])) autos.push({ name: t.name, cmd: `${t.exe} ${t.args}`, exe: exeFromCommand(t.exe) || t.exe, from: 'task' });
          procs = [].concat(auto.procs || []);
        }
      }
      if (this.cancelled) return { cancelled: true };

      const ownSet = new Set(own.filter(Boolean).map((p) => p.toLowerCase()));
      const temp = [os.tmpdir(), dirs.downloads];
      const oddProcs = procs.filter((p) => !ownSet.has(p.path.toLowerCase()) && !inWindows(p.path) &&
        (SYSTEM_EXE.test(path.basename(p.path)) || temp.some((d) => under(p.path, d))));

      onProgress({ phase: 'signatures' });
      const wanted = [...exes.map((x) => x.path), ...autos.map((x) => x.exe).filter((x) => /[\\/]/.test(x)), ...oddProcs.map((x) => x.path)];
      // Reading the signature of an online-only OneDrive file would download it.
      const absolute = wanted.filter((p) => /^[a-z]:\\/i.test(p));
      const flags = await onlineOnly(absolute);
      const online = new Set(absolute.filter((p, i) => flags[i]));
      const sigs = await signatures(wanted.filter((p) => !online.has(p)));
      if (!sigs) notes.push('digital signatures');
      if (this.cancelled) return { cancelled: true };
      const sig = (p) => (sigs && sigs.get(p)) || null;
      const byMicrosoft = (g) => g && g.status === 'Valid' && /O=Microsoft (Corporation|Windows)/i.test(g.signer);
      const add = (o) => hits.push(o);

      for (const x of exes) {
        const g = sig(x.path);
        if (!g) continue;
        if (x.rule === 'system' && !byMicrosoft(g)) add({ path: x.path, name: x.name, from: 'file', level: 'high', why: 'It uses the name of a Windows system file, but it isn’t in the Windows folder and Microsoft didn’t sign it.' });
        if (x.rule === 'loose' && g.status !== 'Valid') add({ path: x.path, name: x.name, from: 'file', level: 'check', why: 'An unsigned program sitting loose in a folder where programs don’t normally go.' });
      }
      for (const a of autos) {
        const g = sig(a.exe);
        const p = (g && g.path) || a.exe;
        const where = a.from === 'task' ? 'a scheduled task starts it' : 'it starts with Windows';
        const cmd = checkCommand(a.cmd);
        if (cmd) add({ path: p, name: a.name, from: a.from, ...cmd, command: a.cmd });
        if (!g || !g.exists || ownSet.has(p.toLowerCase())) continue;
        if (SYSTEM_EXE.test(path.basename(p)) && !inWindows(p) && !byMicrosoft(g)) add({ path: p, name: a.name, from: a.from, level: 'high', why: `It uses the name of a Windows system file but isn’t one, and ${where}.` });
        else if (g.status === 'HashMismatch') add({ path: p, name: a.name, from: a.from, level: 'high', why: `The program was changed after its maker signed it, and ${where}.` });
        else if (/\.(exe|scr|com)$/i.test(p) && !inWindows(p) && g.status === 'NotSigned') add({ path: p, name: a.name, from: a.from, level: 'check', why: `It has no digital signature, and ${where}. Many small or free programs are unsigned too.` });
      }
      for (const x of oddProcs) {
        const g = sig(x.path);
        if (!g) continue;
        if (SYSTEM_EXE.test(path.basename(x.path)) && !byMicrosoft(g)) add({ path: x.path, name: path.basename(x.path), from: 'running', level: 'high', why: 'It is running now under the name of a Windows system file, but it isn’t one.' });
        else if (g.status !== 'Valid') add({ path: x.path, name: path.basename(x.path), from: 'running', level: 'check', why: 'An unsigned program that is running now from Downloads or the temp folder.' });
      }

      // One row per file, with every reason.
      const rows = new Map();
      for (const h of hits) {
        const k = h.path.toLowerCase();
        const r = rows.get(k);
        if (!r) rows.set(k, { ...h, why: [h.why] });
        else {
          if (!r.why.includes(h.why)) r.why.push(h.why);
          if (h.level === 'high') r.level = 'high';
          if (r.from === 'file') r.from = h.from;
        }
      }
      const items = [...rows.values()].sort((a, b) => (a.level === b.level ? a.name.localeCompare(b.name) : a.level === 'high' ? -1 : 1));
      return { items, files, autostarts: autos.length, notes, elapsed: Date.now() - started };
    } finally {
      this.running = false;
    }
  }
}

module.exports = { SuspicionFinder, checkName, checkCommand };
