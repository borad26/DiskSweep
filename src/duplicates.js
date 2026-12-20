// Duplicate file finder: files with identical content, found in three passes.
//   1. walk the folder and group files by exact size
//   2. hash the first and last 64 KB of same-size files
//   3. hash whole files that still match
// Hard links (the same file under two names) are not reported, since deleting
// one of them frees no space.
const fs = require('./realfs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { isCloudFolder, onlineOnly } = require('./fsutil');

const EDGE = 64 * 1024;
const HASH_CONCURRENCY = 4;
const MAX_GROUPS = 3000;

function systemSkips() {
  const env = process.env;
  const home = require('os').homedir();
  return [
    env.WINDIR || 'C:\\Windows',
    env.ProgramFiles || 'C:\\Program Files',
    env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    env.ProgramData || 'C:\\ProgramData',
    path.join(home, 'AppData'),
  ].map((p) => p.toLowerCase());
}

// "My files" mode only looks at these: things people make, download and collect.
const PERSONAL = new Set([
  // photos and images
  'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'heif', 'tif', 'tiff', 'raw', 'cr2', 'cr3', 'nef', 'arw', 'dng', 'psd', 'svg',
  // video
  'mp4', 'mkv', 'mov', 'avi', 'wmv', 'webm', 'm4v', 'flv', 'mpg', 'mpeg', '3gp', 'ts', 'mts',
  // audio
  'mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'wma', 'opus', 'aiff',
  // documents
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'txt', 'rtf', 'csv', 'epub', 'md',
  // archives and disk images
  'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso',
]);

// Files that belong to installed programs and games. Two identical copies of these
// are normal: each program needs its own, so deleting one breaks that program.
const PROGRAM_EXT = new Set([
  'exe', 'dll', 'sys', 'dat', 'pak', 'bin', 'node', 'asar', 'so', 'pyd', 'jar', 'lib', 'ocx', 'cpl', 'msi',
  'bundle', 'assets', 'resource', 'resources', 'vpk', 'wad', 'big', 'pck', 'upk', 'uasset', 'ucas', 'utoc',
  'json', 'xml', 'js', 'mjs', 'wasm', 'ttf', 'otf', 'woff', 'woff2', 'manifest', 'mui', 'cat', 'db', 'sqlite',
]);
const PROGRAM_DIRS = [
  '\\steamapps\\', '\\riot games\\', '\\epic games\\', '\\ea games\\', '\\ubisoft\\', '\\gog galaxy\\',
  '\\node_modules\\', '\\site-packages\\', '\\.local\\', '\\.cache\\', '\\win-unpacked\\', '\\appdata\\',
  '\\program files', '\\programdata\\', '\\windows\\', '\\.git\\', '\\.venv\\', '\\venv\\',
];

function extOf(p) {
  const i = p.lastIndexOf('.');
  return i > p.lastIndexOf('\\') ? p.slice(i + 1).toLowerCase() : '';
}

// root: the folder being searched. Only the part of the path below it is checked,
// so a search started inside AppData or a game folder still works.
function isProgramFile(p, root = '') {
  const low = p.toLowerCase();
  const r = root.toLowerCase().replace(/\\+$/, '');
  const below = r && low.startsWith(r + '\\') ? low.slice(r.length) : low;
  return PROGRAM_EXT.has(extOf(low)) || PROGRAM_DIRS.some((d) => below.includes(d));
}

// A folder is a code project if it (or a folder above it) has one of these.
const PROJECT_MARKERS = ['package.json', '.git', 'Cargo.toml', 'pyproject.toml', 'go.mod', 'pom.xml', 'build.gradle', 'CMakeLists.txt', 'composer.json'];
const projectCache = new Map();
async function inCodeProject(file) {
  const seen = [];
  let dir = path.dirname(file);
  let found = false;
  while (dir && dir !== path.dirname(dir)) {
    if (projectCache.has(dir)) {
      found = projectCache.get(dir);
      break;
    }
    seen.push(dir);
    const hits = await Promise.all(
      PROJECT_MARKERS.map((m) => fsp.access(path.join(dir, m)).then(() => true, () => false))
    );
    if (hits.some(Boolean)) {
      found = true;
      break;
    }
    dir = path.dirname(dir);
  }
  for (const d of seen) projectCache.set(d, found);
  return found;
}

const ALWAYS_SKIP = new Set(['$recycle.bin', 'system volume information', '$windows.~bt', '$windows.~ws', '$sysreset', 'node_modules', '.git']);

async function pool(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

async function hashRange(file, size, partial) {
  const h = crypto.createHash('sha1');
  if (partial && size > EDGE * 2) {
    const fd = await fsp.open(file, 'r');
    try {
      const buf = Buffer.alloc(EDGE);
      await fd.read(buf, 0, EDGE, 0);
      h.update(buf);
      await fd.read(buf, 0, EDGE, size - EDGE);
      h.update(buf);
    } finally {
      await fd.close();
    }
    return h.digest('hex');
  }
  await new Promise((resolve, reject) => {
    const s = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
    s.on('data', (d) => h.update(d));
    s.on('end', resolve);
    s.on('error', reject);
  });
  return h.digest('hex');
}

// Sets whose copies sit in the same group of folders, e.g. "Album" and "Album copy".
// Lets the page offer one action for a whole copied folder instead of one per file.
function copiedFolders(groups) {
  const byDirs = new Map();
  groups.forEach((g, i) => {
    if (g.program || g.project) return;
    const dirs = g.files.map((f) => path.dirname(f.path));
    if (new Set(dirs.map((d) => d.toLowerCase())).size !== dirs.length) return; // two copies in one folder
    const key = dirs.map((d) => d.toLowerCase()).sort().join('|');
    let f = byDirs.get(key);
    if (!f) byDirs.set(key, (f = { dirs: [...dirs].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())), sets: [], wasted: 0 }));
    f.sets.push(i);
    f.wasted += g.wasted;
  });
  return [...byDirs.values()]
    .filter((f) => f.sets.length >= 3)
    .sort((a, b) => b.wasted - a.wasted)
    .slice(0, 30);
}

class DuplicateFinder {
  constructor() {
    this.running = false;
    this.cancelled = false;
  }

  cancel() {
    this.cancelled = true;
  }

  async find(root, { minSize = 1024 * 1024, skipSystem = true, types = 'personal' } = {}, onProgress = () => {}) {
    const personalOnly = types === 'personal';
    this.running = true;
    this.cancelled = false;
    const started = Date.now();
    const skips = skipSystem ? systemSkips() : [];
    const stats = { phase: 'walk', cloud: false, onlineOnly: 0, files: 0, candidates: 0, hashed: 0, toHash: 0, bytesHashed: 0, bytesToHash: 0, current: root };
    const tick = setInterval(() => onProgress({ ...stats }), 250);

    try {
      // 1. Walk and group by size.
      const bySize = new Map();
      const stack = [root];
      const rootLow = root.toLowerCase().replace(/\\+$/, '');
      while (stack.length && !this.cancelled) {
        const dir = stack.pop();
        stats.current = dir;
        let entries;
        try {
          entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        const files = [];
        for (const e of entries) {
          const full = path.join(dir, e.name);
          let isDir = e.isDirectory();
          if (e.isSymbolicLink()) {
            // OneDrive folders look like links. Enter those, but never real links.
            if (!(await isCloudFolder(full))) continue;
            isDir = true;
            stats.cloud = true;
          }
          if (isDir) {
            const low = full.toLowerCase();
            if (ALWAYS_SKIP.has(e.name.toLowerCase())) continue;
            if (skips.some((s) => low === s)) continue;
            if (personalOnly && PROGRAM_DIRS.some((d) => `${low.slice(rootLow.length)}\\`.includes(d))) continue;
            stack.push(full);
          } else if (e.isFile()) {
            if (personalOnly && !PERSONAL.has(extOf(e.name))) continue;
            files.push(full);
          }
        }
        await pool(files, 32, async (f) => {
          let st;
          try {
            st = await fsp.stat(f, { bigint: true });
          } catch {
            return;
          }
          stats.files++;
          const size = Number(st.size);
          if (size < minSize) return;
          const rec = { path: f, size, mtime: Number(st.mtimeMs), inode: `${st.dev}:${st.ino}` };
          const list = bySize.get(size);
          if (list) list.push(rec);
          else bySize.set(size, [rec]);
        });
      }

      // Drop sizes seen once, and hard links to the same file.
      let groups = [];
      for (const list of bySize.values()) {
        if (list.length < 2) continue;
        const seen = new Set();
        const unique = list.filter((r) => (r.inode !== '0:0' && seen.has(r.inode) ? false : seen.add(r.inode)));
        if (unique.length > 1) groups.push(unique);
      }
      bySize.clear();

      // Online-only OneDrive files would be downloaded if read, so leave them out.
      if (stats.cloud && groups.length && !this.cancelled) {
        stats.phase = 'cloud';
        const all = groups.flat();
        const flags = await onlineOnly(all.map((r) => r.path));
        const skip = new Set(all.filter((_, i) => flags[i]));
        stats.onlineOnly = skip.size;
        if (skip.size) groups = groups.map((g) => g.filter((r) => !skip.has(r)) ).filter((g) => g.length > 1);
      }

      // 2 and 3. Narrow down by partial hash, then full hash.
      for (const partial of [true, false]) {
        if (this.cancelled) break;
        stats.phase = partial ? 'quick' : 'full';
        const work = [];
        for (const g of groups) {
          // Small files were read completely in the quick pass already.
          if (!partial && g[0].size <= EDGE * 2) continue;
          for (const r of g) work.push(r);
        }
        stats.toHash = work.length;
        stats.hashed = 0;
        stats.bytesToHash = partial ? 0 : work.reduce((s, r) => s + r.size, 0);
        stats.bytesHashed = 0;
        stats.candidates = work.length;
        await pool(work, HASH_CONCURRENCY, async (r) => {
          if (this.cancelled) return;
          stats.current = r.path;
          try {
            r.hash = await hashRange(r.path, r.size, partial);
          } catch {
            r.hash = null;
          }
          stats.hashed++;
          if (!partial) stats.bytesHashed += r.size;
        });
        const next = [];
        for (const g of groups) {
          if (!partial && g[0].size <= EDGE * 2) {
            next.push(g);
            continue;
          }
          const byHash = new Map();
          for (const r of g) {
            if (!r.hash) continue;
            const list = byHash.get(r.hash);
            if (list) list.push(r);
            else byHash.set(r.hash, [r]);
          }
          for (const list of byHash.values()) if (list.length > 1) next.push(list);
        }
        groups = next;
      }

      projectCache.clear();
      for (const g of groups) {
        g.project = false;
        for (const r of g) {
          if (await inCodeProject(r.path)) {
            g.project = true;
            break;
          }
        }
      }
      const result = groups
        .map((g) => ({
          size: g[0].size,
          wasted: g[0].size * (g.length - 1),
          program: g.some((r) => isProgramFile(r.path, root)),
          project: g.project,
          files: g.map(({ path: p, mtime }) => ({ path: p, mtime })).sort((a, b) => b.mtime - a.mtime),
        }))
        .sort((a, b) => b.wasted - a.wasted)
        .slice(0, MAX_GROUPS);
      const total = groups.length;
      const totalWasted = groups.reduce((a, g) => a + g[0].size * (g.length - 1), 0);

      return {
        cancelled: this.cancelled,
        elapsed: Date.now() - started,
        onlineOnly: stats.onlineOnly,
        folders: copiedFolders(result),
        filesScanned: stats.files,
        groupCount: total,
        wasted: totalWasted,
        groups: result,
      };
    } finally {
      clearInterval(tick);
      this.running = false;
    }
  }
}

module.exports = { DuplicateFinder, isProgramFile };
