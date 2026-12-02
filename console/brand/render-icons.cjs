// Run with an Electron executable. Generates only the QPJoy image assets beside this file.
const { app, BrowserWindow } = require('electron');
const { readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const svg = await readFile(join(__dirname, 'qpjoy-icon.svg'), 'utf8');
  const window = new BrowserWindow({ width: 512, height: 512, useContentSize: true, frame: false, show: false, transparent: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });
  const html = `<html><body style="margin:0;background:transparent;overflow:hidden"><img width="512" height="512" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}"></body></html>`;
  await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  const rendered = await window.webContents.capturePage();
  await writeFile(join(__dirname, 'qpjoy-icon.png'), rendered.toPNG());
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const images = sizes.map(size => rendered.resize({ width: size, height: size, quality: 'best' }).toPNG());
  await writeFile(join(__dirname, 'qpjoy-icon-32.png'), images[sizes.indexOf(32)]);
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(1, 2); header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  for (let index = 0; index < images.length; index++) {
    const entry = 6 + index * 16, size = sizes[index];
    header[entry] = size === 256 ? 0 : size; header[entry + 1] = header[entry];
    header.writeUInt16LE(1, entry + 4); header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(images[index].length, entry + 8); header.writeUInt32LE(offset, entry + 12);
    offset += images[index].length;
  }
  await writeFile(join(__dirname, 'qpjoy-icon.ico'), Buffer.concat([header, ...images]));
  window.destroy(); app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
