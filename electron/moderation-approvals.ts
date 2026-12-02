import { randomUUID } from 'node:crypto';
import type { EventBus } from './event-bus';

type Action = 'delete' | 'timeout' | 'ban';
type State = 'pending' | 'executing' | 'confirmed' | 'rejected' | 'expired' | 'failed';
type Platform = 'Twitch' | 'YouTube';
type Item = { id: string; platform: Platform; action: Action; messageId: string; userId: string; userName: string; duration?: number; expiresAt: number; state: State };
export class ModerationApprovals {
  private items = new Map<string, Item>();
  constructor(private readonly events: EventBus, private readonly notify: (item: { id: string; platform: Platform; action: Action; userName: string; duration?: number }) => void, private readonly execute: (platform: Platform, action: Action, messageId: string, userId: string, duration?: number) => Promise<unknown>) {}
  propose(raw: Record<string, unknown>) {
    const allowed = ['type', 'platform', 'action', 'messageId', 'userId', 'duration'];
    const platform = raw.platform ?? 'Twitch';
    if (Object.keys(raw).some(key => !allowed.includes(key)) || !['Twitch', 'YouTube'].includes(String(platform)) || !['delete', 'timeout', 'ban'].includes(String(raw.action)) || typeof raw.messageId !== 'string' || !raw.messageId || raw.messageId.length > 256 || typeof raw.userId !== 'string' || !(platform === 'Twitch' ? /^\d{1,30}$/ : /^[A-Za-z0-9_-]{1,128}$/).test(raw.userId)) throw new Error('Некорректная заявка');
    if (raw.action === 'timeout' && (!Number.isInteger(raw.duration) || Number(raw.duration) < 1 || Number(raw.duration) > 1209600)) throw new Error('Некорректный срок');
    if (raw.action !== 'timeout' && raw.duration !== undefined) throw new Error('Некорректный срок');
    const source = this.events.list().find(event => event.kind === 'chat' && event.source === platform && event.id === raw.messageId && event.userId === raw.userId);
    if (!source) throw new Error('Сообщение не найдено');
    const now = Date.now();
    for (const [id, item] of this.items) if (now - item.expiresAt > 600000) this.items.delete(id);
    if (this.items.size >= 50) throw new Error('Слишком много заявок');
    const item: Item = { id: randomUUID(), platform: platform as Platform, action: raw.action as Action, messageId: raw.messageId, userId: raw.userId, userName: (source.userName || raw.userId).replace(/[\r\n]/g, ' ').slice(0, 128), ...(raw.action === 'timeout' ? { duration: Number(raw.duration) } : {}), expiresAt: now + 60000, state: 'pending' };
    this.items.set(item.id, item);
    this.notify({ id: item.id, platform: item.platform, action: item.action, userName: item.userName, ...(item.duration ? { duration: item.duration } : {}) });
    return { approvalId: item.id, state: item.state, confirmed: false };
  }
  status(id: string) {
    const item = this.items.get(id);
    if (!item) return null;
    if (item.state === 'pending' && Date.now() >= item.expiresAt) item.state = 'expired';
    return { state: item.state, confirmed: item.state === 'confirmed' };
  }
  async decide(id: string, approved: boolean) {
    const item = this.items.get(id);
    if (!item || this.status(id)?.state !== 'pending' || typeof approved !== 'boolean') throw new Error('Заявка недоступна');
    if (!approved) { item.state = 'rejected'; return this.status(id); }
    item.state = 'executing';
    try { await this.execute(item.platform, item.action, item.messageId, item.userId, item.duration); item.state = 'confirmed'; }
    catch { item.state = 'failed'; }
    return this.status(id);
  }
}
