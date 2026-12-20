const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { History } = require('../src/history');
const { tempFolder } = require('./helpers');

const MB = 1024 * 1024;
const GB = 1024 * MB;

// What a finished scan of C: looks like. folders: { 'Games\\X': bytes }
function scanOf(folders, files = {}, once = true) {
  const root = { path: 'C:\\', size: 0, id: 0 };
  const nodes = [root];
  for (const [p, size] of Object.entries(folders)) {
    let full = 'C:';
    for (const part of p.split('\\')) {
      full += `\\${part}`;
      let n = nodes.find((x) => x.path === full);
      if (!n) nodes.push((n = { path: full, size: 0, id: nodes.length }));
      n.size += size;
    }
    root.size += size;
  }
  const bigFiles = Object.entries(files).map(([name, size]) => {
    root.size += size;
    return { path: `C:\\${name}`, size, dirId: 0 };
  });
  return { nodes, root, bigFiles, once, stats: { fast: true } };
}
const drive = (free, volume = 1) => ({ root: 'C:\\', volume, free, total: 500 * GB, admin: false });

// Two records need different times.
async function twoScans(t, a, b) {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const h = new History(tempFolder(t));
  const from = await h.add(a[0], drive(a[1]));
  t.mock.timers.tick(864e5);
  const to = await h.add(b[0], drive(b[1]));
  return h.compare(from.id, to.id);
}

test('lists what grew and what shrank, and everything adds up', async (t) => {
  const r = await twoScans(t,
    [scanOf({ 'Games\\Old': 30 * GB, 'Stuff\\a': 5 * MB }, { 'pagefile.sys': 8 * GB }), 100 * GB],
    [scanOf({ 'Games\\New': 10 * GB, 'Stuff\\a': 9 * MB }, { 'pagefile.sys': 12 * GB }), 115 * GB]);
  assert.deepEqual(r.grew.map((c) => [c.path, c.delta]), [['C:\\Games\\New', 10 * GB], ['C:\\pagefile.sys', 4 * GB]]);
  assert.deepEqual(r.shrank.map((c) => [c.path, c.delta, c.isGone]), [['C:\\Games\\Old', -30 * GB, true]]);
  const listed = [...r.grew, ...r.shrank].reduce((s, c) => s + c.delta, 0);
  assert.equal(listed + r.small + r.hidden, -15 * GB);
});

test('a program that replaced its old version only counts the difference', async (t) => {
  const r = await twoScans(t,
    [scanOf({ 'Program Files\\App\\1.0': 900 * MB }), GB], [scanOf({ 'Program Files\\App\\2.0': 950 * MB }), GB]);
  assert.deepEqual(r.grew.map((c) => c.delta), [50 * MB]);
  assert.deepEqual(r.shrank, []);
});

test('records from before 0.7.0 leave the Windows folder out', async (t) => {
  const r = await twoScans(t,
    [scanOf({ 'Windows\\WinSxS': 18 * GB, 'Games\\X': GB }, {}, false), GB], [scanOf({ 'Windows\\WinSxS': 9 * GB, 'Games\\X': 2 * GB }), GB]);
  assert.equal(r.countedDiffers, true);
  assert.deepEqual([...r.grew, ...r.shrank].map((c) => c.path), ['C:\\Games\\X']);
});

test('keeps 30 records per drive, with the first and the last', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const h = new History(tempFolder(t));
  const ids = [];
  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(36e5);
    ids.push((await h.add(scanOf({ A: 3 * MB }), drive(1))).id);
  }
  const list = (await h.list()).map((r) => r.id);
  assert.equal(list.length, 30);
  assert.equal(list[0], ids[0]);
  assert.equal(list[29], ids[39]);
});

test('damaged records are skipped and odd names refused', async (t) => {
  const dir = tempFolder(t);
  const h = new History(dir);
  fs.writeFileSync(path.join(dir, 'a-1.scan'), 'not a record');
  assert.deepEqual(await h.list(), []);
  await assert.rejects(h.open('..\\..\\secret'), /does not exist/);
});
