import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Socket } from 'node:net';
import { EventBus } from './event-bus';

type Dependencies = {
  events: EventBus;
  status: () => unknown;
  obsStatus: () => unknown;
  obsSummary?: () => Promise<unknown>;
  platforms?: () => unknown;
  statistics?: () => unknown;
  automation?: () => unknown;
  approval?: (id: string) => unknown;
  moderationLog?: () => unknown;
  command: (command: Record<string, unknown>) => Promise<unknown>;
};
type Entry = { hash: string; at: number; done: boolean; promise: Promise<unknown> };
const hash = (value: string) => createHash('sha256').update(value).digest();
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);
const overlayScript = `const box=document.getElementById('chat'),alertBox=document.getElementById('alert');const es=new EventSource('/overlay/events');es.onmessage=e=>{const x=JSON.parse(e.data);if(x.kind==='chat'){const row=document.createElement('div');row.textContent='['+x.source+'] '+(x.userName||'')+': '+x.text;box.appendChild(row);while(box.children.length>20)box.firstElementChild.remove()}else{alertBox.textContent='['+x.source+'] '+(x.userName||'')+' '+x.text;setTimeout(()=>{alertBox.textContent=''},10000)}};`;
const overlayHash = createHash('sha256').update(overlayScript).digest('base64');
const overlayHtml = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><style>body{margin:0;background:transparent;color:white;font:20px sans-serif;text-shadow:1px 1px 4px black}#chat div,#alert{padding:4px}</style></head><body><div id="alert"></div><div id="chat"></div><script>${overlayScript}</script></body></html>`;

export class CommandRegistry {
  private entries = new Map<string, Entry>();
  execute(id: string, body: string, run: () => Promise<unknown>): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(id)) return Promise.reject(new Error('invalid idempotency key'));
    const digest = hash(body).toString('hex');
    const previous = this.entries.get(id);
    if (previous) return previous.hash === digest ? previous.promise : Promise.reject(new Error('idempotency conflict'));
    for (const [key, value] of this.entries) if (value.done && Date.now() - value.at > 600000) this.entries.delete(key);
    if (this.entries.size >= 1000) return Promise.reject(new Error('idempotency capacity'));
    const entry: Entry = { hash: digest, at: Date.now(), done: false, promise: Promise.resolve().then(run) };
    this.entries.set(id, entry);
    entry.promise.then(() => { entry.done = true; }, () => { entry.done = true; });
    return entry.promise;
  }
}

export class ControlApi {
  private server?: Server;
  private port = 0;
  private readHash?: Buffer;
  private controlHash?: Buffer;
  private commands = new CommandRegistry();
  private clients = new Set<Socket>();
  private overlays = new Set<ServerResponse>();
  private counts = new Map<string, { at: number; count: number }>();
  private readonly onEvent = (event: unknown) => {
    const payload = Buffer.from(JSON.stringify(event), 'utf8');
    if (payload.length > 65535) return;
    const header = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
    for (const socket of this.clients) {
      if (socket.destroyed || socket.writableLength > 65536) { socket.destroy(); this.clients.delete(socket); continue; }
      socket.write(Buffer.concat([header, payload]));
    }
    const chat = event as { kind?: string; source?: string; userName?: string; text?: string; filtered?: boolean };
    if (['chat', 'follow', 'subscription', 'donation', 'raid', 'stream', 'error', 'connection'].includes(chat.kind ?? '') && !chat.filtered) {
      const line = `data: ${JSON.stringify({ kind: chat.kind, source: chat.source, userName: chat.userName, text: chat.text })}\n\n`;
      for (const overlay of this.overlays) { if (overlay.writableLength > 65536) { overlay.destroy(); this.overlays.delete(overlay); } else overlay.write(line); }
    }
  };
  constructor(private readonly deps: Dependencies) {}
  status() { return { running: Boolean(this.server?.listening), port: this.port || null }; }
  async start(): Promise<{ port: number; readToken: string; controlToken: string }> {
    if (this.server) throw new Error('API уже включён');
    const readToken = randomBytes(32).toString('base64url');
    const controlToken = randomBytes(32).toString('base64url');
    this.commands = new CommandRegistry();
    this.readHash = hash(readToken); this.controlHash = hash(controlToken);
    const server = createServer((req, res) => { void this.handle(req, res); });
    server.requestTimeout = 10000; server.headersTimeout = 10000; server.maxHeadersCount = 40;
    server.on('upgrade', (req, socket, head) => this.upgrade(req, socket as Socket, head));
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); }); });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('API не запущен');
      this.port = address.port;
      server.on('error', () => this.stop());
      this.deps.events.on('event', this.onEvent);
      return { port: this.port, readToken, controlToken };
    } catch { this.server = undefined; this.readHash = undefined; this.controlHash = undefined; server.close(); throw new Error('Не удалось включить API'); }
  }
  stop() {
    this.deps.events.off('event', this.onEvent);
    for (const client of this.clients) client.destroy();
    this.clients.clear();
    for (const overlay of this.overlays) overlay.end();
    this.overlays.clear();
    this.server?.close(); this.server?.closeAllConnections();
    this.server = undefined; this.port = 0; this.readHash = undefined; this.controlHash = undefined; this.counts.clear();
  }
  private access(req: IncomingMessage): 'read' | 'control' | null {
    const remote = req.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::ffff:127.0.0.1') return null;
    if (req.headers.origin || !new RegExp(`^(127\\.0\\.0\\.1|localhost):${this.port}$`, 'i').test(req.headers.host ?? '')) return null;
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '');
    if (!match) return null;
    const candidate = hash(match[1]);
    if (this.controlHash && same(candidate, this.controlHash)) return 'control';
    if (this.readHash && same(candidate, this.readHash)) return 'read';
    return null;
  }
  private rate(role: string) {
    const now = Date.now();
    const entry = this.counts.get(role);
    if (!entry || now - entry.at >= 60000) { this.counts.set(role, { at: now, count: 1 }); return true; }
    return ++entry.count <= 120;
  }
  private reply(res: ServerResponse, code: number, value: unknown) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(value));
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const remote = req.socket.remoteAddress;
    const local = (remote === '127.0.0.1' || remote === '::ffff:127.0.0.1') && new RegExp(`^(127\\.0\\.0\\.1|localhost):${this.port}$`, 'i').test(req.headers.host ?? '');
    const allowedOrigin = !req.headers.origin || req.headers.origin === `http://${req.headers.host}`;
    if (req.method === 'GET' && local && allowedOrigin && req.url === '/overlay') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${overlayHash}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'`, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      res.end(overlayHtml); return;
    }
    if (req.method === 'GET' && local && allowedOrigin && req.url === '/overlay/events') {
      if (this.overlays.size >= 8) return this.reply(res, 429, { error: 'capacity' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      this.overlays.add(res);
      for (const event of this.deps.events.list().filter(item => item.kind === 'chat' && !item.filtered).slice(-20)) res.write(`data: ${JSON.stringify({ kind: event.kind, source: event.source, userName: event.userName, text: event.text })}\n\n`);
      const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 25000);
      res.on('close', () => { clearInterval(heartbeat); this.overlays.delete(res); });
      return;
    }
    const role = this.access(req);
    if (!role) return this.reply(res, 401, { error: 'unauthorized' });
    if (!this.rate(role)) return this.reply(res, 429, { error: 'rate_limit' });
    const url = req.url ?? '';
    if (req.method === 'GET' && url === '/v1/status') return this.reply(res, 200, this.deps.status());
    if (req.method === 'GET' && url === '/v1/obs') return this.reply(res, 200, { state: this.deps.obsStatus() });
    if (req.method === 'GET' && url === '/v1/obs/summary') {
      try { return this.reply(res, 200, await this.deps.obsSummary?.() ?? null); }
      catch { return this.reply(res, 503, { error: 'obs_unavailable' }); }
    }
    if (req.method === 'GET' && url === '/v1/platforms') {
      try { return this.reply(res, 200, { platforms: this.deps.platforms?.() ?? [] }); }
      catch { return this.reply(res, 503, { error: 'platforms_unavailable' }); }
    }
    if (req.method === 'GET' && url === '/v1/statistics') {
      try { return this.reply(res, 200, await this.deps.statistics?.() ?? null); }
      catch { return this.reply(res, 503, { error: 'statistics_unavailable' }); }
    }
    if (req.method === 'GET' && url === '/v1/automation') {
      try { return this.reply(res, 200, { rules: this.deps.automation?.() ?? [] }); }
      catch { return this.reply(res, 503, { error: 'automation_unavailable' }); }
    }
    if (req.method === 'GET' && url === '/v1/moderation/log') {
      if (role !== 'control') return this.reply(res, 403, { error: 'insufficient_scope' });
      try { return this.reply(res, 200, { entries: this.deps.moderationLog?.() ?? [] }); }
      catch { return this.reply(res, 503, { error: 'moderation_log_unavailable' }); }
    }
    if (req.method === 'GET' && /^\/v1\/approvals\/[0-9a-f-]{36}$/.test(url)) {
      if (role !== 'control') return this.reply(res, 403, { error: 'insufficient_scope' });
      const approval = this.deps.approval?.(url.slice('/v1/approvals/'.length));
      return approval ? this.reply(res, 200, approval) : this.reply(res, 404, { error: 'not_found' });
    }
    if (req.method === 'GET' && (url === '/v1/events' || url === '/v1/chat')) return this.reply(res, 200, { events: this.deps.events.list().filter(event => url === '/v1/events' || event.kind === 'chat') });
    if (req.method !== 'POST' || url !== '/v1/commands') return this.reply(res, 404, { error: 'not_found' });
    if (role !== 'control') return this.reply(res, 403, { error: 'insufficient_scope' });
    if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] ?? '')) return this.reply(res, 415, { error: 'json_required' });
    const id = req.headers['idempotency-key'];
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(id)) return this.reply(res, 400, { error: 'idempotency_key_required' });
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for await (const chunk of req) { const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); bytes += part.length; if (bytes > 16384) return this.reply(res, 413, { error: 'body_too_large' }); chunks.push(part); }
      const body = Buffer.concat(chunks).toString('utf8');
      const command: unknown = JSON.parse(body);
      if (!command || Array.isArray(command) || typeof command !== 'object') return this.reply(res, 400, { error: 'invalid_command' });
      const result = await this.commands.execute(id, body, () => this.deps.command(command as Record<string, unknown>));
      return this.reply(res, 200, { result });
    } catch (error) {
      if (error instanceof Error && error.message === 'idempotency conflict') return this.reply(res, 409, { error: 'idempotency_conflict' });
      return this.reply(res, 400, { error: 'command_failed' });
    }
  }
  private upgrade(req: IncomingMessage, socket: Socket, head: Buffer) {
    const role = this.access(req);
    const key = req.headers['sec-websocket-key'];
    if (!role || !this.rate(role) || req.method !== 'GET' || req.url !== '/v1/events/live' || req.headers['sec-websocket-version'] !== '13' || typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key) || Buffer.from(key, 'base64').length !== 16 || this.clients.size >= 16) { socket.destroy(); return; }
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    this.clients.add(socket);
    let incoming = Buffer.alloc(0);
    const data = (chunk: Buffer) => {
      incoming = Buffer.concat([incoming, chunk]);
      if (incoming.length > 512) { socket.destroy(); return; }
      while (incoming.length >= 2) {
        const first = incoming[0], second = incoming[1], length = second & 0x7f;
        if ((first & 0x70) !== 0 || (first & 0x80) === 0 || (second & 0x80) === 0 || length > 125 || ![8, 9, 10].includes(first & 15)) { socket.destroy(); return; }
        if (incoming.length < 6 + length) return;
        const mask = incoming.subarray(2, 6);
        const payload = Buffer.from(incoming.subarray(6, 6 + length));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        incoming = incoming.subarray(6 + length);
        if ((first & 15) === 8) { socket.end(Buffer.from([0x88, 0])); return; }
        if ((first & 15) === 9) socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
      }
    };
    socket.on('data', data);
    socket.on('error', () => { this.clients.delete(socket); socket.destroy(); });
    socket.on('close', () => this.clients.delete(socket));
    if (head.length) data(head);
  }
}
