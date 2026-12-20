// A small record of every finished drive scan, so two of them can be compared later.
// A record file is one line of details followed by the folder sizes, gzipped.
const fsp = require('./realfs').promises;
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');
const { BIG_FILE_LIMIT } = require('./scanner');
const { explainGrowth, describe, depthOf, systemLabel } = require('./games');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const MB = 1024 * 1024;
const KEEP_FOLDER = 2 * MB; // smaller folders aren't recorded
const KEEP_DEPTH = 9; // neither are folders deeper than this
const SHOW_MIN = 20 * MB; // smaller changes aren't listed
const MAX_ROWS = 60;
const MAX_RECORDS = 30; // per drive
const NAME = /^[0-9a-z]+-\d+\.scan$/;

class History {
  constructor(dir) {
    this.dir = dir;
  }

  // scanner: a finished scan. details: { root, volume, free, total, admin, names }
  async add(scanner, { names = {}, ...details }) {
    const folders = {};
    const top = depthOf(details.root);
    for (const n of scanner.nodes) {
      if (n === scanner.root || n.size < KEEP_FOLDER || depthOf(n.path) - top > KEEP_DEPTH) continue;
      folders[n.path] = n.size;
    }
    // Files that aren't in any folder, such as pagefile.sys.
    const files = {};
    for (const f of scanner.bigFiles) if (f.dirId === scanner.root.id) files[f.path] = f.size;
    const meta = {
      version: 1,
      ...details,
      time: Date.now(),
      bytes: scanner.root.size,
      fast: scanner.stats.fast,
      once: scanner.once, // files with several names counted once (since 0.7.0)
      // Only the biggest files are kept, so one smaller than this may be missing from `files`.
      smallestFile: scanner.bigFiles.length < BIG_FILE_LIMIT ? 0 : scanner.bigFiles[scanner.bigFiles.length - 1].size,
    };
    const body = await gzip(JSON.stringify({ folders, files, names }));
    await fsp.mkdir(this.dir, { recursive: true });
    const id = `${Number(details.volume).toString(36)}-${meta.time}.scan`;
    const file = path.join(this.dir, id);
    await fsp.writeFile(`${file}.tmp`, Buffer.concat([Buffer.from(`${JSON.stringify(meta)}\n`), body]));
    await fsp.rename(`${file}.tmp`, file);
    await this.thin(meta);
    return { ...meta, id };
  }

  // Oldest first. Damaged files are left out.
  async list() {
    const names = await fsp.readdir(this.dir).catch(() => []);
    const all = await Promise.all(names.filter((n) => NAME.test(n)).map(async (id) => {
      try {
        return { ...(await this.read(id)).meta, id };
      } catch {
        return null;
      }
    }));
    return all.filter(Boolean).sort((a, b) => a.time - b.time);
  }

  async read(id) {
    if (!NAME.test(id)) throw new Error('That record does not exist.');
    const data = await fsp.readFile(path.join(this.dir, id));
    const end = data.indexOf(10);
    const meta = JSON.parse(data.subarray(0, end).toString('utf8'));
    if (meta.version !== 1 || !meta.root || !meta.time) throw new Error('This record is damaged.');
    return { meta, body: data.subarray(end + 1) };
  }

  async open(id) {
    const { meta, body } = await this.read(id);
    return { ...meta, ...JSON.parse((await gunzip(body)).toString('utf8')) };
  }

  // When a drive has too many records, drop the one its neighbours miss the least.
  // The oldest and the newest always stay.
  async thin({ root, volume }) {
    const list = (await this.list()).filter((r) => r.root === root && r.volume === volume);
    while (list.length > MAX_RECORDS) {
      let drop = 1;
      const gap = (i) => list[i + 1].time - list[i - 1].time;
      for (let i = 2; i < list.length - 1; i++) if (gap(i) < gap(drop)) drop = i;
      await fsp.rm(path.join(this.dir, list[drop].id), { force: true });
      list.splice(drop, 1);
    }
  }

  async clear() {
    for (const r of await fsp.readdir(this.dir).catch(() => [])) {
      if (NAME.test(r.replace(/\.tmp$/, ''))) await fsp.rm(path.join(this.dir, r), { force: true });
    }
  }

  // apps: the installed Steam games, used to name their folders.
  async compare(fromId, toId, apps = []) {
    const [from, to] = await Promise.all([this.open(fromId), this.open(toId)]);
    if (from.root !== to.root || from.volume !== to.volume) throw new Error('Those scans are of different drives.');
    const ctx = {
      names: { ...from.names, ...to.names, ...Object.fromEntries(apps.map((a) => [a.appid, a.name])) },
      installed: new Map(apps.map((a) => [a.appid, a])),
    };
    // Older records counted many files in the Windows folder twice, so leave that folder out.
    const countedDiffers = !from.once !== !to.once;
    if (countedDiffers) for (const r of [from, to]) {
      for (const p of Object.keys(r.folders)) if (/^[a-z]:\\windows(\\|$)/i.test(p)) delete r.folders[p];
    }
    const changes = [...folderChanges(from, to, ctx), ...fileChanges(from, to)];
    const pick = (sign) => changes.filter((c) => c.delta * sign >= SHOW_MIN).sort((a, b) => (b.delta - a.delta) * sign);
    const grew = pick(1);
    const shrank = pick(-1);
    const scanned = to.bytes - from.bytes;
    return {
      from: { time: from.time, free: from.free },
      to: { time: to.time, free: to.free },
      grew: grew.slice(0, MAX_ROWS),
      shrank: shrank.slice(0, MAX_ROWS),
      // Changes too small to list, and changes outside the folders DiskSweep could read.
      small: countedDiffers ? 0 : scanned - [...grew.slice(0, MAX_ROWS), ...shrank.slice(0, MAX_ROWS)].reduce((s, c) => s + c.delta, 0),
      hidden: countedDiffers ? 0 : from.free - to.free - scanned,
      countedDiffers,
      adminDiffers: from.admin !== to.admin,
      readerDiffers: from.fast !== to.fast,
    };
  }
}

const byKey = (folders) => Object.fromEntries(Object.entries(folders).map(([p, size]) => [p.toLowerCase(), [p, size]]));

function folderChanges(from, to, ctx) {
  const before = byKey(from.folders);
  const after = byKey(to.folders);
  const size = (map, key) => (map[key] ? map[key][1] : 0);
  const units = new Map();
  const collect = (list, sign) => {
    for (const c of list) {
      const info = describe(c.path, ctx);
      const key = info.unit.toLowerCase();
      const unit = units.get(key);
      const part = { path: c.path, delta: c.delta * sign };
      if (unit) unit.parts.push(part);
      else units.set(key, { label: info.label, kind: info.kind, tip: info.tip, path: info.unit, key, parts: [part] });
    }
  };
  collect(explainGrowth(before, after, [from.root]), 1);
  collect(explainGrowth(after, before, [from.root]), -1);

  // A folder listed inside another listed one would be counted twice.
  const keys = [...units.keys()].sort((a, b) => a.length - b.length);
  const outer = (k) => keys.find((o) => o !== k && k.startsWith(`${o}\\`));
  return [...units.values()].map((u) => {
    let was = size(before, u.key);
    let now = size(after, u.key);
    for (const k of keys) {
      if (k === u.key || !k.startsWith(`${u.key}\\`) || outer(k) !== u.key) continue;
      was -= size(before, k);
      now -= size(after, k);
    }
    const delta = now - was;
    const main = u.parts.filter((p) => p.delta * delta > 0).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
    return {
      label: u.label, kind: u.kind, tip: u.tip, path: u.path, before: was, after: now, delta,
      isNew: !before[u.key], isGone: !after[u.key],
      mostly: main && main.path.toLowerCase() !== u.key ? main.path.slice(u.path.length + 1) : null,
    };
  });
}

function fileChanges(from, to) {
  const out = [];
  for (const p of new Set([...Object.keys(from.files), ...Object.keys(to.files)])) {
    const was = from.files[p];
    const now = to.files[p];
    // Not in one list: it was either missing then, or too small to make the list.
    if (was === undefined && now <= from.smallestFile) continue;
    if (now === undefined && was <= to.smallestFile) continue;
    out.push({
      ...systemLabel(p), path: p, isFile: true, before: was || 0, after: now || 0, delta: (now || 0) - (was || 0),
      isNew: was === undefined, isGone: now === undefined,
    });
  }
  return out;
}

module.exports = { History };
