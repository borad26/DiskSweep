const test = require('node:test');
const assert = require('node:assert/strict');
const { aboutFolder } = require('../src/folders');
const { windowsNeeds } = require('../src/lockedfiles');
const { clean } = require('../src/settings');

test('explains common folders', () => {
  assert.equal(aboutFolder('C:\\Windows\\WinSxS').safe, 'no');
  assert.equal(aboutFolder('c:\\users\\bob\\appdata\\local\\NVIDIA\\DXCache').safe, 'yes');
  assert.equal(aboutFolder('D:\\SteamLibrary\\steamapps\\common\\Portal').safe, 'care');
  assert.equal(aboutFolder('C:\\Users\\bob\\My photos'), null);
  assert.equal(aboutFolder('C:\\'), null);
});

test('never calls a protected folder safe to delete', () => {
  for (const p of ['C:\\Windows', 'C:\\Program Files', 'C:\\Users', 'C:\\Users\\bob', 'C:\\ProgramData', 'C:\\Recovery',
    'C:\\$Recycle.Bin', 'C:\\Users\\bob\\AppData\\Local', 'C:\\Users\\bob\\AppData\\Local\\Packages']) {
    assert.ok(windowsNeeds(p), p);
    assert.equal(aboutFolder(p).safe, 'no', p);
  }
});

test('damaged settings fall back to the default look', () => {
  for (const bad of [null, 5, 'x', { theme: 'pink', colors: ['red', 7], strength: 'lots', titleBar: 3 }]) {
    const s = clean(bad);
    assert.equal(s.theme, 'system');
    assert.equal(s.colors, null);
    assert.equal(s.strength, 0);
  }
});
