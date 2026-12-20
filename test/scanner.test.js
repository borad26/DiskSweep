const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Scanner } = require('../src/scanner');
const { tempFolder, makeFiles } = require('./helpers');

const sizes = (s) => Object.fromEntries(s.nodes.map((n) => [n.path, [n.size, n.count]]));

for (const fast of [true, false]) {
  const reader = fast ? 'fast reader' : 'slow reader';

  test(`${reader}: adds up folders`, async (t) => {
    const dir = tempFolder(t);
    makeFiles(dir, { 'a/one.bin': 5000, 'a/b/two.bin': 70000, 'ğüş çök/ünlü.bin': 10, 'empty.txt': 0 });
    const s = new Scanner();
    const r = await s.scan(dir, null, { fast });
    assert.equal(r.fast, fast, 'the fast reader did not run');
    assert.equal(r.bytes, 75010);
    assert.equal(r.files, 4);
    assert.equal(s.nodes[s.findFolder(path.join(dir, 'a'))].size, 75000);
    assert.equal(s.nodes[s.findFolder(path.join(dir, 'ğüş çök'))].size, 10);
    assert.equal(s.getBigFiles()[0].name, 'two.bin');
  });

  test(`${reader}: counts a file with two names once, always under the same one`, async (t) => {
    const dir = tempFolder(t);
    makeFiles(dir, { 'WinSxS/store.dll': 50000, 'b/other.bin': 6000 });
    fs.mkdirSync(path.join(dir, 'z'));
    fs.linkSync(path.join(dir, 'WinSxS/store.dll'), path.join(dir, 'z/used.dll'));
    fs.linkSync(path.join(dir, 'b/other.bin'), path.join(dir, 'b/a-second-name.bin'));
    for (let i = 0; i < 3; i++) {
      const s = new Scanner();
      const r = await s.scan(dir, null, { fast });
      assert.equal(r.bytes, 56000);
      assert.equal(r.files, 2);
      assert.equal(s.nodes[s.findFolder(path.join(dir, 'WinSxS'))].size, 0);
      assert.equal(s.nodes[s.findFolder(path.join(dir, 'z'))].size, 50000);
      assert.deepEqual(s.getBigFiles().map((f) => f.name).sort(), ['a-second-name.bin', 'used.dll']);
    }
  });

  test(`${reader}: does not follow links to other folders`, async (t) => {
    const dir = tempFolder(t);
    makeFiles(dir, { 'scan/a.bin': 5000, 'outside/big.bin': 90000 });
    fs.symlinkSync(path.join(dir, 'outside'), path.join(dir, 'scan/link'), 'junction');
    fs.symlinkSync(path.join(dir, 'scan'), path.join(dir, 'scan/loop'), 'junction');
    const r = await new Scanner().scan(path.join(dir, 'scan'), null, { fast });
    assert.equal(r.bytes, 5000);
  });

  test(`${reader}: a missing folder is an error, not a crash`, async (t) => {
    const r = await new Scanner().scan(path.join(tempFolder(t), 'nothing here'), null, { fast });
    assert.equal(r.bytes, 0);
    assert.equal(r.errors, 1);
  });
}

test('both readers see the same tree', async (t) => {
  const dir = tempFolder(t);
  const files = {};
  for (let i = 0; i < 300; i++) files[`f${i % 17}/g${i % 5}/file ${i}.bin`] = i * 37;
  makeFiles(dir, files);
  const [a, b] = [new Scanner(), new Scanner()];
  await a.scan(dir, null, { fast: true });
  await b.scan(dir, null, { fast: false });
  assert.deepEqual(sizes(a), Object.fromEntries(Object.keys(sizes(a)).map((k) => [k, sizes(b)[k]])));
  assert.equal(a.nodes.length, b.nodes.length);
});

test('removing a folder updates everything above it', async (t) => {
  const dir = tempFolder(t);
  makeFiles(dir, { 'a/b/one.bin': 5000, 'a/two.bin': 300 });
  const s = new Scanner();
  await s.scan(dir);
  s.removeFolder(s.findFolder(path.join(dir, 'a', 'b')));
  assert.equal(s.root.size, 300);
  assert.equal(s.findFolder(path.join(dir, 'a', 'b')), null);
  assert.deepEqual(s.getBigFiles().map((f) => f.name), ['two.bin']);
});
