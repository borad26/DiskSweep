// Every test works in its own temporary folder, which is removed afterwards.
const fs = require('fs');
const os = require('os');
const path = require('path');

function tempFolder(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'disksweep-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// files: { 'folder/name': size in bytes }
function makeFiles(dir, files) {
  for (const [name, size] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.alloc(size));
  }
}

module.exports = { tempFolder, makeFiles };
