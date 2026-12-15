// Files that Windows keeps locked, such as pagefile.sys. Asking for the file itself
// fails, but the folder listing still has its size, so that is where it comes from.
const path = require('path');
const { execFile } = require('child_process');

const WINDOWS_FILES = {
  'pagefile.sys': 'Windows uses this as extra memory. Its size is set in Windows, under Virtual memory.',
  'swapfile.sys': 'Windows uses this as extra memory for Store apps.',
  'hiberfil.sys': 'Windows saves your memory here for hibernation and fast startup.',
  'dumpstack.log': 'Windows uses this to record crashes.',
  'dumpstack.log.tmp': 'Windows uses this to record crashes.',
  bootmgr: 'Windows needs this to start.',
  bootnxt: 'Windows needs this to start.',
};

// Why a path must never be deleted, or null if it is an ordinary file or folder.
function windowsNeeds(p) {
  if (/^[a-z]:$/i.test(String(p).trim())) return 'This is a whole drive.'; // "C:" alone means the current folder on C
  const full = path.resolve(String(p).replace(/^\\\\[?.]\\/, '')).replace(/[. ]+$/, '').toLowerCase();
  const { root } = path.parse(full);
  if (full === root) return 'This is a whole drive.';
  if (path.dirname(full) !== root) return null;
  return WINDOWS_FILES[path.basename(full)] || null;
}

const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$want = @{}
foreach ($p in ($text -split "\`n")) { $want[$p] = $true }
$epoch = [datetime]'1970-01-01'
$out = foreach ($d in ($want.Keys | ForEach-Object { [IO.Path]::GetDirectoryName($_) } | Select-Object -Unique)) {
  try {
    foreach ($f in ([IO.DirectoryInfo]$d).EnumerateFiles()) {
      if ($want[$f.FullName]) { @{ path = $f.FullName; size = $f.Length; mtime = [long]($f.LastWriteTimeUtc - $epoch).TotalMilliseconds } }
    }
  } catch {}
}
ConvertTo-Json -InputObject @($out) -Compress
`;

// Sizes for files that could not be read directly. Files it can't find are left out.
function sizesFromListing(paths) {
  if (!paths.length) return Promise.resolve([]);
  return new Promise((resolve) => {
    const child = execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => {
        try {
          resolve(JSON.parse(String(stdout).replace(/^\uFEFF/, '').trim()).filter((f) => f && f.path));
        } catch {
          resolve([]);
        }
      });
    child.stdin.on('error', () => {});
    child.stdin.end(Buffer.from(paths.join('\n'), 'utf8').toString('base64'));
  });
}

module.exports = { windowsNeeds, sizesFromListing };
