import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { EventBus } from './event-bus';
import type { ChatAdapter } from './chat-adapter';

type State = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
type TwitchConfig = { clientId: string; token: string; broadcasterId: string };
const userIdValid = (value: unknown): value is string => typeof value === 'string' && /^\d{1,30}$/.test(value);
const textValid = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;

export class TwitchChat extends EventEmitter implements ChatAdapter<TwitchConfig> {
  private state: State = 'disconnected';
  private credentials?: TwitchConfig & { userId: string; scopes: string[] };
  private subscriptions: string[] = [];
  private sessionId = '';
  private viewerSample: { viewers: number | null; live: boolean; at: string } | null = null;
  private viewerLastAttempt = 0;
  private active?: WebSocket;
  private handoff?: WebSocket;
  private timeouts = new Map<WebSocket, NodeJS.Timeout>();
  private keepalives = new Map<WebSocket, number>();
  private reconnectTimer?: NodeJS.Timeout;
  private attempts = 0;
  private generation = 0;
  private desired = false;
  constructor(private readonly bus: EventBus, private readonly makeSocket: (url: string) => WebSocket = url => new WebSocket(url), private readonly request: typeof fetch = fetch) { super(); }
  status() { return this.state; }
  capabilities() { return [...this.subscriptions]; }
  viewers() { return this.viewerSample; }
  private setState(state: State) { this.state = state; this.emit('status', state); }

  async connect(config: TwitchConfig) {
    if (!config || !/^[a-z0-9]{10,100}$/i.test(config.clientId) || !textValid(config.token, 2048) || !userIdValid(config.broadcasterId)) throw new Error('Проверьте параметры Twitch');
    this.disconnect();
    const generation = this.generation;
    this.setState('connecting');
    try {
      const response = await this.request('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${config.token}` }, signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('invalid token');
      const data = await response.json() as { client_id?: string; user_id?: string; scopes?: string[] };
      if (generation !== this.generation) return;
      if (data.client_id !== config.clientId || !userIdValid(data.user_id) || !data.scopes?.includes('user:read:chat')) throw new Error('invalid token scope');
      this.credentials = { ...config, userId: data.user_id, scopes: data.scopes ?? [] };
      this.desired = true;
      this.open('wss://eventsub.wss.twitch.tv/ws', false, generation);
    } catch {
      if (generation === this.generation) this.setState('error');
      throw new Error('Twitch не подтвердил токен или права на чтение чата');
    }
  }

  disconnect() {
    this.desired = false;
    this.generation++;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    for (const timer of this.timeouts.values()) clearTimeout(timer);
    this.timeouts.clear();
    this.keepalives.clear();
    const sockets = [this.active, this.handoff];
    this.active = undefined; this.handoff = undefined;
    for (const socket of sockets) socket?.close();
    this.credentials = undefined;
    this.subscriptions = [];
    this.sessionId = '';
    this.viewerSample = null;
    this.viewerLastAttempt = 0;
    this.attempts = 0;
    this.setState('disconnected');
  }

  private open(url: string, handoff: boolean, generation: number) {
    if (!this.desired || generation !== this.generation) return;
    let socket: WebSocket;
    try { socket = this.makeSocket(url); }
    catch { if (!handoff) this.scheduleReconnect(generation); return; }
    if (handoff) this.handoff = socket; else this.active = socket;
    this.armTimeout(socket, 20);
    socket.addEventListener('message', event => {
      if (!this.desired || generation !== this.generation || (socket !== this.active && socket !== this.handoff) || typeof event.data !== 'string' || event.data.length > 1024 * 1024) return;
      try {
        const packet = JSON.parse(event.data);
        const kind = packet.metadata?.message_type;
        if (kind === 'session_welcome') {
          const session = packet.payload?.session;
          if (!textValid(session?.id, 256)) { socket.close(); return; }
          this.keepalives.set(socket, Math.max(10, Math.min(600, Number(session.keepalive_timeout_seconds) || 20)) + 5);
          this.armTimeout(socket, this.keepalives.get(socket)!);
          if (socket === this.handoff) {
            const previous = this.active; this.active = socket; this.handoff = undefined;
            this.sessionId = session.id;
            if (previous) { this.clearTimeout(previous); previous.close(); }
            this.attempts = 0; this.setState('connected');
          } else {
            this.sessionId = session.id;
            this.subscribe(session.id).then(() => {
              if (generation === this.generation && socket === this.active && this.desired) { this.attempts = 0; this.setState('connected'); }
            }).catch(() => { if (generation === this.generation && socket === this.active) { this.disconnect(); this.setState('error'); } });
          }
        } else {
          this.armTimeout(socket, this.keepalives.get(socket) ?? 25);
          if (kind === 'notification') {
            if (packet.metadata?.subscription_type === 'channel.chat.message') this.handleMessage(packet);
            else this.handleEvent(packet);
          }
          if (kind === 'session_reconnect' && socket === this.active && !this.handoff) {
            const next = new URL(packet.payload?.session?.reconnect_url);
            if (next.protocol === 'wss:' && (next.hostname === 'twitch.tv' || next.hostname.endsWith('.twitch.tv')) && !next.username && !next.password) this.open(next.toString(), true, generation);
          }
          if (kind === 'revocation') {
            const revoked = packet.payload?.subscription?.type;
            if (revoked === 'channel.chat.message') { this.disconnect(); this.setState('error'); }
            else this.subscriptions = this.subscriptions.filter(type => type !== revoked);
          }
        }
      } catch { socket.close(); }
    });
    socket.addEventListener('error', () => socket.close());
    socket.addEventListener('close', () => {
      this.clearTimeout(socket);
      this.keepalives.delete(socket);
      if (!this.desired || generation !== this.generation) return;
      if (socket === this.handoff) { this.handoff = undefined; return; }
      if (socket !== this.active) return;
      this.active = undefined;
      if (this.handoff) { const stale = this.handoff; this.handoff = undefined; this.clearTimeout(stale); stale.close(); }
      this.scheduleReconnect(generation);
    });
  }
  private armTimeout(socket: WebSocket, seconds: number) { this.clearTimeout(socket); this.timeouts.set(socket, setTimeout(() => socket.close(), seconds * 1000)); }
  private clearTimeout(socket: WebSocket) { const timer = this.timeouts.get(socket); if (timer) clearTimeout(timer); this.timeouts.delete(socket); }
  private scheduleReconnect(generation: number) {
    if (!this.desired || this.reconnectTimer) return;
    this.setState('reconnecting');
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = undefined; this.open('wss://eventsub.wss.twitch.tv/ws', false, generation); }, Math.min(++this.attempts * 3000, 30000));
  }
  private async helix(path: string, method: string, body?: unknown) {
    const c = this.credentials;
    if (!c) throw new Error('Twitch не подключён');
    const response = await this.request(`https://api.twitch.tv/helix/${path}`, { method, headers: { 'Client-Id': c.clientId, Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Twitch отклонил запрос (${response.status})`);
    return response.status === 204 ? null : response.json();
  }
  private async subscribe(sessionId: string) {
    const c = this.credentials!;
    this.subscriptions = [];
    const add = async (type: string, version: string, condition: Record<string, string>) => {
      await this.helix('eventsub/subscriptions', 'POST', { type, version, condition, transport: { method: 'websocket', session_id: sessionId } });
      if (this.desired && this.credentials === c && this.sessionId === sessionId) this.subscriptions.push(type);
    };
    await add('channel.chat.message', '1', { broadcaster_user_id: c.broadcasterId, user_id: c.userId });
    const optional: Array<Promise<void>> = [
      add('stream.online', '1', { broadcaster_user_id: c.broadcasterId }),
      add('stream.offline', '1', { broadcaster_user_id: c.broadcasterId }),
      add('channel.raid', '1', { to_broadcaster_user_id: c.broadcasterId }),
    ];
    if (c.scopes.includes('moderator:read:followers')) optional.push(add('channel.follow', '2', { broadcaster_user_id: c.broadcasterId, moderator_user_id: c.userId }));
    if (c.scopes.includes('channel:read:subscriptions') && c.userId === c.broadcasterId) optional.push(add('channel.subscribe', '1', { broadcaster_user_id: c.broadcasterId }));
    await Promise.allSettled(optional);
  }
  private handleMessage(packet: any) {
    const event = packet.payload?.event;
    if (!textValid(event?.message_id, 256) || !textValid(event?.message?.text, 4096)) return;
    const badges = Array.isArray(event.badges) ? event.badges.filter((x: any) => typeof x?.set_id === 'string').map((x: any) => x.set_id).slice(0, 20) : [];
    const emotes = Array.isArray(event.message.fragments) ? event.message.fragments.filter((x: any) => x?.type === 'emote' && typeof x?.emote?.id === 'string' && typeof x?.text === 'string').map((x: any) => ({ id: x.emote.id, text: x.text })).slice(0, 50) : [];
    const fragments = Array.isArray(event.message.fragments) ? event.message.fragments.filter((x: any) => typeof x?.text === 'string').map((x: any) => ({ text: x.text, ...(x.type === 'emote' && typeof x.emote?.id === 'string' ? { emoteId: x.emote.id } : {}) })).slice(0, 100) : [];
    this.bus.publish({ id: event.message_id, source: 'Twitch', kind: 'chat', at: typeof packet.metadata?.message_timestamp === 'string' ? packet.metadata.message_timestamp : new Date().toISOString(), text: event.message.text, userName: typeof event.chatter_user_name === 'string' ? event.chatter_user_name : '', userId: typeof event.chatter_user_id === 'string' ? event.chatter_user_id : '', badges, emotes, fragments });
  }
  private handleEvent(packet: any) {
    const type = packet.metadata?.subscription_type;
    const event = packet.payload?.event;
    const id = packet.metadata?.message_id;
    if (!event || !textValid(id, 256)) return;
    const names: Record<string, { kind: 'follow' | 'subscription' | 'raid' | 'stream'; text: string }> = {
      'channel.follow': { kind: 'follow', text: 'Новый подписчик' },
      'channel.subscribe': { kind: 'subscription', text: 'Платная подписка' },
      'channel.raid': { kind: 'raid', text: 'Рейд' },
      'stream.online': { kind: 'stream', text: 'Трансляция Twitch началась' },
      'stream.offline': { kind: 'stream', text: 'Трансляция Twitch завершилась' },
    };
    const definition = names[type];
    if (!definition || !this.subscriptions.includes(type)) return;
    const name = typeof event.user_name === 'string' ? event.user_name : typeof event.from_broadcaster_user_name === 'string' ? event.from_broadcaster_user_name : '';
    this.bus.publish({ id, source: 'Twitch', kind: definition.kind, at: typeof packet.metadata?.message_timestamp === 'string' ? packet.metadata.message_timestamp : new Date().toISOString(), text: definition.text, userName: name });
  }
  async refreshViewers() {
    const c = this.credentials;
    if (!c || this.state !== 'connected') return null;
    if (Date.now() - this.viewerLastAttempt < 30000) return this.viewerSample;
    this.viewerLastAttempt = Date.now();
    try {
      const result = await this.helix(`streams?${new URLSearchParams({ user_id: c.broadcasterId })}`, 'GET') as { data?: { viewer_count?: number }[] };
      if (this.credentials !== c) return null;
      if (!Array.isArray(result?.data)) throw new Error('invalid response');
      const stream = result.data[0];
      if (stream && (!Number.isSafeInteger(stream.viewer_count) || Number(stream.viewer_count) < 0)) throw new Error('invalid count');
      this.viewerSample = { live: Boolean(stream), viewers: stream ? Number(stream.viewer_count) : null, at: new Date().toISOString() };
      return this.viewerSample;
    } catch { if (this.credentials === c) this.viewerSample = null; return null; }
  }
  async send(text: string, replyId?: string) {
    if (typeof text !== 'string' || !textValid(text, 500) || !text.trim() || (replyId !== undefined && !textValid(replyId, 256))) throw new Error('Некорректное сообщение');
    const c = this.credentials;
    if (!c || this.state !== 'connected') throw new Error('Twitch не подключён');
    const result = await this.helix('chat/messages', 'POST', { broadcaster_id: c.broadcasterId, sender_id: c.userId, message: text, ...(replyId ? { reply_parent_message_id: replyId } : {}) }) as { data?: { is_sent?: boolean }[] };
    if (result?.data?.[0]?.is_sent !== true) throw new Error('Twitch не подтвердил отправку');
    return true;
  }
  async moderate(action: 'delete' | 'timeout' | 'ban', messageId: string, userId: string, duration?: number) {
    const c = this.credentials;
    if (!c || this.state !== 'connected' || !textValid(messageId, 256) || !userIdValid(userId)) throw new Error('Некорректные данные модерации');
    const query = new URLSearchParams({ broadcaster_id: c.broadcasterId, moderator_id: c.userId });
    if (action === 'delete') { query.set('message_id', messageId); await this.helix(`moderation/chat?${query}`, 'DELETE'); }
    else {
      if (action !== 'ban' && (action !== 'timeout' || !Number.isInteger(duration) || duration! < 1 || duration! > 1209600)) throw new Error('Некорректный срок блокировки');
      const result = await this.helix(`moderation/bans?${query}`, 'POST', { data: { user_id: userId, ...(action === 'timeout' ? { duration } : {}) } }) as { data?: { user_id?: string; broadcaster_id?: string }[] };
      if (result?.data?.[0]?.user_id !== userId || result.data[0].broadcaster_id !== c.broadcasterId) throw new Error('Twitch не подтвердил блокировку');
    }
    this.bus.publish({ id: `mod-${randomUUID()}`, source: 'Relay', kind: 'moderation', at: new Date().toISOString(), text: `${action}: ${userId}` });
    return true;
  }
}
