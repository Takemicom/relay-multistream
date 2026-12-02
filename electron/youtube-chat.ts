import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { ChatAdapter, ChatConnectionState } from './chat-adapter';
import { EventBus } from './event-bus';

type Config = { token: string; liveChatId?: string; videoId?: string };
type ResolvedConfig = { token: string; liveChatId: string; videoId?: string };
export class YouTubeChat extends EventEmitter implements ChatAdapter<Config> {
  private state: ChatConnectionState = 'disconnected';
  private config?: ResolvedConfig;
  private nextPage?: string;
  private timer?: NodeJS.Timeout;
  private generation = 0;
  private attempts = 0;
  private viewerSample: { viewers: number; at: string } | null = null;
  private viewerLastAttempt = 0;
  constructor(private readonly bus: EventBus, private readonly request: typeof fetch = fetch) { super(); }
  status() { return this.state; }
  private setState(state: ChatConnectionState) { this.state = state; this.emit('status', state); }
  async connect(config: Config) {
    if (!config || typeof config.token !== 'string' || !config.token || config.token.length > 4096 || (config.liveChatId !== undefined && (typeof config.liveChatId !== 'string' || config.liveChatId.length > 512)) || (config.videoId !== undefined && (typeof config.videoId !== 'string' || (config.videoId !== '' && !/^[A-Za-z0-9_-]{1,64}$/.test(config.videoId)))) || (!config.liveChatId && !config.videoId)) throw new Error('Некорректные параметры YouTube');
    this.disconnect(); this.config = { token: config.token, liveChatId: config.liveChatId ?? '', videoId: config.videoId || undefined }; const generation = this.generation;
    this.setState('connecting');
    if (!this.config.liveChatId && this.config.videoId) {
      try {
        const result = await this.api(`videos?${new URLSearchParams({ part: 'liveStreamingDetails', id: this.config.videoId })}`, 'GET') as { items?: { liveStreamingDetails?: { activeLiveChatId?: string } }[] };
        if (generation !== this.generation || !this.config) return;
        const id = result.items?.[0]?.liveStreamingDetails?.activeLiveChatId;
        if (typeof id !== 'string' || !id || id.length > 512) throw new Error('chat unavailable');
        this.config.liveChatId = id;
      } catch { if (generation === this.generation) { this.disconnect(); this.setState('error'); } throw new Error('YouTube не подтвердил идентификатор чата'); }
    }
    await this.poll(generation);
  }
  disconnect() {
    this.generation++; if (this.timer) clearTimeout(this.timer); this.timer = undefined;
    this.config = undefined; this.nextPage = undefined; this.attempts = 0; this.setState('disconnected');
    this.viewerSample = null; this.viewerLastAttempt = 0;
  }
  private async api(path: string, method: string, body?: unknown) {
    const config = this.config; if (!config) throw new Error('YouTube не подключён');
    const response = await this.request(`https://www.googleapis.com/youtube/v3/${path}`, { method, headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
    if (!response.ok) { const error = new Error('YouTube отклонил запрос') as Error & { status?: number }; error.status = response.status; throw error; }
    return response.status === 204 ? null : response.json();
  }
  private async poll(generation: number) {
    const config = this.config; if (!config || generation !== this.generation) return;
    const query = new URLSearchParams({ liveChatId: config.liveChatId, part: 'snippet,authorDetails', maxResults: '200', profileImageSize: '32' });
    if (this.nextPage) query.set('pageToken', this.nextPage);
    try {
      const data = await this.api(`liveChat/messages?${query}`, 'GET') as { items?: any[]; nextPageToken?: string; pollingIntervalMillis?: number; offlineAt?: string };
      if (generation !== this.generation || config !== this.config) return;
      if (!Array.isArray(data?.items)) throw new Error('invalid response');
      for (const item of data.items.slice(0, 2000)) this.publish(item);
      if (typeof data.nextPageToken === 'string' && data.nextPageToken.length <= 2048) this.nextPage = data.nextPageToken;
      this.attempts = 0;
      if (data.offlineAt) { this.disconnect(); return; }
      this.setState('connected');
      const interval = Number.isFinite(data.pollingIntervalMillis) ? Math.max(5000, Number(data.pollingIntervalMillis)) : 10000;
      this.timer = setTimeout(() => { this.timer = undefined; void this.poll(generation).catch(() => {}); }, Math.min(interval, 2147483647));
    } catch (error) {
      if (generation !== this.generation) return;
      if ([400, 401, 403, 404].includes((error as { status?: number }).status ?? 0)) { this.disconnect(); this.setState('error'); throw new Error('YouTube не подтвердил доступ к чату'); }
      this.setState('reconnecting');
      this.timer = setTimeout(() => { this.timer = undefined; void this.poll(generation).catch(() => {}); }, Math.min(++this.attempts * 5000, 60000));
    }
  }
  private publish(item: any) {
    const snippet = item?.snippet, author = item?.authorDetails;
    if (typeof item?.id !== 'string' || !item.id || item.id.length > 256 || !snippet) return;
    const text = typeof snippet.displayMessage === 'string' ? snippet.displayMessage.slice(0, 4096) : '';
    const base = { source: 'YouTube', at: typeof snippet.publishedAt === 'string' ? snippet.publishedAt : new Date().toISOString(), userName: typeof author?.displayName === 'string' ? author.displayName : '', userId: typeof author?.channelId === 'string' ? author.channelId : '', avatar: typeof author?.profileImageUrl === 'string' ? author.profileImageUrl : '', badges: [author?.isChatOwner ? 'owner' : '', author?.isChatModerator ? 'moderator' : '', author?.isChatSponsor ? 'member' : ''].filter(Boolean) };
    if (text) this.bus.publish({ ...base, id: item.id, kind: 'chat', text });
    if (['superChatEvent', 'superStickerEvent', 'giftEvent'].includes(snippet.type)) this.bus.publish({ ...base, id: `${item.id}:donation`, kind: 'donation', text: text || 'Платное событие YouTube' });
    if (['newSponsorEvent', 'memberMilestoneChatEvent', 'membershipGiftingEvent'].includes(snippet.type)) this.bus.publish({ ...base, id: `${item.id}:subscription`, kind: 'subscription', text: text || 'Подписка YouTube' });
  }
  async send(text: string, replyId?: string) {
    if (replyId) throw new Error('Ответ на конкретное сообщение YouTube не поддерживается');
    if (typeof text !== 'string' || !text.trim() || text.length > 200 || !this.config || this.state !== 'connected') throw new Error('Некорректное сообщение');
    const result = await this.api('liveChat/messages?part=snippet', 'POST', { snippet: { liveChatId: this.config.liveChatId, type: 'textMessageEvent', textMessageDetails: { messageText: text } } }) as { id?: string };
    if (!result?.id) throw new Error('YouTube не подтвердил отправку');
    return true;
  }
  async refreshViewers() {
    const config = this.config;
    if (!config?.videoId || this.state !== 'connected') return null;
    if (Date.now() - this.viewerLastAttempt < 30000) return this.viewerSample;
    this.viewerLastAttempt = Date.now();
    try {
      const result = await this.api(`videos?${new URLSearchParams({ part: 'liveStreamingDetails', id: config.videoId })}`, 'GET') as { items?: { liveStreamingDetails?: { concurrentViewers?: string } }[] };
      if (this.config !== config) return null;
      const value = result.items?.[0]?.liveStreamingDetails?.concurrentViewers;
      if (typeof value !== 'string' || !/^\d{1,15}$/.test(value) || !Number.isSafeInteger(Number(value))) { this.viewerSample = null; return null; }
      this.viewerSample = { viewers: Number(value), at: new Date().toISOString() };
      return this.viewerSample;
    } catch { if (this.config === config) this.viewerSample = null; return null; }
  }
  async moderate(action: 'delete' | 'timeout' | 'ban', messageId: string, userId: string, duration?: number) {
    if (!this.config || this.state !== 'connected' || typeof messageId !== 'string' || !messageId || messageId.length > 256 || typeof userId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(userId)) throw new Error('Некорректные данные модерации');
    if (action === 'delete') await this.api(`liveChat/messages?${new URLSearchParams({ id: messageId })}`, 'DELETE');
    else {
      if (action !== 'ban' && (action !== 'timeout' || !Number.isInteger(duration) || duration! < 1 || duration! > 1209600)) throw new Error('Некорректный срок');
      const result = await this.api('liveChat/bans?part=snippet', 'POST', { snippet: { liveChatId: this.config.liveChatId, type: action === 'ban' ? 'permanent' : 'temporary', ...(action === 'timeout' ? { banDurationSeconds: duration } : {}), bannedUserDetails: { channelId: userId } } }) as { id?: string };
      if (!result?.id) throw new Error('YouTube не подтвердил блокировку');
    }
    this.bus.publish({ id: `mod-${randomUUID()}`, source: 'Relay', kind: 'moderation', at: new Date().toISOString(), text: `${action}: ${userId}` });
    return true;
  }
}
