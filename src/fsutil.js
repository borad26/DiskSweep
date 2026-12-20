// Small helpers shared by the scanners.
const fsp = require('./realfs').promises;
const { execFile } = require('child_process');

// OneDrive (and other cloud) folders are "reparse points", so Node reports them as
// links and scanners skip them, which hides Documents and Pictures when Windows keeps
// them in OneDrive. A real link or junction has a target that readlink returns;
// a cloud folder doesn't. Only cloud folders are entered, so link loops stay impossible.
async function isCloudFolder(p) {
  try {
    await fsp.readlink(p);
    return false; // a real symlink or junction
  } catch {
    /* not a readable link */
  }
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

// Online-only files: OneDrive shows them, but their content is only in the cloud.
// Reading them would download them, so callers skip them. Windows marks them with
// FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS (0x400000) or OFFLINE (0x1000).
const ONLINE_ONLY_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String((Get-Content -LiteralPath '__LIST__' -Raw))) | ConvertFrom-Json
foreach ($p in $paths) {
  $a = [int][IO.File]::GetAttributes($p)
  if ($a -band 0x401000) { [Console]::Out.WriteLine('1') } else { [Console]::Out.WriteLine('0') }
}
`;

async function onlineOnly(paths) {
  if (!paths.length) return [];
  const os = require('os');
  const path = require('path');
  // The list goes through a temp file: thousands of paths don't fit on a command line.
  const list = path.join(os.tmpdir(), `disksweep-paths-${process.pid}-${Date.now()}.txt`);
  await fsp.writeFile(list, Buffer.from(JSON.stringify(paths)).toString('base64'));
  const script = ONLINE_ONLY_SCRIPT.replace('__LIST__', list.replace(/'/g, "''"));
  try {
    const out = await new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout) => resolve(String(stdout || ''))
      );
    });
    const lines = out.split(/\r?\n/);
    return paths.map((_, i) => lines[i] === '1');
  } finally {
    fsp.unlink(list).catch(() => {});
  }
}

module.exports = { isCloudFolder, onlineOnly };
