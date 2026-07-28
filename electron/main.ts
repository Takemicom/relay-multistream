import { app, BrowserWindow, ipcMain, safeStorage } from 'electron';
import path from 'node:path';
import { spawn, ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { autoUpdater } from 'electron-updater';
import { StreamManager } from './stream-manager';

let win: BrowserWindow;
let mediaMtx: ChildProcess | undefined;
const bundledRoot = app.isPackaged
  ? path.join(process.resourcesPath, 'app.asar.unpacked', 'work')
  : path.join(app.getAppPath(), 'work');
const bundledFfmpeg = path.join(bundledRoot, 'ffmpeg', 'ffmpeg-master-latest-win64-gpl', 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const manager = new StreamManager(process.env.FFMPEG_PATH || bundledFfmpeg);
const OBS_SERVER = 'rtmp://127.0.0.1:1935/live';
const OBS_KEY = 'relay';
const INPUT_URL = `${OBS_SERVER}/${OBS_KEY}`;
const configPath = () => path.join(app.getPath('userData'), 'connections.json');

type PersistedConnection = { id:number; name:string; url:string; key:string; enabled:boolean };

function loadConnections() {
  try {
    const saved = JSON.parse(readFileSync(configPath(), 'utf8')) as PersistedConnection[];
    return saved.map((connection) => ({ ...connection, key: safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(connection.key, 'base64')) : connection.key, state: connection.enabled ? 'ready' : 'disabled', uptime: 0 }));
  } catch { return []; }
}

function saveConnections(connections: PersistedConnection[]) {
  const saved = connections.map(({ id, name, url, key, enabled }) => ({ id, name, url, enabled, key: safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(key).toString('base64') : key }));
  writeFileSync(configPath(), JSON.stringify(saved, null, 2), 'utf8');
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 950, minWidth: 1100, minHeight: 700, backgroundColor: '#101114',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  if (!app.isPackaged) win.loadURL('http://localhost:5173');
  else win.loadFile(path.join(__dirname, '../dist/index.html'));
}

function startMediaMtx() {
  const executable = path.join(bundledRoot, 'mediamtx', 'mediamtx.exe');
  if (!existsSync(executable)) { console.warn('MediaMTX is missing:', executable); return; }
  const config = path.join(app.getPath('userData'), 'mediamtx.yml');
  writeFileSync(config, 'logLevel: info\nrtmp: true\nrtmpAddress: :1935\napi: true\napiAddress: 127.0.0.1:9997\npathDefaults:\n  source: publisher\n');
  mediaMtx = spawn(executable, [config], { windowsHide: true });
  mediaMtx.on('error', (error) => console.error('MediaMTX error', error));
  mediaMtx.on('exit', () => { mediaMtx = undefined; });
}

function sendUpdate(status: string, info?: unknown) {
  win?.webContents.send('update:status', { status, info });
}

app.whenReady().then(() => {
  startMediaMtx();
  createWindow();
  manager.on('event', (event) => win?.webContents.send('stream:event', event));
  ipcMain.handle('stream:start', (_, targets, input) => { targets.forEach((target: any) => manager.start(target, input || INPUT_URL)); return true; });
  ipcMain.handle('stream:stop', (_, id) => { id ? manager.stop(id) : manager.stopAll(); return true; });
  ipcMain.handle('stream:input', () => ({ server: OBS_SERVER, key: OBS_KEY, url: INPUT_URL }));
  ipcMain.handle('config:load', () => loadConnections());
  ipcMain.handle('config:save', (_, connections) => saveConnections(connections));
  ipcMain.handle('config:clear', () => { try { unlinkSync(configPath()); } catch {} return true; });
  ipcMain.handle('key:encrypt', (_, value: string) => safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(value).toString('base64') : value);
  ipcMain.handle('update:check', async () => {
    if (!app.isPackaged) return { status: 'dev' };
    try { const result = await autoUpdater.checkForUpdates(); return { status: result?.updateInfo.version === app.getVersion() ? 'current' : 'available', version: result?.updateInfo.version }; }
    catch (error) { return { status: 'error', message: String(error) }; }
  });
  ipcMain.handle('update:download', async () => { await autoUpdater.downloadUpdate(); return true; });
  ipcMain.handle('update:install', () => autoUpdater.quitAndInstall());

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => sendUpdate('checking'));
  autoUpdater.on('update-available', (info) => sendUpdate('available', info));
  autoUpdater.on('update-not-available', () => sendUpdate('current'));
  autoUpdater.on('download-progress', (progress) => sendUpdate('downloading', progress));
  autoUpdater.on('update-downloaded', () => sendUpdate('downloaded'));
  autoUpdater.on('error', (error) => sendUpdate('error', String(error)));
  if (app.isPackaged) setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 4000);
});

app.on('window-all-closed', () => {
  manager.stopAll();
  mediaMtx?.kill();
  if (process.platform !== 'darwin') app.quit();
});
