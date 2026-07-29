import { app, BrowserWindow, ipcMain, Menu, safeStorage } from 'electron';
import path from 'node:path';
import net from 'node:net';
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
const bundledFfprobe = path.join(bundledRoot, 'ffmpeg', 'ffmpeg-master-latest-win64-gpl', 'bin', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
const manager = new StreamManager(process.env.FFMPEG_PATH || bundledFfmpeg);
// MediaMTX expects the publishing path inside OBS's Server field.  Splitting
// it into server `/live` and key `relay` lets OBS connect but then makes the
// RTMP session terminate while publishing.
const OBS_SERVER = 'rtmp://127.0.0.1:1935/live/relay';
const INPUT_URL = OBS_SERVER;
const configPath = () => path.join(app.getPath('userData'), 'connections.json');
let lastBitrateSample: { at: number; received: number; sent: number } | undefined;
let smoothedBitrate: { inbound: number; outbound: number } | undefined;

type PersistedConnection = { id:number; name:string; url:string; key:string; enabled:boolean };
type InputTrack = { type?: string; codec?: string; width?: number; height?: number; fps?: number };
type DiagnosticTarget = Pick<PersistedConnection, 'id' | 'name' | 'url' | 'enabled'>;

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
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1440, height: 950, minWidth: 1100, minHeight: 700, backgroundColor: '#101114',
    icon: path.join(app.getAppPath(), 'assets', 'relay.svg'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  if (!app.isPackaged) win.loadURL('http://localhost:5173');
  else win.loadFile(path.join(__dirname, '../dist/index.html'));
}

function startMediaMtx() {
  const executable = path.join(bundledRoot, 'mediamtx', 'mediamtx.exe');
  if (!existsSync(executable)) { console.warn('MediaMTX is missing:', executable); return; }
  const config = path.join(app.getPath('userData'), 'mediamtx.yml');
  writeFileSync(config, 'logLevel: info\nreadTimeout: 30s\nwriteTimeout: 30s\nwriteQueueSize: 4096\nrtmp: true\nrtmpAddress: :1935\napi: true\napiAddress: 127.0.0.1:9997\npaths:\n  live/relay:\n    source: publisher\n');
  mediaMtx = spawn(executable, [config], { windowsHide: true });
  mediaMtx.on('error', (error) => console.error('MediaMTX error', error));
  mediaMtx.on('exit', () => { mediaMtx = undefined; });
}

function sendUpdate(status: string, info?: unknown) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('update:status', { status, info });
}

function sendToRenderer(channel: string, payload: unknown) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
}

async function inputStatus() {
  try {
    const response = await fetch('http://127.0.0.1:9997/v3/paths/list');
    if (!response.ok) throw new Error(`MediaMTX API returned ${response.status}`);
    const payload = await response.json() as { items?: Array<{ name?: string; ready?: boolean; source?: { type?: string }; inboundBytes?: number; outboundBytes?: number; bytesReceived?: number; bytesSent?: number; tracks?: InputTrack[] }> };
    const input = payload.items?.find((item) => item.name === 'live/relay');
    const receiving = Boolean(input?.ready || input?.source?.type === 'rtmp');
    const now = Date.now();
    const received = input?.inboundBytes ?? input?.bytesReceived ?? 0;
    const sent = input?.outboundBytes ?? input?.bytesSent ?? 0;
    const tracks = input?.tracks ?? [];
    const videoTrack = tracks.find((track) => /h26[45]|av1|vp[89]|video/i.test(`${track.codec ?? ''} ${track.type ?? ''}`));
    const audioTrack = tracks.find((track) => /aac|opus|mp3|audio/i.test(`${track.codec ?? ''} ${track.type ?? ''}`));
    let inboundBitrateMbps: number | null = null;
    let outboundBitrateMbps: number | null = null;

    if (receiving && lastBitrateSample) {
      const elapsedSeconds = (now - lastBitrateSample.at) / 1000;
      const receivedDelta = received - lastBitrateSample.received;
      const sentDelta = sent - lastBitrateSample.sent;
      if (elapsedSeconds > 0 && receivedDelta >= 0 && sentDelta >= 0) {
        const inboundInstant = (receivedDelta * 8) / elapsedSeconds / 1_000_000;
        const outboundInstant = (sentDelta * 8) / elapsedSeconds / 1_000_000;
        smoothedBitrate = smoothedBitrate
          ? { inbound: smoothedBitrate.inbound * 0.65 + inboundInstant * 0.35, outbound: smoothedBitrate.outbound * 0.65 + outboundInstant * 0.35 }
          : { inbound: inboundInstant, outbound: outboundInstant };
        inboundBitrateMbps = Number(smoothedBitrate.inbound.toFixed(1));
        outboundBitrateMbps = Number(smoothedBitrate.outbound.toFixed(1));
      }
    }

    lastBitrateSample = receiving ? { at: now, received, sent } : undefined;
    if (!receiving) smoothedBitrate = undefined;
    return {
      server: OBS_SERVER,
      key: '',
      url: INPUT_URL,
      receiving,
      inboundBitrateMbps,
      outboundBitrateMbps,
      video: videoTrack ? { codec: videoTrack.codec ?? videoTrack.type ?? 'Видео', width: videoTrack.width, height: videoTrack.height, fps: videoTrack.fps } : null,
      audio: audioTrack ? { codec: audioTrack.codec ?? audioTrack.type ?? 'Аудио' } : null,
    };
  } catch {
    lastBitrateSample = undefined;
    smoothedBitrate = undefined;
    return { server: OBS_SERVER, key: '', url: INPUT_URL, receiving: false, inboundBitrateMbps: null, outboundBitrateMbps: null, video: null, audio: null };
  }
}

function testRtmpEndpoint(target: DiagnosticTarget) {
  return new Promise<{ id: number; name: string; status: 'ok' | 'error'; message: string }>((resolve) => {
    try {
      const endpoint = new URL(target.url);
      if (!['rtmp:', 'rtmps:'].includes(endpoint.protocol) || !endpoint.hostname) throw new Error('укажите адрес формата rtmp://…');
      const port = Number(endpoint.port || (endpoint.protocol === 'rtmps:' ? 443 : 1935));
      const socket = net.createConnection({ host: endpoint.hostname, port });
      const done = (status: 'ok' | 'error', message: string) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve({ id: target.id, name: target.name, status, message });
      };
      socket.setTimeout(5000);
      socket.once('connect', () => done('ok', `${endpoint.hostname}:${port} доступен`));
      socket.once('timeout', () => done('error', `${endpoint.hostname}:${port} не ответил за 5 секунд`));
      socket.once('error', () => done('error', `Нет соединения с ${endpoint.hostname}:${port}`));
    } catch (error) {
      resolve({ id: target.id, name: target.name, status: 'error', message: error instanceof Error ? error.message : 'Некорректный RTMP-адрес' });
    }
  });
}

function probeInput() {
  return new Promise<{ video: { codec: string; width?: number; height?: number; fps?: number } | null; audio: { codec: string } | null }>((resolve) => {
    const probe = spawn(bundledFfprobe, ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type,width,height,r_frame_rate', '-of', 'json', INPUT_URL], { windowsHide: true });
    let output = '';
    let settled = false;
    const finish = (value: { video: { codec: string; width?: number; height?: number; fps?: number } | null; audio: { codec: string } | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(value);
    };
    const timeout = setTimeout(() => {
      probe.kill();
      finish({ video: null, audio: null });
    }, 5000);
    probe.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    probe.on('error', () => finish({ video: null, audio: null }));
    probe.on('exit', () => {
      try {
        const streams = (JSON.parse(output) as { streams?: Array<{ codec_name?: string; codec_type?: string; width?: number; height?: number; r_frame_rate?: string }> }).streams ?? [];
        const videoStream = streams.find((stream) => stream.codec_type === 'video');
        const audioStream = streams.find((stream) => stream.codec_type === 'audio');
        const [numerator, denominator] = videoStream?.r_frame_rate?.split('/').map(Number) ?? [];
        const fps = numerator && denominator ? Number((numerator / denominator).toFixed(2)) : undefined;
        finish({
          video: videoStream?.codec_name ? { codec: videoStream.codec_name.toUpperCase(), width: videoStream.width, height: videoStream.height, fps } : null,
          audio: audioStream?.codec_name ? { codec: audioStream.codec_name.toUpperCase() } : null,
        });
      } catch {
        finish({ video: null, audio: null });
      }
    });
  });
}

app.whenReady().then(() => {
  startMediaMtx();
  createWindow();
  manager.on('event', (event) => sendToRenderer('stream:event', event));
  ipcMain.handle('stream:start', (_, targets) => { targets.forEach((target: any) => manager.start(target, INPUT_URL)); return true; });
  ipcMain.handle('stream:stop', (_, id) => { id ? manager.stop(id) : manager.stopAll(); return true; });
  ipcMain.handle('stream:input', () => inputStatus());
  ipcMain.handle('stream:diagnose', async (_, targets: DiagnosticTarget[]) => {
    const input = await inputStatus();
    const probe = input.receiving ? await probeInput() : { video: null, audio: null };
    return {
      input: { ...input, video: probe.video ?? input.video, audio: probe.audio ?? input.audio },
      targets: await Promise.all(targets.filter((target) => target.enabled).map(testRtmpEndpoint)),
    };
  });
  ipcMain.handle('app:info', () => ({ version: app.getVersion(), packaged: app.isPackaged }));
  ipcMain.handle('config:load', () => loadConnections());
  ipcMain.handle('config:save', (_, connections) => saveConnections(connections));
  ipcMain.handle('config:clear', () => { try { unlinkSync(configPath()); } catch {} return true; });
  ipcMain.handle('key:encrypt', (_, value: string) => safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(value).toString('base64') : value);
  ipcMain.handle('update:check', async () => {
    if (!app.isPackaged) return { status: 'dev' };
    try { const result = await autoUpdater.checkForUpdates(); return { status: result?.updateInfo.version === app.getVersion() ? 'current' : 'downloading', version: result?.updateInfo.version }; }
    catch (error) { return { status: 'error', message: String(error) }; }
  });
  ipcMain.handle('update:download', async () => { await autoUpdater.downloadUpdate(); return true; });
  ipcMain.handle('update:install', () => autoUpdater.quitAndInstall());

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => sendUpdate('checking'));
  autoUpdater.on('update-available', (info) => sendUpdate('downloading', info));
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
