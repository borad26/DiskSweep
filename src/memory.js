// Memory data: a long-running PowerShell monitor for RAM and per-process usage,
// plus startup-app listing and toggling (the same switches Task Manager uses).
const { spawn, execFile } = require('child_process');
const os = require('os');

const WINDIR = (process.env.WINDIR || 'C:\\Windows').toLowerCase();
const SECURITY_ICON = `${process.env.WINDIR || 'C:\\Windows'}\\System32\\SecurityHealthSystray.exe`;

// Windows hides where its own processes live, so give them readable names here.
// `icon` points at a file whose icon fits; the rest get a Windows tile.
const SYSTEM_NAMES = {
  'memory compression': { name: 'Memory Compression', note: 'Windows compresses RAM here to fit more in' },
  system: { name: 'System', note: 'Windows kernel and drivers' },
  registry: { name: 'Registry', note: 'Windows settings database' },
  'secure system': { name: 'Secure System', note: 'Windows security isolation' },
  idle: { name: 'System Idle Process' },
  svchost: { name: 'Service Host', note: 'Runs Windows services' },
  dwm: { name: 'Desktop Window Manager', note: 'Draws everything on your screen' },
  csrss: { name: 'Client Server Runtime', note: 'Core Windows process' },
  lsass: { name: 'Local Security Authority', note: 'Handles sign-in and security' },
  lsaiso: { name: 'Credential Guard' },
  services: { name: 'Services and Controller' },
  wininit: { name: 'Windows Start-Up Application' },
  winlogon: { name: 'Windows Logon' },
  smss: { name: 'Windows Session Manager' },
  fontdrvhost: { name: 'Font Driver Host' },
  audiodg: { name: 'Windows Audio' },
  spoolsv: { name: 'Print Spooler' },
  searchindexer: { name: 'Windows Search Indexer' },
  sihost: { name: 'Shell Infrastructure Host' },
  ctfmon: { name: 'CTF Loader', note: 'Keyboard and input languages' },
  taskhostw: { name: 'Host Process for Windows Tasks' },
  runtimebroker: { name: 'Runtime Broker' },
  wmiprvse: { name: 'WMI Provider Host' },
  conhost: { name: 'Console Window Host' },
  wudfhost: { name: 'Driver Framework Host' },
  dashost: { name: 'Device Association Framework' },
  msmpeng: { name: 'Microsoft Defender Antivirus', note: 'Protects your PC', icon: SECURITY_ICON },
  nissrv: { name: 'Defender Network Inspection', icon: SECURITY_ICON },
  mpdefendercoreservice: { name: 'Defender Core Service', icon: SECURITY_ICON },
  securityhealthservice: { name: 'Windows Security Service', icon: SECURITY_ICON },
  smartscreen: { name: 'Windows SmartScreen', icon: SECURITY_ICON },
};

function encode(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function runPs(script, timeout = 60000) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encode(script)],
      { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') })
    );
  });
}

// Live monitor

const MONITOR_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$names = @{}
while ($true) {
  $m = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
  $ws = @{}
  foreach ($p in Get-CimInstance Win32_PerfFormattedData_PerfProc_Process) {
    if ($p.IDProcess -gt 0) { $ws[[int]$p.IDProcess] = [int64]$p.WorkingSetPrivate }
  }
  $procs = foreach ($p in Get-Process) {
    $path = $p.Path
    if ($path -and -not $names.ContainsKey($path)) {
      $d = $p.Description; if (-not $d) { $d = $p.Product }
      $names[$path] = @($d, $p.Company)
    }
    $info = if ($path) { $names[$path] } else { @($null, $null) }
    $w = $ws[[int]$p.Id]; if ($w -eq $null) { $w = [int64]$p.WorkingSet64 }
    [pscustomobject]@{ i = $p.Id; n = $p.ProcessName; p = $path; d = $info[0]; c = $info[1]; w = $w; s = $p.SessionId }
  }
  $out = [pscustomobject]@{
    mem = [pscustomobject]@{
      available = [int64]$m.AvailableBytes
      free = [int64]$m.FreeAndZeroPageListBytes
      modified = [int64]$m.ModifiedPageListBytes
      standby = [int64]$m.StandbyCacheCoreBytes + [int64]$m.StandbyCacheNormalPriorityBytes + [int64]$m.StandbyCacheReserveBytes
      committed = [int64]$m.CommittedBytes
      commitLimit = [int64]$m.CommitLimit
      pagedPool = [int64]$m.PoolPagedBytes
      nonPagedPool = [int64]$m.PoolNonpagedBytes
    }
    procs = @($procs)
  }
  [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
  Start-Sleep -Seconds 2
}
`;

class MemoryMonitor {
  constructor() {
    this.child = null;
    this.buffer = '';
    this.latest = null;
    this.listeners = new Set();
    this.protectedPids = () => new Set();
  }

  start() {
    if (this.child) return;
    this.child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encode(MONITOR_SCRIPT)],
      { windowsHide: true }
    );
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let nl;
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line.startsWith('{')) this.handle(line);
      }
    });
    this.child.on('exit', () => {
      this.child = null;
    });
  }

  stop() {
    if (this.child) this.child.kill();
    this.child = null;
    this.buffer = '';
  }

  handle(line) {
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    this.latest = this.shape(raw);
    for (const fn of this.listeners) fn(this.latest);
  }

  // Turn raw readings into the numbers the page shows, with processes grouped by app.
  shape(raw) {
    const total = os.totalmem();
    const m = raw.mem;
    const inUse = Math.max(0, total - m.free - m.standby - m.modified);
    const mine = this.protectedPids();
    const groups = new Map();
    for (const p of raw.procs || []) {
      const key = p.p ? p.p.toLowerCase() : `~${p.n.toLowerCase()}`;
      let g = groups.get(key);
      if (!g) {
        const sys = SYSTEM_NAMES[p.n.toLowerCase()];
        const inWindows = p.p && p.p.toLowerCase().startsWith(WINDIR + '\\');
        g = {
          key,
          name: sys ? sys.name : p.d || p.n,
          exe: p.n,
          path: p.p || null,
          company: sys ? sys.note || 'Part of Windows' : p.c || null,
          system: Boolean(sys) || Boolean(inWindows),
          iconPath: sys ? sys.icon || null : p.p || null,
          bytes: 0,
          pids: [],
          protected: false,
          reason: null,
        };
        groups.set(key, g);
      }
      g.bytes += p.w || 0;
      g.pids.push(p.i);
      if (mine.has(p.i)) {
        g.protected = true;
        g.reason = 'This is DiskSweep itself.';
      }
    }
    for (const g of groups.values()) {
      if (g.protected) continue;
      if (!g.path || g.pids.some((pid) => pid <= 4)) {
        g.protected = true;
        g.reason = 'Windows system process, or one that belongs to another user.';
      } else if (g.path.toLowerCase().startsWith(WINDIR + '\\')) {
        g.protected = true;
        g.reason = 'Part of Windows. Ending it can make Windows unstable.';
      }
    }
    const programs = [...groups.values()].filter((g) => g.bytes > 0).sort((a, b) => b.bytes - a.bytes);
    return {
      at: Date.now(),
      total,
      inUse,
      available: m.available,
      free: m.free,
      standby: m.standby,
      modified: m.modified,
      committed: m.committed,
      commitLimit: m.commitLimit,
      pools: m.pagedPool + m.nonPagedPool,
      programs,
    };
  }
}

function quickStats() {
  const total = os.totalmem();
  return { at: Date.now(), total, available: os.freemem() };
}

function endTask(pids) {
  let ended = 0;
  const failed = [];
  for (const pid of pids) {
    try {
      process.kill(pid);
      ended++;
    } catch (err) {
      if (err.code !== 'ESRCH') failed.push(pid);
    }
  }
  return { ended, failed };
}

// Startup apps

const STARTUP_LIST = `
$ErrorActionPreference = 'SilentlyContinue'
function Get-Approved($key, $name) {
  $v = (Get-ItemProperty -LiteralPath $key -Name $name).$name
  if ($v -is [byte[]] -and $v.Length -gt 0) { return (($v[0] -band 1) -eq 0) }
  return $true
}
$approved = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved'
$sources = @(
  @{ key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'; ap = "HKCU:\\$approved\\Run"; scope = 'user' },
  @{ key = 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'; ap = "HKLM:\\$approved\\Run"; scope = 'machine' },
  @{ key = 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run'; ap = "HKLM:\\$approved\\Run32"; scope = 'machine' }
)
$items = @()
foreach ($s in $sources) {
  $props = Get-ItemProperty -LiteralPath $s.key
  if (-not $props) { continue }
  foreach ($prop in $props.PSObject.Properties) {
    if ($prop.Name -like 'PS*') { continue }
    $items += [pscustomobject]@{ name = $prop.Name; command = [string]$prop.Value; kind = 'registry'; scope = $s.scope
      approvedKey = $s.ap; enabled = (Get-Approved $s.ap $prop.Name) }
  }
}
$folders = @(
  @{ dir = [Environment]::GetFolderPath('Startup'); ap = "HKCU:\\$approved\\StartupFolder"; scope = 'user' },
  @{ dir = [Environment]::GetFolderPath('CommonStartup'); ap = "HKLM:\\$approved\\StartupFolder"; scope = 'machine' }
)
foreach ($f in $folders) {
  foreach ($file in Get-ChildItem -LiteralPath $f.dir -File) {
    if ($file.Name -eq 'desktop.ini') { continue }
    $items += [pscustomobject]@{ name = $file.BaseName; valueName = $file.Name; command = $file.FullName; kind = 'folder'
      scope = $f.scope; approvedKey = $f.ap; enabled = (Get-Approved $f.ap $file.Name) }
  }
}
ConvertTo-Json -InputObject @($items) -Compress -Depth 3
`;

// Pull the program path out of a command line such as "C:\\x\\app.exe" --minimized.
function exeFromCommand(cmd) {
  if (!cmd) return null;
  const s = cmd.trim();
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1);
    return end > 1 ? s.slice(1, end) : null;
  }
  const m = s.match(/^(.+?\.(exe|bat|cmd|lnk))(\s|$)/i);
  return m ? m[1] : s.split(' ')[0];
}

async function listStartup() {
  const r = await runPs(STARTUP_LIST);
  if (!r.ok) return { error: r.stderr || 'Could not read startup apps.' };
  let items = [];
  try {
    items = JSON.parse(r.stdout.trim() || '[]');
  } catch {
    return { error: 'Could not read startup apps.' };
  }
  return {
    items: items.map((it) => ({
      ...it,
      valueName: it.valueName || it.name,
      target: exeFromCommand(it.command),
      id: `${it.approvedKey}|${it.valueName || it.name}`,
    })),
  };
}

// Same format Task Manager writes: first byte 2 = enabled, 3 = disabled (+ time it was disabled).
async function setStartup(item, enabled) {
  const ps = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const script = `
$ErrorActionPreference = 'Stop'
try {
  $key = ${ps(item.approvedKey)}
  if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
  if (${enabled ? '$true' : '$false'}) {
    $bytes = [byte[]](2,0,0,0,0,0,0,0,0,0,0,0)
  } else {
    $bytes = [byte[]](@(3,0,0,0) + [BitConverter]::GetBytes([DateTime]::Now.ToFileTime()))
  }
  New-ItemProperty -LiteralPath $key -Name ${ps(item.valueName)} -PropertyType Binary -Value $bytes -Force | Out-Null
  'OK'
} catch { 'ERR ' + $_.Exception.Message }
`;
  const r = await runPs(script);
  const out = r.stdout.trim();
  if (out === 'OK') return { ok: true };
  const msg = out.replace(/^ERR\s*/, '') || r.stderr;
  const denied = /access|denied|unauthori/i.test(msg);
  return {
    error: denied && item.scope === 'machine'
      ? 'This entry is set for all users, so changing it needs DiskSweep to run as administrator.'
      : msg || 'Could not change this startup entry.',
  };
}

module.exports = { MemoryMonitor, quickStats, endTask, listStartup, setStartup, exeFromCommand };
