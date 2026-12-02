import { app, BrowserWindow, ipcMain, Menu, safeStorage, Notification } from 'electron';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { autoUpdater } from 'electron-updater';
import { StreamManager } from './stream-manager';
import { loadConfig, saveConfig, listBackups, restoreBackup } from './config-store';
import { ObsClient } from './obs-client';
import { EventBus } from './event-bus';
import { TwitchChat } from './twitch-chat';
import { ControlApi } from './control-api';
import { Automation } from './automation';
import { Statistics } from './statistics';
import { MediaSupervisor } from './media-supervisor';
import { ModerationApprovals } from './moderation-approvals';
import { YouTubeChat } from './youtube-chat';
import { ChatFilter } from './chat-filter';
import { ModerationLog } from './moderation-log';
import { DonationAlerts } from './donation-alerts';
import { randomUUID } from 'node:crypto';

let win: BrowserWindow;
let mediaMtx: MediaSupervisor | undefined;
const bundledRoot = app.isPackaged
  ? path.join(process.resourcesPath, 'app.asar.unpacked', 'work')
  : path.join(app.getAppPath(), 'work');
const bundledFfmpeg = path.join(bundledRoot, 'ffmpeg', 'ffmpeg-master-latest-win64-gpl', 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const bundledFfprobe = path.join(bundledRoot, 'ffmpeg', 'ffmpeg-master-latest-win64-gpl', 'bin', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
const manager = new StreamManager(process.env.FFMPEG_PATH || bundledFfmpeg);
const obs = new ObsClient();
const events = new EventBus();
const twitch = new TwitchChat(events);
const youtube = new YouTubeChat(events);
const donationAlerts = new DonationAlerts(events);
let moderationLog: ModerationLog | undefined;
async function moderateWithAudit(platform: 'Twitch' | 'YouTube', action: 'delete' | 'timeout' | 'ban', messageId: string, userId: string, duration?: number) {
  if (!['delete', 'timeout', 'ban'].includes(action) || (action === 'timeout' && (!Number.isInteger(duration) || duration! < 1 || duration! > 1209600)) || (action !== 'timeout' && duration !== undefined)) throw new Error('Некорректная модерация');
  if (!moderationLog || !events.list().some(event => event.kind === 'chat' && event.source === platform && event.id === messageId && event.userId === userId)) throw new Error('Сообщение или журнал недоступны');
  const entry = moderationLog.begin(platform, action, messageId, userId);
  let confirmed = false;
  try { confirmed = await (platform === 'Twitch' ? twitch : youtube).moderate(action, messageId, userId, duration); return confirmed; }
  finally {
    try { moderationLog.finish(entry, confirmed ? 'confirmed' : 'failed'); }
    catch { sendToRenderer('audit:error', 'Не удалось записать результат модерации'); }
  }
}
const moderationApprovals = new ModerationApprovals(events, item => sendToRenderer('moderation:approval', item), moderateWithAudit);
const streamStates = new Map<number, string>();
let automation: Automation | undefined;
let statistics: Statistics | undefined;
let chatFilter: ChatFilter | undefined;
let wasReceiving: boolean | undefined;
let configFrozen = false;
const api = new ControlApi({
  events,
  status: () => ({ obs: obs.status(), twitch: twitch.status(), youtube: youtube.status(), donationAlerts: donationAlerts.status(), outputs: [...streamStates].map(([id, state]) => ({ id, state })), relayMemoryBytes: process.memoryUsage().rss, relayUptimeSeconds: process.uptime() }),
  obsStatus: () => obs.status(),
  obsSummary: async () => {
    const [scenes, stream, record, stats] = await Promise.all([obs.request('GetSceneList'), obs.request('GetStreamStatus'), obs.request('GetRecordStatus'), obs.request('GetStats')]);
    return { scenes, stream, record, stats };
  },
  platforms: () => loadConnections().map(({ id, name, enabled }) => ({ id, name, enabled, state: streamStates.get(id) ?? (enabled ? 'ready' : 'disabled') })),
  statistics: async () => statistics ? { ...statistics.snapshot(), twitchViewers: await twitch.refreshViewers(), youtubeViewers: await youtube.refreshViewers() } : null,
  automation: () => automation?.list() ?? [],
  approval: id => moderationApprovals.status(id),
  moderationLog: () => moderationLog?.list() ?? [],
  command: async command => {
    if (command.type === 'obs' && typeof command.requestType === 'string' && command.data && typeof command.data === 'object' && !Array.isArray(command.data) && Object.keys(command).every(key => ['type', 'requestType', 'data'].includes(key))) {
      return { confirmed: true, response: await obs.request(command.requestType, command.data as Record<string, unknown>) };
    }
    if (command.type === 'twitch.send' && typeof command.message === 'string' && (command.replyId === undefined || typeof command.replyId === 'string') && Object.keys(command).every(key => ['type', 'message', 'replyId'].includes(key))) {
      await twitch.send(command.message, command.replyId as string | undefined);
      return { confirmed: true };
    }
    if (command.type === 'youtube.send' && typeof command.message === 'string' && Object.keys(command).every(key => ['type', 'message'].includes(key))) { await youtube.send(command.message); return { confirmed: true }; }
    if (command.type === 'automation.save' && Array.isArray(command.rules) && Object.keys(command).every(key => ['type', 'rules'].includes(key)) && automation) {
      automation.save(command.rules);
      return { confirmed: true };
    }
    if (command.type === 'moderation.propose') return moderationApprovals.propose(command);
    if ((command.type === 'stream.start' || command.type === 'stream.stop') && Number.isSafeInteger(command.id) && Object.keys(command).every(key => ['type', 'id'].includes(key))) {
      if (configFrozen) throw new Error('Настройки восстанавливаются');
      const id = Number(command.id);
      const target = loadConnections().find(item => item.id === id);
      if (!target) throw new Error('Площадка не найдена');
      if (command.type === 'stream.stop') {
        manager.stop(id);
        const deadline = Date.now() + 10000;
        while (manager.hasProcess(id) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
        return { confirmed: !manager.hasProcess(id), state: manager.hasProcess(id) ? 'unknown' : 'stopped' };
      }
      if (!target.enabled || !(await inputStatus()).receiving) throw new Error('Вход или площадка недоступны');
      if (manager.hasProcess(id) && streamStates.get(id) === 'live') return { confirmed: true, state: 'live' };
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { manager.off('event', listener); reject(new Error('Нет подтверждения FFmpeg')); }, 35000);
        const listener = (event: { id: number; state: string }) => {
          if (event.id !== id || !['live', 'error'].includes(event.state)) return;
          clearTimeout(timer); manager.off('event', listener);
          if (event.state === 'live') resolve({ confirmed: true, state: 'live' }); else reject(new Error('FFmpeg сообщил об ошибке'));
        };
        manager.on('event', listener);
        manager.start(target, INPUT_URL);
      });
    }
    throw new Error('Недопустимая команда');
  },
});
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
  return loadConfig(configPath(), safeStorage).map((connection) => ({ ...connection, state: connection.enabled ? 'ready' : 'disabled', uptime: 0 }));
}

function saveConnections(connections: PersistedConnection[]) {
  saveConfig(configPath(), connections, safeStorage);
}

function createWindow() {
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1440, height: 950, minWidth: 1100, minHeight: 700, backgroundColor: '#101114',
    icon: path.join(app.getAppPath(), 'assets', 'relay.svg'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  if (!app.isPackaged) win.loadURL('http://localhost:5173');
  else win.loadFile(path.join(__dirname, '../dist/index.html'));
}

function startMediaMtx() {
  const executable = path.join(bundledRoot, 'mediamtx', 'mediamtx.exe');
  if (!existsSync(executable)) { events.publish({ id: randomUUID(), source: 'Relay', kind: 'error', at: new Date().toISOString(), text: 'MediaMTX не найден' }); return; }
  const config = path.join(app.getPath('userData'), 'mediamtx.yml');
  writeFileSync(config, 'logLevel: info\nreadTimeout: 30s\nwriteTimeout: 30s\nwriteQueueSize: 4096\nrtmp: true\nrtmpAddress: :1935\napi: true\napiAddress: 127.0.0.1:9997\npaths:\n  live/relay:\n    source: publisher\n');
  mediaMtx = new MediaSupervisor(executable, config);
  mediaMtx.on('status', (status: string) => { if (status === 'error') events.publish({ id: randomUUID(), source: 'Relay', kind: 'error', at: new Date().toISOString(), text: 'MediaMTX остановлен; будет предпринята попытка восстановления' }); });
  mediaMtx.start();
}

function sendUpdate(status: string, info?: unknown) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('update:status', { status, info });
}

function sendToRenderer(channel: string, payload: unknown) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
}

async function inputStatus() {
  try {
    const response = await fetch('http://127.0.0.1:9997/v3/paths/list', { signal: AbortSignal.timeout(2000) });
    if (!response.ok) throw new Error(`MediaMTX API returned ${response.status}`);
    const payload = await response.json() as { items?: Array<{ name?: string; ready?: boolean; source?: { type?: string }; inboundBytes?: number; outboundBytes?: number; bytesReceived?: number; bytesSent?: number; tracks?: InputTrack[] }> };
    const input = payload.items?.find((item) => item.name === 'live/relay');
    const receiving = Boolean(input?.ready || input?.source?.type === 'rtmp');
    if (wasReceiving !== receiving) {
      if (receiving || wasReceiving === true) events.publish({ id: randomUUID(), source: 'Relay', kind: 'stream', at: new Date().toISOString(), text: receiving ? 'Входящий поток подключён' : 'Входящий поток отключён' });
      wasReceiving = receiving;
    }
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
    if (wasReceiving === true) events.publish({ id: randomUUID(), source: 'Relay', kind: 'error', at: new Date().toISOString(), text: 'Состояние входящего потока неизвестно: MediaMTX недоступен' });
    wasReceiving = undefined;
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
  automation = new Automation(path.join(app.getPath('userData'), 'relay-automation.json'), async rule => {
    if (rule.action === 'notify') {
      if (!Notification.isSupported()) throw new Error('Уведомления недоступны');
      new Notification({ title: 'Relay Multistream', body: rule.value, silent: !rule.sound }).show();
    } else await obs.request('SetCurrentProgramScene', { sceneName: rule.value });
  }, () => sendToRenderer('automation:error', 'Сценарий не выполнен'));
  statistics = new Statistics(path.join(app.getPath('userData'), 'relay-statistics.json'));
  moderationLog = new ModerationLog(path.join(app.getPath('userData'), 'relay-moderation.jsonl'));
  chatFilter = new ChatFilter(path.join(app.getPath('userData'), 'relay-chat-filter.json'));
  events.setFilter(event => chatFilter?.classify(event) ?? []);
  createWindow();
  manager.on('event', (event) => {
    statistics?.onStream(event);
    sendToRenderer('stream:event', event);
    sendToRenderer('stream:activity', manager.activeIds());
    if (streamStates.get(event.id) !== event.state) {
      streamStates.set(event.id, event.state);
      events.publish({ id: randomUUID(), source: 'Relay', kind: event.state === 'error' ? 'error' : 'connection', at: new Date().toISOString(), text: `Площадка ${event.id}: ${event.state}${event.message ? ` — ${event.message}` : ''}` });
    }
  });
  obs.on('status', (state) => sendToRenderer('obs:status', state));
  twitch.on('status', (state) => sendToRenderer('twitch:status', state));
  youtube.on('status', (state) => sendToRenderer('youtube:status', state));
  donationAlerts.on('status', (state) => sendToRenderer('donation:status', state));
  events.on('event', (event) => { statistics?.onEvent(event); automation?.trigger(event); sendToRenderer('relay:event', event); });
  startMediaMtx();
  ipcMain.handle('stream:start', (_, targets) => { targets.forEach((target: any) => manager.start(target, INPUT_URL)); return true; });
  ipcMain.handle('stream:stop', (_, id) => { id ? manager.stop(id) : manager.stopAll(); return true; });
  ipcMain.handle('stream:input', () => inputStatus());
  ipcMain.handle('stream:activity', () => manager.activeIds());
  ipcMain.handle('stream:diagnose', async (_, targets: DiagnosticTarget[]) => {
    const input = await inputStatus();
    const probe = input.receiving ? await probeInput() : { video: null, audio: null };
    return {
      input: { ...input, video: probe.video ?? input.video, audio: probe.audio ?? input.audio },
      targets: await Promise.all(targets.filter((target) => target.enabled).map(testRtmpEndpoint)),
    };
  });
  ipcMain.handle('app:info', () => ({ version: app.getVersion(), packaged: app.isPackaged }));
  ipcMain.handle('obs:connect', (_, url: string, password: string) => { obs.connect(url, password); return obs.status(); });
  ipcMain.handle('obs:disconnect', () => { obs.disconnect(); return obs.status(); });
  ipcMain.handle('obs:status', () => obs.status());
  ipcMain.handle('obs:request', (_, type: string, data: Record<string, unknown>) => obs.request(type, data));
  ipcMain.handle('chat:list', () => events.list());
  ipcMain.handle('twitch:status', () => twitch.status());
  ipcMain.handle('twitch:capabilities', () => twitch.capabilities());
  ipcMain.handle('twitch:viewers', () => twitch.refreshViewers());
  ipcMain.handle('twitch:connect', (_, config) => twitch.connect(config));
  ipcMain.handle('twitch:disconnect', () => twitch.disconnect());
  ipcMain.handle('twitch:send', (_, text: string, replyId?: string) => twitch.send(text, replyId));
  ipcMain.handle('twitch:moderate', (_, action: 'delete' | 'timeout' | 'ban', messageId: string, userId: string, duration?: number) => moderateWithAudit('Twitch', action, messageId, userId, duration));
  ipcMain.handle('youtube:status', () => youtube.status());
  ipcMain.handle('youtube:viewers', () => youtube.refreshViewers());
  ipcMain.handle('youtube:connect', (_, config) => youtube.connect(config));
  ipcMain.handle('youtube:disconnect', () => youtube.disconnect());
  ipcMain.handle('youtube:send', (_, text: string) => youtube.send(text));
  ipcMain.handle('youtube:moderate', (_, action: 'delete' | 'timeout' | 'ban', messageId: string, userId: string, duration?: number) => moderateWithAudit('YouTube', action, messageId, userId, duration));
  ipcMain.handle('donation:status', () => donationAlerts.status());
  ipcMain.handle('donation:connect', (_, token: string) => donationAlerts.connect(token));
  ipcMain.handle('donation:disconnect', () => donationAlerts.disconnect());
  ipcMain.handle('moderation:log', () => moderationLog?.list() ?? []);
  ipcMain.handle('api:status', () => api.status());
  ipcMain.handle('api:documentation', () => readFileSync(path.join(app.getAppPath(), 'API.md'), 'utf8'));
  ipcMain.handle('api:start', () => api.start());
  ipcMain.handle('api:stop', () => { api.stop(); return api.status(); });
  ipcMain.handle('automation:list', () => automation?.list() ?? []);
  ipcMain.handle('automation:save', (_, rules) => { if (!automation) throw new Error('Сценарии недоступны'); automation.save(rules); return automation.list(); });
  ipcMain.handle('stats:snapshot', () => statistics?.snapshot() ?? null);
  ipcMain.handle('filter:get', () => chatFilter?.get() ?? { words: [], spam: false });
  ipcMain.handle('filter:save', (_, config) => { if (!chatFilter) throw new Error('Фильтр недоступен'); chatFilter.save(config); return chatFilter.get(); });
  ipcMain.handle('moderation:decide', (_, id: string, approved: boolean) => moderationApprovals.decide(id, approved));
  ipcMain.handle('config:load', () => { const connections = loadConnections(); configFrozen = false; return connections; });
  ipcMain.handle('config:save', (_, connections) => { if (configFrozen) throw new Error('Настройки восстанавливаются'); saveConnections(connections); });
  ipcMain.handle('config:backups', () => listBackups(configPath()));
  ipcMain.handle('config:restore', (_, name: string) => {
    if (manager.activeIds().length) throw new Error('Остановите выходные потоки перед восстановлением');
    configFrozen = true;
    try { restoreBackup(configPath(), name, safeStorage); setImmediate(() => { if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.reload(); }); }
    catch (error) { configFrozen = false; throw error; }
  });
  ipcMain.handle('config:clear', () => { try { unlinkSync(configPath()); } catch {} return true; });
  ipcMain.handle('key:encrypt', (_, value: string) => { if (!safeStorage.isEncryptionAvailable()) throw new Error('Системное шифрование недоступно'); return safeStorage.encryptString(value).toString('base64'); });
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
  api.stop();
  twitch.disconnect();
  youtube.disconnect();
  donationAlerts.disconnect();
  obs.disconnect();
  manager.stopAll();
  mediaMtx?.stop();
  if (process.platform !== 'darwin') app.quit();
});
