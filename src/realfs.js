// Electron's own fs treats app.asar files as folders and keeps them open, which stops
// other Electron apps such as Discord from updating. This is the ordinary one.
module.exports = require(process.versions.electron ? 'original-fs' : 'fs');
