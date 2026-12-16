// Reads a whole folder tree quickly. Windows hands over file sizes together with the
// names in a folder listing, but Node asks for every file separately. This small C#
// helper uses the listing. PowerShell compiles it when a scan starts.
const { spawn } = require('child_process');

const START_LIMIT = 20000; // ms to get going before giving up

// One line per find, separated by tabs (which can't be in a file name):
//   R folder failed files bytes    a folder was read
//   D folder parent name           a folder inside it, always after its parent
//   F folder size modified name    a big file in it
const SOURCE = `
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class FolderReader {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Entry {
    public uint attributes, created1, created2, accessed1, accessed2, writtenLow, writtenHigh, sizeHigh, sizeLow, tag, reserved;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string shortName;
  }
  struct Folder { public int id; public string path; }

  [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr FindFirstFileExW(string path, int level, out Entry entry, int search, IntPtr filter, int flags);
  [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool FindNextFileW(IntPtr handle, out Entry entry);
  [DllImport("kernel32")] static extern bool FindClose(IntPtr handle);

  const uint Directory = 0x10, Link = 0x400, OnlineOnly = 0x401000, PointsElsewhere = 0x20000000;
  const int FileNotFound = 2, NoMoreFiles = 18, BigFiles = 500;

  static readonly Stack<Folder> todo = new Stack<Folder>();
  static readonly List<long> biggest = new List<long>();
  static readonly MemoryStream waiting = new MemoryStream();
  static Stream output;
  static int busy, lastId;
  static long bigLimit;
  static volatile bool stop;

  public static bool Run(string root, int threads) {
    output = Console.OpenStandardOutput();
    Write("READY\\n");
    Send();
    todo.Push(new Folder { id = 0, path = root.EndsWith("\\\\") ? root : root + "\\\\" });
    var workers = new Thread[threads];
    for (int i = 0; i < threads; i++) { workers[i] = new Thread(Work); workers[i].Start(); }
    try {
      foreach (var w in workers) while (!w.Join(200)) Send();
      if (!stop) Write("END\\n");
      Send();
    } catch { stop = true; }
    return !stop;
  }

  static void Write(string text) {
    byte[] bytes = Encoding.UTF8.GetBytes(text);
    lock (waiting) {
      waiting.Write(bytes, 0, bytes.Length);
      if (waiting.Length > 65536) Send();
    }
  }

  // Many small writes are slow, so lines are sent in batches.
  static void Send() {
    lock (waiting) {
      waiting.WriteTo(output);
      waiting.SetLength(0);
      output.Flush();
    }
  }

  static void Work() {
    var inside = new List<Folder>();
    var text = new StringBuilder();
    while (true) {
      Folder folder;
      lock (todo) {
        while (todo.Count == 0 && busy > 0 && !stop) Monitor.Wait(todo);
        if (stop || todo.Count == 0) { Monitor.PulseAll(todo); return; }
        folder = todo.Pop();
        busy++;
      }
      inside.Clear();
      text.Clear();
      try {
        Read(folder, inside, text);
        Write(text.ToString());
      } catch {
        stop = true; // DiskSweep was closed, or something is badly wrong
      }
      lock (todo) {
        foreach (var f in inside) todo.Push(f);
        busy--;
        Monitor.PulseAll(todo);
      }
    }
  }

  static void Read(Folder folder, List<Folder> inside, StringBuilder text) {
    long files = 0, bytes = 0;
    int error;
    Entry e;
    IntPtr handle = FindFirstFileExW(folder.path + "*", 1, out e, 0, IntPtr.Zero, 2);
    if (handle == new IntPtr(-1)) {
      error = Marshal.GetLastWin32Error();
      if (error == FileNotFound) error = NoMoreFiles; // an empty drive
    } else {
      try {
        do {
          if (e.name == "." || e.name == "..") continue;
          // Links and junctions lead to another place, so following them would count files twice.
          // OneDrive folders have the same mark but hold their own files.
          if ((e.attributes & Link) != 0 && (e.tag & PointsElsewhere) != 0) continue;
          if ((e.attributes & Directory) != 0) {
            int id = Interlocked.Increment(ref lastId);
            inside.Add(new Folder { id = id, path = folder.path + e.name + "\\\\" });
            text.Append("D\\t").Append(id).Append('\\t').Append(folder.id).Append('\\t').Append(e.name).Append('\\n');
            continue;
          }
          files++;
          if ((e.attributes & OnlineOnly) != 0) continue; // takes no space on this drive
          long size = ((long)e.sizeHigh << 32) | e.sizeLow;
          bytes += size;
          if (size > Interlocked.Read(ref bigLimit)) {
            NoteBig(size);
            long modified = (((long)e.writtenHigh << 32) | e.writtenLow) / 10000 - 11644473600000;
            text.Append("F\\t").Append(folder.id).Append('\\t').Append(size).Append('\\t').Append(modified).Append('\\t').Append(e.name).Append('\\n');
          }
        } while (FindNextFileW(handle, out e));
        error = Marshal.GetLastWin32Error();
      } finally { FindClose(handle); }
    }
    text.Append("R\\t").Append(folder.id).Append('\\t').Append(error == NoMoreFiles ? 0 : 1)
      .Append('\\t').Append(files).Append('\\t').Append(bytes).Append('\\n');
  }

  // Raises the limit as bigger files turn up, so only the largest ones are reported.
  static void NoteBig(long size) {
    lock (biggest) {
      biggest.Add(size);
      if (biggest.Count < BigFiles * 2) return;
      biggest.Sort();
      biggest.RemoveRange(0, biggest.Count - BigFiles);
      Interlocked.Exchange(ref bigLimit, biggest[0]);
    }
  }
}
`;

const SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  $root, $source = [Console]::In.ReadToEnd() -split ' ' | ForEach-Object { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($_)) }
  Add-Type -TypeDefinition $source
  if ([FolderReader]::Run($root, 16)) { exit 0 }
} catch { [Console]::Error.WriteLine($_) }
exit 1
`;

// \\?\ lets Windows open paths longer than 260 characters.
function longPath(p) {
  return p.startsWith('\\\\') ? `\\\\?\\UNC\\${p.slice(2)}` : `\\\\?\\${p}`;
}

// Calls onLine with the fields of each line. `done` is true only if the whole tree was read.
function fastScan(root, onLine) {
  const child = spawn('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
    { windowsHide: true });
  const done = new Promise((resolve) => {
    let rest = '';
    let finished = false;
    const timer = setTimeout(() => child.kill(), START_LIMIT);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        if (line === 'READY') clearTimeout(timer);
        else if (line === 'END') finished = true;
        else onLine(line.split('\t'));
      }
    });
    child.stderr.resume();
    const end = (ok) => {
      clearTimeout(timer);
      resolve(ok);
    };
    child.on('error', () => end(false));
    child.on('close', () => end(finished));
  });
  child.stdin.on('error', () => {});
  child.stdin.end([longPath(root), SOURCE].map((s) => Buffer.from(s, 'utf8').toString('base64')).join(' '));
  return { done, stop: () => child.kill() };
}

module.exports = { fastScan };
