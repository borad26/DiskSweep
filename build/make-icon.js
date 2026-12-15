// Renders the app icon (a folder cut up like the disk map) to build/icon.png and icon.ico.
// Run with: npx electron build/make-icon.js
const { app, BrowserWindow, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');

const draw = `
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const x = c.getContext('2d');
  // Folder: a tab on top of a body.
  x.fillStyle = '#c98f12';
  x.beginPath(); x.roundRect(24, 72, 216, 120, [28, 28, 0, 0]); x.fill();
  x.save();
  x.beginPath(); x.roundRect(24, 132, 464, 316, [0, 28, 28, 28]); x.clip();
  x.fillStyle = '#efb62f'; x.fillRect(24, 132, 464, 316);
  // The boxes, with gaps wide enough to survive at 16 px.
  x.fillStyle = '#f9dc92'; x.fillRect(312, 132, 176, 142);
  x.fillStyle = '#c98f12'; x.fillRect(312, 306, 176, 142);
  x.clearRect(280, 132, 32, 316);
  x.clearRect(312, 274, 176, 32);
  x.restore();
  c.toDataURL('image/png');
`;

// A Windows .ico holding PNG images at each size Windows asks for.
function toIco(image) {
  const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
  const pngs = sizes.map((s) => image.resize({ width: s, height: s, quality: 'best' }).toPNG());
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  const entries = [];
  let offset = 6 + 16 * sizes.length;
  sizes.forEach((s, i) => {
    const e = Buffer.alloc(16);
    e.writeUInt8(s >= 256 ? 0 : s, 0);
    e.writeUInt8(s >= 256 ? 0 : s, 1);
    e.writeUInt8(0, 2);
    e.writeUInt8(0, 3);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(pngs[i].length, 8);
    e.writeUInt32LE(offset, 12);
    offset += pngs[i].length;
    entries.push(e);
  });
  return Buffer.concat([header, ...entries, ...pngs]);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL('about:blank');
  const url = await win.webContents.executeJavaScript(draw);
  const png = Buffer.from(url.split(',')[1], 'base64');
  fs.writeFileSync(path.join(__dirname, 'icon.png'), png);
  fs.writeFileSync(path.join(__dirname, 'icon.ico'), toIco(nativeImage.createFromBuffer(png)));
  app.quit();
});
