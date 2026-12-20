// Security: runs Microsoft Defender's own scanner and reads its status and history.
// Nothing here changes Defender's settings, adds exclusions or allows a threat.
const fs = require('./realfs');
const fsp = fs.promises;
const path = require('path');
const { spawn, execFile } = require('child_process');

const DEFENDER_DIR = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Windows Defender');

// `input` reaches the script as base64 JSON on stdin, so no path is ever put in a command line.
function runPs(script, input, timeout = 60000) {
  return new Promise((resolve) => {
    const child = execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(`$ProgressPreference = 'SilentlyContinue'\n[Console]::OutputEncoding = [Text.Encoding]::UTF8\n${script}`, 'utf16le').toString('base64')],
      { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : String(stdout).trim()));
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? '' : Buffer.from(JSON.stringify(input), 'utf8').toString('base64'));
  });
}

async function psJson(script, input, timeout) {
  const out = await runPs(script, input, timeout);
  if (out === null) return null;
  try {
    return JSON.parse(out.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

// Status and history

const STATUS_SCRIPT = `
$ErrorActionPreference = 'Stop'
function Ms($d) { if ($d) { [long](($d.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds) } else { 0 } }
$s = Get-MpComputerStatus
$others = @()
try { $others = @(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct | ForEach-Object { $_.displayName }) } catch {}
$historyOk = $true
$names = @{}
$found = @()
try {
  foreach ($t in @(Get-MpThreat)) { if ($t) { $names[[string]$t.ThreatID] = $t } }
  $found = @(Get-MpThreatDetection | Where-Object { $_ } | ForEach-Object {
    $t = $names[[string]$_.ThreatID]
    [pscustomobject]@{
      id = [string]$_.DetectionID; threat = [string]$t.ThreatName; severity = [int]$t.SeverityID
      time = (Ms $_.InitialDetectionTime); changed = (Ms $_.LastThreatStatusChangeTime)
      status = [int]$_.ThreatStatusID; resources = @($_.Resources | ForEach-Object { [string]$_ })
    }
  })
} catch { $historyOk = $false }
ConvertTo-Json -Compress -Depth 5 -InputObject ([pscustomobject]@{
  mode = [string]$s.AMRunningMode; enabled = [bool]$s.AntivirusEnabled; realtime = [bool]$s.RealTimeProtectionEnabled
  defsUpdated = (Ms $s.AntivirusSignatureLastUpdated); defsVersion = [string]$s.AntivirusSignatureVersion
  lastQuick = (Ms $s.QuickScanEndTime); lastFull = (Ms $s.FullScanEndTime)
  products = $others; historyOk = $historyOk; detections = $found
})
`;

// "file:_C:\\x.exe", "containerfile:_C:\\x.zip", "webfile:_C:\\x.exe|https://…|pid:…"
function resourcePath(res) {
  const m = String(res).match(/^(?:file|containerfile|webfile):_?([a-z]:\\[^|]+)/i);
  return m ? m[1].replace(/->.*$/, '') : null;
}

async function presence(p) {
  try {
    await fsp.lstat(p);
    return 'there';
  } catch (err) {
    return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 'gone' : 'unknown';
  }
}

const HANDLED = { 2: 'cleaned', 3: 'quarantined', 4: 'removed', 6: 'blocked' };

async function describeDetection(d) {
  const files = [...new Set((d.resources || []).map(resourcePath).filter(Boolean))];
  const where = await Promise.all(files.map(presence));
  const present = files.filter((f, i) => where[i] === 'there');
  let state;
  if (d.status === 5) state = 'allowed';
  else if (present.length) state = 'present';
  else if (HANDLED[d.status]) state = HANDLED[d.status];
  else if (files.length && where.every((w) => w === 'gone')) state = 'gone';
  else state = 'unknown';
  return { ...d, name: d.threat || 'Unknown threat', ...explainThreat(d.threat), files, present, state };
}

// Plain words for the family part of a Defender name such as "Trojan:Win32/Wacatac".
const FAMILIES = [
  [/^(ransom)/i, 'Ransomware', 'Locks your files and asks for money.'],
  [/^(pws|passwordstealer|trojanspy|spyware)/i, 'Password stealer', 'Tries to steal passwords and accounts.'],
  [/^(backdoor|rat)/i, 'Remote access', 'Lets someone else control this PC.'],
  [/^(trojandownloader|trojandropper|downloader)/i, 'Downloader', 'Brings other malware onto the PC.'],
  [/^(trojan|behavior|exploit)/i, 'Trojan', 'Harmful code hidden in something that looks normal.'],
  [/^(virus|worm)/i, 'Virus', 'Spreads by copying itself into other files or PCs.'],
  [/^(hacktool)/i, 'Hack tool', 'Common in cracks and key generators. Some only bypass licences, others hide real malware, and a scan can’t tell you which.'],
  [/^(adware|browsermodifier)/i, 'Adware', 'Shows ads or changes your browser.'],
  [/^(pua|puabundler|puadlmanager|softwarebundler)/i, 'Unwanted app', 'Not a virus. Usually a setup file that also offers to install other software.'],
];
function explainThreat(name) {
  const family = String(name || '').split(':')[0];
  for (const [re, kind, tip] of FAMILIES) if (re.test(family)) return { kind, tip };
  return { kind: 'Threat', tip: '' };
}

async function status() {
  const s = await psJson(STATUS_SCRIPT);
  if (!s) return { error: 'Microsoft Defender did not answer. It may be turned off or replaced by another antivirus.' };
  const list = Array.isArray(s.detections) ? s.detections : s.detections ? [s.detections] : [];
  s.detections = (await Promise.all(list.map(describeDetection))).sort((a, b) => b.time - a.time);
  s.products = [].concat(s.products || []);
  return s;
}

// Reading MpCmdRun's output

// Lists the threats MpCmdRun printed: [{ name, files }].
function parseThreats(text) {
  const threats = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const t = line.match(/^\s*Threat\s*:\s*(\S.*)$/i);
    if (t) {
      cur = { name: t[1].trim(), files: [] };
      threats.push(cur);
      continue;
    }
    const f = line.match(/^\s*(?:file|containerfile|webfile)\s*:\s*(\S.*)$/i);
    if (f && cur) {
      const p = f[1].trim().split('|')[0].replace(/->.*$/, '');
      if (!cur.files.includes(p)) cur.files.push(p);
    }
  }
  return threats;
}

// MpCmdRun prints "?" for letters outside Western Europe (ğ, ş, ı). "?" can't be in a file
// name, so look the real name up on disk. Returns null unless exactly one name fits.
async function realPath(printed) {
  const parts = printed.split('\\');
  let cur = `${parts[0]}\\`;
  for (const part of parts.slice(1)) {
    if (!part) continue;
    if (!part.includes('?')) {
      cur = path.join(cur, part);
      continue;
    }
    const re = new RegExp(`^${part.split('?').map((x) => x.replace(/[.*+^${}()|[\]\\]/g, '\\$&')).join('.{1,2}')}$`, 'i');
    let names;
    try {
      names = (await fsp.readdir(cur)).filter((n) => re.test(n));
    } catch {
      return null;
    }
    if (names.length !== 1) return null;
    cur = path.join(cur, names[0]);
  }
  return (await presence(cur)) === 'there' ? cur : null;
}

function explainFailure(text) {
  const hr = (text.match(/hr = (0x[0-9a-f]+)/i) || [])[1];
  if (/0x80070005/i.test(hr)) return 'Windows refused the scan. Try again with DiskSweep restarted as administrator.';
  if (/0x80070002|0x80070003/i.test(hr)) return 'That file or folder no longer exists.';
  if (/0x800106ba|0x80070422|0x800705b4/i.test(hr)) return 'Microsoft Defender is not running, so nothing was scanned.';
  return `Defender could not finish the scan${hr ? ` (${hr})` : ''}, so this is not a clean result.`;
}

// Scanning

const SCAN_TYPES = { quick: 1, full: 2, custom: 3 };

class DefenderScanner {
  constructor({ exe, preArgs = [], readStatus = status } = {}) {
    this.exe = exe || path.join(DEFENDER_DIR, 'MpCmdRun.exe');
    this.preArgs = preArgs;
    this.readStatus = readStatus;
    this.child = null;
    this.busy = false;
    this.stopped = false;
  }

  exec(args) {
    return new Promise((resolve) => {
      const out = [];
      const child = spawn(this.exe, [...this.preArgs, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.child = child;
      child.stdout.on('data', (b) => out.push(b));
      child.stderr.on('data', (b) => out.push(b));
      const done = (code) => {
        if (this.child === child) this.child = null;
        resolve({ code, text: Buffer.concat(out).toString('latin1') });
      };
      child.on('error', () => done(-1));
      child.on('close', done);
    });
  }

  // Defender stops a scan when the program that asked for it goes away.
  cancel() {
    this.stopped = true;
    if (this.child) this.child.kill();
  }

  async exclusive(fn) {
    if (this.busy) return { error: 'Defender is already busy with another request from DiskSweep.' };
    this.busy = true;
    this.stopped = false;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }

  // Custom scans only report, so you can decide. Quick and full scans follow Defender's
  // own settings and may quarantine a threat right away.
  scan(type, target) {
    return this.exclusive(async () => {
      if (!SCAN_TYPES[type]) return { error: 'Unknown scan type.' };
      const started = Date.now();
      const args = ['-Scan', '-ScanType', String(SCAN_TYPES[type])];
      if (type === 'custom') {
        if (!target || (await presence(target)) === 'gone') return { error: 'That file or folder no longer exists.' };
        args.push('-File', target, '-DisableRemediation');
      }
      const r = await this.exec(args);
      const elapsed = Date.now() - started;
      if (this.stopped) return { cancelled: true, elapsed };

      const threats = [];
      for (const t of parseThreats(r.text)) {
        const info = { name: t.name, ...explainThreat(t.name) };
        for (const printed of t.files.length ? t.files : [null]) {
          const real = printed ? await realPath(printed) : null;
          const gone = printed && !printed.includes('?') && (await presence(printed)) === 'gone';
          threats.push({ ...info, path: real || printed || '', canRemove: Boolean(real), state: real ? 'present' : gone ? 'gone' : 'unknown' });
        }
      }
      if (type !== 'custom') {
        const s = await this.readStatus();
        const fresh = ((s && s.detections) || []).filter((d) => Math.max(d.time, d.changed || 0) >= started - 5000);
        for (const d of fresh) {
          for (const f of d.files.length ? d.files : ['']) {
            const old = threats.find((t) => t.path.toLowerCase() === f.toLowerCase() && t.name === d.name);
            const there = d.present.includes(f);
            const rec = { name: d.name, kind: d.kind, tip: d.tip, path: f, canRemove: there, state: there ? 'present' : d.state };
            if (old) Object.assign(old, rec);
            else threats.push(rec);
          }
        }
      }
      // Only call it clean when Defender itself said so.
      if (!threats.length && r.code !== 0) {
        return { error: /found \d+ threat/i.test(r.text) ? 'Defender found something but did not say where. Open Windows Security to see it.' : explainFailure(r.text), elapsed };
      }
      return { type, target: target || null, threats, elapsed };
    });
  }

  // Scans each file again with Defender's normal actions switched on, so Defender itself
  // quarantines or removes it.
  remove(paths) {
    return this.exclusive(async () => {
      const removed = [];
      const kept = [];
      for (const p of paths) {
        if (this.stopped) {
          kept.push({ path: p, error: 'Stopped.' });
          continue;
        }
        const r = (await presence(p)) === 'gone' ? null : await this.exec(['-Scan', '-ScanType', '3', '-File', p]);
        // Quarantine can finish a moment after the scan does.
        let where = await presence(p);
        for (let i = 0; i < 10 && r && where === 'there'; i++) {
          await new Promise((res) => setTimeout(res, 500));
          where = await presence(p);
        }
        if (where === 'gone') removed.push(p);
        else kept.push({ path: p, error: 'Defender left this file in place.' });
      }
      return { removed, kept };
    });
  }

  update() {
    return this.exclusive(async () => {
      const r = await this.exec(['-SignatureUpdate']);
      if (this.stopped) return { cancelled: true };
      return r.code === 0 ? { ok: true } : { error: 'The update did not finish. Check your internet connection, or update from Windows Security.' };
    });
  }
}

module.exports = { DefenderScanner, status, describeDetection, parseThreats, realPath, resourcePath, explainThreat, runPs, psJson };
