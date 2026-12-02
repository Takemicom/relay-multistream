import { EventEmitter } from 'node:events';
import { EventBus } from './event-bus';

type State = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
export class DonationAlerts extends EventEmitter {
  private state: State = 'disconnected';
  private token = '';
  private socket?: WebSocket;
  private channel = '';
  private generation = 0;
  private desired = false;
  private attempts = 0;
  private retry?: NodeJS.Timeout;
  private timeout?: NodeJS.Timeout;
  constructor(private readonly events: EventBus, private readonly makeSocket: (url: string) => WebSocket = url => new WebSocket(url), private readonly request: typeof fetch = fetch) { super(); }
  status() { return this.state; }
  private setState(value: State) { this.state = value; this.emit('status', value); }
  async connect(token: string) {
    if (typeof token !== 'string' || !token || token.length > 4096) throw new Error('Некорректный токен');
    this.disconnect(); this.token = token; this.desired = true;
    const generation = this.generation;
    this.setState('connecting');
    await this.open(generation);
  }
  disconnect() {
    this.generation++; this.desired = false; this.token = ''; this.channel = ''; this.attempts = 0;
    if (this.retry) clearTimeout(this.retry); if (this.timeout) clearTimeout(this.timeout);
    this.retry = undefined; this.timeout = undefined;
    const socket = this.socket; this.socket = undefined; socket?.close();
    this.setState('disconnected');
  }
  private async api(path: string, method: string, body?: unknown) {
    const response = await this.request(`https://www.donationalerts.com/api/v1/${path}`, { method, headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
    if (!response.ok) { const error = new Error('DonationAlerts отклонил запрос') as Error & { status?: number }; error.status = response.status; throw error; }
    return response.json();
  }
  private async open(generation: number) {
    try {
      const profile = await this.api('user/oauth', 'GET') as { data?: { id?: number; socket_connection_token?: string } };
      if (!this.desired || generation !== this.generation) return;
      const id = profile.data?.id, connectionToken = profile.data?.socket_connection_token;
      if (!Number.isSafeInteger(id) || Number(id) < 1 || typeof connectionToken !== 'string' || !connectionToken || connectionToken.length > 4096) throw new Error('invalid profile');
      this.channel = `$alerts:donation_${id}`;
      const socket = this.makeSocket('wss://centrifugo.donationalerts.com/connection/websocket');
      this.socket = socket;
      this.timeout = setTimeout(() => { if (this.socket === socket && this.state !== 'connected') socket.close(); }, 15000);
      socket.addEventListener('open', () => { if (this.socket === socket && this.desired) socket.send(JSON.stringify({ params: { token: connectionToken }, id: 1 })); });
      socket.addEventListener('message', event => {
        if (!this.desired || this.socket !== socket || generation !== this.generation || typeof event.data !== 'string' || event.data.length > 1024 * 1024) return;
        for (const line of event.data.split('\n').filter(Boolean)) {
          try {
            const packet = JSON.parse(line);
            if (packet.error) { this.disconnect(); this.setState('error'); return; }
            if (packet.id === 1 && typeof packet.result?.client === 'string') {
              void this.api('centrifuge/subscribe', 'POST', { channels: [this.channel], client: packet.result.client }).then((result: any) => {
                if (this.socket !== socket || !this.desired || generation !== this.generation) return;
                const channel = result?.channels?.find((x: any) => x.channel === this.channel && typeof x.token === 'string');
                if (!channel) { socket.close(); return; }
                socket.send(JSON.stringify({ params: { channel: this.channel, token: channel.token }, method: 1, id: 2 }));
              }).catch(() => { if (this.socket === socket) { this.disconnect(); this.setState('error'); } });
            } else if ((packet.id === 2 && packet.result) || (packet.result?.type === 1 && packet.result?.channel === this.channel)) {
              if (this.timeout) clearTimeout(this.timeout); this.timeout = undefined; this.attempts = 0; this.setState('connected');
            } else if (packet.result?.type === 0 && packet.result?.channel === this.channel) {
              let item = packet.result?.data?.data ?? packet.result?.data;
              if (typeof item === 'string') item = JSON.parse(item);
              this.publish(item);
            }
          } catch { socket.close(); return; }
        }
      });
      socket.addEventListener('error', () => socket.close());
      socket.addEventListener('close', () => {
        if (this.socket !== socket || generation !== this.generation) return;
        this.socket = undefined; if (this.timeout) clearTimeout(this.timeout); this.timeout = undefined;
        if (this.desired) this.schedule(generation);
      });
    } catch (error) {
      if (generation !== this.generation) return;
      if ([400, 401, 403].includes((error as { status?: number }).status ?? 0)) { this.disconnect(); this.setState('error'); throw new Error('DonationAlerts не подтвердил доступ'); }
      this.schedule(generation);
    }
  }
  private schedule(generation: number) {
    if (!this.desired || this.retry) return;
    this.setState('reconnecting');
    this.retry = setTimeout(() => { this.retry = undefined; void this.open(generation); }, Math.min(++this.attempts * 3000, 30000));
  }
  private publish(item: any) {
    if (typeof item?.id === 'number' && !Number.isSafeInteger(item.id)) return;
    const id = String(item?.id ?? '');
    if (!/^\d{1,30}$/.test(id) || typeof item?.amount !== 'number' || !Number.isFinite(item.amount) || item.amount < 0 || typeof item?.currency !== 'string' || !/^[A-Z]{3}$/.test(item.currency)) return;
    const message = item.message_type === 'audio' ? 'Аудиосообщение' : typeof item.message === 'string' ? item.message : '';
    const text = `${item.amount} ${item.currency}${message ? ` — ${message}` : ''}`.slice(0, 4096);
    this.events.publish({ id, source: 'DonationAlerts', kind: 'donation', at: new Date().toISOString(), text, userName: typeof item.username === 'string' ? item.username : '' });
  }
}
