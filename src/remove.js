// The only way DiskSweep deletes a file or folder someone picked.
const fsp = require('./realfs').promises;
const { windowsNeeds } = require('./lockedfiles');

// mode: 'trash' or 'delete' (permanently). toTrash moves one path to the Recycle Bin.
async function removePath(p, mode, toTrash) {
  const reason = windowsNeeds(p);
  if (reason) throw new Error(`${reason} DiskSweep won't delete it.`);
  if (mode === 'delete') await fsp.rm(p, { recursive: true, force: true, maxRetries: 2 });
  else if (mode === 'trash') await toTrash(p);
  else throw new Error('Nothing was deleted.');
}

module.exports = { removePath };
