// Disk scanner: walks a folder tree, keeps folder sizes and the largest files.
// Symlinks and junctions are skipped so nothing is counted twice.
const fsp = require('./realfs').promises;
const path = require('path');
const { fastScan } = require('./fastscan');
const { aboutFolder } = require('./folders');
const { isCloudFolder } = require('./fsutil');
const { sizesFromListing, windowsNeeds } = require('./lockedfiles');

const DIR_CONCURRENCY = 48;
const STAT_CHUNK = 256;
const BIG_FILE_LIMIT = 500;

// Which name a file with several names is counted under. Windows' copies in WinSxS come last.
function comesFirst(a, b) {
  const store = (p) => /\\winsxs\\/i.test(p);
  return store(a) !== store(b) ? store(b) : a < b;
}

class Scanner {
  constructor() {
    this.nodes = [];
    this.root = null;
    this.bigFiles = [];
    this.running = false;
    this.cancelled = false;
    this.stats = null;
  }

  makeNode(name, parent, fullPath) {
    const node = {
      id: this.nodes.length,
      name,
      path: fullPath,
      parent,
      children: [],
      fileBytes: 0,
      fileCount: 0,
      size: 0,
      count: 0,
      error: false,
    };
    this.nodes.push(node);
    if (parent) parent.children.push(node);
    return node;
  }

  cancel() {
    this.cancelled = true;
    if (this.helper) this.helper.stop();
  }

  // fast: try the quick folder reader first. If it can't run on this PC or stops halfway,
  // the scan starts over with the slower one below.
  // locked: also count files Windows won't let us open, like pagefile.sys.
  // once: count a file that has several names (hard links) only once.
  async scan(rootPath, onProgress, { fast = true, locked = true, once = true } = {}) {
    this.once = once;
    this.cancelled = false;
    this.running = true;
    this.started = Date.now();
    this.reset(rootPath);
    const timer = setInterval(() => onProgress && onProgress(this.progress()), 200);

    const read = fast && (await this.readFast(rootPath));
    if (!read && !this.cancelled) {
      this.reset(rootPath);
      await this.readSlow();
      if (locked && !this.cancelled) await this.addLocked();
    }
    clearInterval(timer);
    this.dropSecondNames();
    this.aggregate();
    this.bigFiles.sort((a, b) => b.size - a.size);
    this.bigFiles.length = Math.min(this.bigFiles.length, BIG_FILE_LIMIT);
    this.running = false;
    this.stats.elapsed = Date.now() - this.stats.started;
    this.stats.cancelled = this.cancelled;
    this.stats.fast = !!read;
    return this.summary();
  }

  reset(rootPath) {
    this.nodes = [];
    this.unread = new Map(); // path -> folder node
    this.secondNames = []; // [folder node, size, file name]
    this.linked = new Map(); // file number -> the name it is counted under (slow reader)
    this.onDisk = null; // bytes taken up on the disk, if the reader could tell
    this.bigFiles = [];
    this.bigThreshold = 0;
    this.stats = { files: 0, dirs: 1, bytes: 0, errors: 0, started: this.started, current: rootPath };
    this.root = this.makeNode(rootPath.replace(/[\\/]+$/, '') || rootPath, null, rootPath);
  }

  // Returns true if the whole tree was read.
  async readFast(rootPath) {
    const byId = [this.root]; // the reader's own folder numbers
    this.helper = fastScan(path.resolve(rootPath), ([kind, id, a, b, name]) => {
      if (this.cancelled) return;
      if (kind === 'D') {
        const parent = byId[a];
        byId[id] = this.makeNode(b, parent, path.join(parent.path, b));
        this.stats.dirs++;
        return;
      }
      if (kind === 'T') {
        this.onDisk = Number(id);
        return;
      }
      const node = byId[id];
      if (kind === 'F') {
        const size = Number(a);
        if (size > this.bigThreshold) this.addBigFile(path.join(node.path, name), name, { size, mtimeMs: Number(b) }, node);
      } else if (kind === 'L') {
        this.secondNames.push([byId[id], Number(a), b]);
      } else if (kind === 'R') {
        node.error = a === '1';
        node.fileCount = Number(b);
        node.fileBytes = Number(name);
        this.stats.errors += Number(a);
        this.stats.files += node.fileCount;
        this.stats.bytes += node.fileBytes;
        this.stats.current = node.path;
      }
    });
    const ok = await this.helper.done;
    this.helper = null;
    return ok;
  }

  async readSlow() {
    const queue = [this.root];
    let active = 0;
    await new Promise((resolve) => {
      const pump = () => {
        while (!this.cancelled && active < DIR_CONCURRENCY && queue.length) {
          const node = queue.pop();
          active++;
          this.readDir(node, queue).finally(() => {
            active--;
            pump();
          });
        }
        if (active === 0 && (queue.length === 0 || this.cancelled)) resolve();
      };
      pump();
    });
  }

  async readDir(node, queue) {
    this.stats.current = node.path;
    let entries;
    try {
      entries = await fsp.readdir(node.path, { withFileTypes: true });
    } catch {
      node.error = true;
      this.stats.errors++;
      return;
    }
    const files = [];
    for (const e of entries) {
      if (e.isSymbolicLink()) {
        // OneDrive folders look like links; enter them, but never real links (no loops).
        const full = path.join(node.path, e.name);
        if (await isCloudFolder(full)) {
          queue.push(this.makeNode(e.name, node, full));
          this.stats.dirs++;
        }
        continue;
      }
      if (e.isDirectory()) {
        queue.push(this.makeNode(e.name, node, path.join(node.path, e.name)));
        this.stats.dirs++;
      } else if (e.isFile()) {
        files.push(e.name);
      }
    }
    for (let i = 0; i < files.length; i += STAT_CHUNK) {
      if (this.cancelled) return;
      await Promise.all(
        files.slice(i, i + STAT_CHUNK).map(async (name) => {
          const full = path.join(node.path, name);
          try {
            const st = await fsp.lstat(full);
            node.fileBytes += st.size;
            node.fileCount++;
            this.stats.files++;
            this.stats.bytes += st.size;
            if (st.size > this.bigThreshold) this.addBigFile(full, name, st, node);
            if (this.once && st.nlink > 1) await this.noteLinked(full, name, node);
          } catch (err) {
            this.stats.errors++;
            if (err.code !== 'ENOENT') this.unread.set(full, node);
          }
        })
      );
    }
  }

  async noteLinked(full, name, node) {
    const { dev, ino, size } = await fsp.lstat(full, { bigint: true });
    const key = `${dev}:${ino}`;
    let file = { full, name, node, size: Number(size) };
    const other = this.linked.get(key);
    if (!other) {
      this.linked.set(key, file);
      return;
    }
    if (comesFirst(file.full, other.full)) {
      this.linked.set(key, file);
      file = other;
    }
    this.secondNames.push([file.node, file.size, file.name]);
  }

  // Takes the extra names of a file out of the totals again.
  dropSecondNames() {
    const gone = new Set();
    for (const [node, size, name] of this.secondNames) {
      node.fileBytes -= size;
      node.fileCount--;
      this.stats.bytes -= size;
      this.stats.files--;
      gone.add(`${node.id}|${name}`);
    }
    if (gone.size) this.bigFiles = this.bigFiles.filter((f) => !gone.has(`${f.dirId}|${f.name}`));
  }

  async addLocked() {
    for (const f of await sizesFromListing([...this.unread.keys()])) {
      const node = this.unread.get(f.path);
      if (!node) continue;
      node.fileBytes += f.size;
      node.fileCount++;
      this.stats.files++;
      this.stats.bytes += f.size;
      this.stats.errors--;
      if (f.size > this.bigThreshold) this.addBigFile(f.path, path.basename(f.path), { size: f.size, mtimeMs: f.mtime }, node);
    }
  }

  addBigFile(full, name, st, node) {
    this.bigFiles.push({ path: full, name, size: st.size, mtime: st.mtimeMs, dirId: node.id, keep: windowsNeeds(full) });
    if (this.bigFiles.length > BIG_FILE_LIMIT * 2) {
      this.bigFiles.sort((a, b) => b.size - a.size);
      this.bigFiles.length = BIG_FILE_LIMIT;
      this.bigThreshold = this.bigFiles[BIG_FILE_LIMIT - 1].size;
    }
  }

  // Children are always created after their parent, so walking backwards sums bottom-up.
  aggregate() {
    for (const n of this.nodes) {
      n.size = 0;
      n.count = 0;
    }
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i];
      n.size += n.fileBytes;
      n.count += n.fileCount;
      if (n.parent) {
        n.parent.size += n.size;
        n.parent.count += n.count;
      }
      n.children.sort((a, b) => b.size - a.size);
    }
  }

  progress() {
    return { ...this.stats, running: this.running };
  }

  summary() {
    return { ...this.stats, onDisk: this.onDisk, rootId: this.root ? this.root.id : null, running: this.running };
  }

  // Serialise a node and its children down to `depth` levels for the UI.
  getNode(id, depth = 1, limits = [400, 80, 40, 20]) {
    const n = this.nodes[id];
    if (!n) return null;
    return this.serialize(n, depth, limits, 0);
  }

  serialize(n, depth, limits, level) {
    const out = {
      id: n.id,
      name: n.name,
      path: n.path,
      size: n.size,
      count: n.count,
      fileBytes: n.fileBytes,
      fileCount: n.fileCount,
      error: n.error,
      about: aboutFolder(n.path),
      keep: windowsNeeds(n.path),
      parentId: n.parent ? n.parent.id : null,
      childCount: n.children.length,
    };
    if (depth > 0) {
      const max = limits[Math.min(level, limits.length - 1)];
      const kids = n.children.filter((c) => c.size > 0 || c.children.length);
      out.children = kids.slice(0, max).map((c) => this.serialize(c, depth - 1, limits, level + 1));
      out.hiddenChildren = kids.length - out.children.length;
      out.hiddenBytes = kids.slice(max).reduce((s, c) => s + c.size, 0);
    }
    return out;
  }

  // Ancestors from the root down to (and including) the node, for breadcrumbs.
  getTrail(id) {
    const trail = [];
    for (let n = this.nodes[id]; n; n = n.parent) trail.unshift({ id: n.id, name: n.name });
    return trail;
  }

  // Bring the tree back in line after something was moved to the Recycle Bin.
  removeFolder(id) {
    const n = this.nodes[id];
    if (!n || !n.parent) return;
    const p = n.parent;
    p.children = p.children.filter((c) => c !== n);
    for (let a = p; a; a = a.parent) {
      a.size -= n.size;
      a.count -= n.count;
    }
    this.bigFiles = this.bigFiles.filter((f) => !f.path.startsWith(n.path + path.sep));
  }

  removeFile(filePath) {
    const idx = this.bigFiles.findIndex((f) => f.path === filePath);
    if (idx < 0) return;
    const f = this.bigFiles[idx];
    this.bigFiles.splice(idx, 1);
    const dir = this.nodes[f.dirId];
    if (!dir) return;
    dir.fileBytes -= f.size;
    dir.fileCount--;
    for (let a = dir; a; a = a.parent) {
      a.size -= f.size;
      a.count--;
    }
  }

  // The folder at this path in the last scan, or null.
  findFolder(p) {
    const key = p.toLowerCase();
    const node = this.nodes.find((n) => n.path.toLowerCase() === key);
    return node && (node === this.root || node.parent.children.includes(node)) ? node.id : null;
  }

  getBigFiles() {
    return this.bigFiles;
  }
}

module.exports = { Scanner, BIG_FILE_LIMIT };
