import { EventEmitter } from 'node:events';

export type RelayEvent = {
  id: string; source: string; kind: 'chat' | 'follow' | 'subscription' | 'donation' | 'raid' | 'stream' | 'connection' | 'error' | 'moderation';
  at: string; text: string; userName?: string; userId?: string; avatar?: string; filtered?: boolean; filterReasons?: string[]; badges?: string[]; emotes?: { id: string; text: string }[]; fragments?: { text: string; emoteId?: string }[];
};

export class EventBus extends EventEmitter {
  private recent: RelayEvent[] = [];
  private seen = new Map<string, true>();
  private filter?: (event: RelayEvent) => string[];
  constructor(private readonly limit = 500, private readonly seenLimit = 2000) { super(); }
  setFilter(filter: (event: RelayEvent) => string[]) { this.filter = filter; }
  publish(event: RelayEvent): boolean {
    if (!event || typeof event.id !== 'string' || !event.id || event.id.length > 256 || typeof event.source !== 'string' || !event.source || event.source.length > 64 || typeof event.text !== 'string' || event.text.length > 4096 || typeof event.at !== 'string') return false;
    const key = `${event.source}\u0000${event.id}`;
    if (this.seen.has(key)) return false;
    this.seen.set(key, true);
    while (this.seen.size > this.seenLimit) this.seen.delete(this.seen.keys().next().value!);
    let avatar: string | undefined;
    const filterReasons = this.filter?.(event) ?? [];
    try { if (event.avatar) { const url = new URL(event.avatar); if (url.protocol === 'https:' && !url.username && !url.password && /(^|\.)(ggpht\.com|googleusercontent\.com)$/.test(url.hostname)) { url.search = ''; url.hash = ''; avatar = url.toString().slice(0, 2048); } } } catch { /* Ignore malformed avatar URLs. */ }
    const sanitized: RelayEvent = { id: event.id, source: event.source, kind: event.kind, at: event.at, text: event.text,
      ...(event.userName ? { userName: event.userName.slice(0, 128) } : {}),
      ...(event.userId ? { userId: event.userId.slice(0, 128) } : {}),
      ...(avatar ? { avatar } : {}),
      ...(filterReasons.length ? { filtered: true, filterReasons: filterReasons.slice(0, 4) } : {}),
      ...(event.badges ? { badges: event.badges.slice(0, 20).map(x => x.slice(0, 128)) } : {}),
      ...(event.emotes ? { emotes: event.emotes.slice(0, 50).map(x => ({ id: x.id.slice(0, 128), text: x.text.slice(0, 128) })) } : {}),
      ...(event.fragments && event.fragments.length <= 100 && event.fragments.every(x => typeof x.text === 'string') && event.fragments.map(x => x.text).join('') === event.text ? { fragments: event.fragments.map(x => ({ text: x.text, ...(x.emoteId && /^[a-zA-Z0-9_]{1,128}$/.test(x.emoteId) ? { emoteId: x.emoteId } : {}) })) } : {}) };
    this.recent.push(sanitized);
    if (this.recent.length > this.limit) this.recent.splice(0, this.recent.length - this.limit);
    this.emit('event', sanitized);
    return true;
  }
  list(): RelayEvent[] { return this.recent.map(event => structuredClone(event)); }
}
