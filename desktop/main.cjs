'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, dialog, shell } = require('electron');
const { createStaticServer } = require('./staticServer.cjs');

const DESKTOP_SERVER_PORT = 43187;
let assetServer;

function desktopSecurityHeaders() {
  const configPath = path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'vercel.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const globalRule = config.headers?.find((rule) => rule.source === '/:path(.*)');
  if (!globalRule) throw new Error('Global security headers are missing from vercel.json');
  return Object.fromEntries(globalRule.headers.map(({ key, value }) => [key, value]));
}

function openExternal(url) {
  try {
    if (new URL(url).protocol === 'https:') {
      void shell.openExternal(url).catch((error) => {
        console.error('Could not open external link:', error);
      });
    }
  } catch (error) {
    console.error('Could not open external link:', error);
  }
}

async function createWindow() {
  const baseUrl = await assetServer.listen();
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#05080b',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    let destination;
    try {
      destination = new URL(url);
    } catch {
      event.preventDefault();
      return;
    }
    if (destination.origin !== baseUrl) {
      event.preventDefault();
      openExternal(url);
    }
  });
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.once('ready-to-show', () => window.show());
  window.webContents.on('render-process-gone', (_event, details) => {
    console.error('Desktop renderer process exited:', details);
  });

  await window.loadURL(`${baseUrl}/`);
}

app.whenReady().then(async () => {
  const appRoot = app.getAppPath();
  assetServer = createStaticServer({
    root: path.join(appRoot, 'dist'),
    headers: desktopSecurityHeaders(),
    port: DESKTOP_SERVER_PORT,
  });
  await createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow().catch(reportStartupError);
  });
}).catch(reportStartupError);

function reportStartupError(error) {
  console.error('Claude of Tanks desktop startup failed:', error);
  dialog.showErrorBox(
    'Claude of Tanks could not start',
    error instanceof Error ? error.message : String(error),
  );
  app.quit();
}

app.on('before-quit', () => {
  if (assetServer) {
    void assetServer.close().catch((error) => {
      console.error('Desktop asset server shutdown failed:', error);
    });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
