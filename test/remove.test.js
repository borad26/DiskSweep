const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { removePath } = require('../src/remove');
const { windowsNeeds } = require('../src/lockedfiles');
const { tempFolder, makeFiles } = require('./helpers');

const KEEP = [
  'C:\\', 'C:', 'D:\\', 'C:\\Windows', 'c:\\windows\\System32\\x.dll', 'C:/Windows/Fonts', 'C:\\x\\..\\Windows',
  '\\\\?\\C:\\Windows\\', 'C:\\Windows.', 'C:\\Program Files', 'C:\\PROGRAM FILES\\Common Files\\', 'C:\\ProgramData', 'C:\\Users',
  'C:\\Users\\bob', 'C:\\Users\\bob\\AppData\\Local', 'C:\\pagefile.sys', 'C:\\System Volume Information\\x', 'C:\\Recovery\\WindowsRE',
];
const ALLOW = [
  'C:\\Windows.old', 'C:\\WindowsGame', 'C:\\Program Files\\Game', 'C:\\Users\\bob\\Downloads', 'C:\\Riot Games',
  'C:\\Users\\bob\\AppData\\Local\\Discord', 'D:\\Windows stuff', 'C:\\ProgramData\\Game',
];

test('folders Windows needs are protected', () => {
  for (const p of KEEP) assert.ok(windowsNeeds(p), p);
  for (const p of ALLOW) assert.equal(windowsNeeds(p), null, p);
});

test('a protected path never reaches the Recycle Bin', async () => {
  const sent = [];
  for (const p of KEEP) await assert.rejects(removePath(p, 'trash', (x) => sent.push(x)), /won't delete/);
  assert.deepEqual(sent, []);
});

test('deleting removes the folder and nothing else', async (t) => {
  const dir = tempFolder(t);
  makeFiles(dir, { 'old/a/one.bin': 10, 'older/two.bin': 10, 'mine/photo.jpg': 10 });
  fs.symlinkSync(path.join(dir, 'mine'), path.join(dir, 'old', 'link'), 'junction');
  await removePath(path.join(dir, 'old'), 'delete');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['mine', 'older']);
  assert.ok(fs.existsSync(path.join(dir, 'mine', 'photo.jpg')), 'a link was followed');
});

test('without a clear choice nothing is deleted', async (t) => {
  const dir = tempFolder(t);
  makeFiles(dir, { 'a.txt': 1 });
  for (const mode of [null, undefined, 'cancel']) await assert.rejects(removePath(path.join(dir, 'a.txt'), mode));
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')));
});
