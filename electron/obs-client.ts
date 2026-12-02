import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

type ObsState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
const readable = new Set(['GetVersion', 'GetStats', 'GetSceneList', 'GetStreamStatus', 'GetRecordStatus', 'GetInputList']);
const noArgs = new Set([...readable, 'StartStream', 'StopStream', 'StartRecord', 'StopRecord']);
const validName = (x: unknown) => typeof x === 'string' && x.length > 0 && x.length <= 256;

function validateRequest(type: string, data: Record<string, unknown>): boolean {
  const keys = Object.keys(data).sort().join(',');
  if (noArgs.has(type)) return keys === '';
  if (type === 'SetCurrentProgramScene' || type === 'GetSceneItemList') return keys === 'sceneName' && validName(data.sceneName);
  if (type === 'GetInputMute' || type === 'GetInputVolume') return keys === 'inputName' && validName(data.inputName);
  if (type === 'SetInputMute') return keys === 'inputMuted,inputName' && validName(data.inputName) && typeof data.inputMuted === 'boolean';
  if (type === 'SetInputVolume') return keys === 'inputName,inputVolumeMul' && validName(data.inputName) && typeof data.inputVolumeMul === 'number' && Number.isFinite(data.inputVolumeMul) && data.inputVolumeMul >= 0 && data.inputVolumeMul <= 20;
  if (type === 'SetSceneItemEnabled') return keys === 'sceneItemEnabled,sceneItemId,sceneName' && validName(data.sceneName) && Number.isSafeInteger(data.sceneItemId) && Number(data.sceneItemId) >= 0 && typeof data.sceneItemEnabled === 'boolean';
  return false;
}

export class ObsClient extends EventEmitter {
  private socket?: WebSocket;
  private state: ObsState = 'disconnected';
  private pending = new Map<string, Pending>();
  private reconnectTimer?: NodeJS.Timeout;
  private handshakeTimer?: NodeJS.Timeout;
  private desired = false;
  private url = '';
  private password = '';
  private attempts = 0;
  constructor(private readonly createSocket: (url: string) => WebSocket = url => new WebSocket(url)) { super(); }

  status(): ObsState { return this.state; }
  private setState(state: ObsState) { this.state = state; this.emit('status', state); }

  connect(rawUrl: string, password: string) {
    const url = new URL(rawUrl);
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw new Error('Некорректный адрес OBS');
    if (typeof password !== 'string' || password.length > 1024) throw new Error('Некорректный пароль OBS');
    if (url.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Для удалённого OBS требуется защищённое соединение wss');
    this.disconnect();
    this.url = url.toString();
    this.password = password;
    this.desired = true;
    this.attempts = 0;
    this.open();
  }

  disconnect() {
    this.desired = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.reconnectTimer = undefined;
    this.handshakeTimer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.rejectPending();
    this.password = '';
    this.setState('disconnected');
  }

  private open() {
    if (!this.desired) return;
    this.setState(this.attempts ? 'reconnecting' : 'connecting');
    let socket: WebSocket;
    try { socket = this.createSocket(this.url); }
    catch { this.scheduleReconnect(); return; }
    this.socket = socket;
    this.handshakeTimer = setTimeout(() => { if (this.socket === socket && this.state !== 'connected') socket.close(); }, 10000);
    socket.addEventListener('message', event => {
      if (this.socket !== socket || typeof event.data !== 'string' || event.data.length > 1024 * 1024) return;
      try {
        const message = JSON.parse(event.data);
        if (message.op === 0) {
          const auth = message.d?.authentication;
          let authentication: string | undefined;
          if (auth) {
            if (typeof auth.salt !== 'string' || typeof auth.challenge !== 'string') { socket.close(); return; }
            const hash = (s: string) => createHash('sha256').update(s).digest('base64');
            authentication = hash(hash(this.password + auth.salt) + auth.challenge);
          }
          socket.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, ...(authentication ? { authentication } : {}) } }));
        } else if (message.op === 2) {
          if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
          this.handshakeTimer = undefined;
          this.attempts = 0;
          this.setState('connected');
        } else if (message.op === 7) {
          const pending = this.pending.get(message.d?.requestId);
          if (!pending) return;
          this.pending.delete(message.d.requestId);
          clearTimeout(pending.timer);
          if (message.d.requestStatus?.result === true) pending.resolve(message.d.responseData ?? {});
          else pending.reject(new Error(`OBS отклонил запрос (код ${Number(message.d.requestStatus?.code) || 0})`));
        }
      } catch { socket.close(); }
    });
    socket.addEventListener('error', () => { if (this.socket === socket) socket.close(); });
    socket.addEventListener('close', event => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
      this.rejectPending();
      if ([4009, 4010, 4011, 4012].includes(event.code)) { this.desired = false; this.password = ''; this.setState('error'); return; }
      if (this.desired) this.scheduleReconnect(); else this.setState('disconnected');
    });
  }

  private scheduleReconnect() {
    if (!this.desired || this.reconnectTimer) return;
    this.setState('reconnecting');
    const delay = Math.min(++this.attempts * 3000, 30000);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = undefined; this.open(); }, delay);
  }
  private rejectPending() {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('OBS отключён')); }
    this.pending.clear();
  }

  request(type: string, data: Record<string, unknown> = {}): Promise<unknown> {
    if (!validateRequest(type, data)) return Promise.reject(new Error('Недопустимый запрос OBS'));
    if (this.state !== 'connected' || !this.socket || this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('OBS не подключён'));
    if (this.pending.size >= 64) return Promise.reject(new Error('Слишком много запросов к OBS'));
    const socket = this.socket;
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('OBS не ответил вовремя')); }, 10000);
      this.pending.set(id, { resolve, reject, timer });
      try { socket.send(JSON.stringify({ op: 6, d: { requestType: type, requestId: id, requestData: data } })); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(new Error('Не удалось отправить запрос OBS')); }
    });
  }
}
