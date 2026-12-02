import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import type { RelayEvent } from './event-bus';
import type { StreamEvent } from './stream-manager';

type Session = { startedAt: string; endedAt: string; durationSeconds: number; targets: number[]; errors: number; reconnects: number; messages: number; subscriptions: number; donations: number };
type Current = Omit<Session, 'endedAt' | 'durationSeconds'> & { startedMs: number };
export class Statistics {
  private history: Session[] = [];
  private readable = true;
  private active = new Map<number, string>();
  private current?: Current;
  private cpu?: { idle: number; total: number };
  constructor(private readonly file: string) {
    try {
      const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(data) || data.length > 500 || data.some(x => !x || typeof x.startedAt !== 'string' || typeof x.endedAt !== 'string' || typeof x.durationSeconds !== 'number' || !Array.isArray(x.targets))) throw new Error('invalid stats');
      this.history = data as Session[];
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.readable = false; }
  }
  onStream(event: StreamEvent) {
    const previous = this.active.get(event.id);
    if (event.state === 'ready') this.active.delete(event.id);
    else {
      if (!this.current) this.current = { startedAt: new Date().toISOString(), startedMs: Date.now(), targets: [], errors: 0, reconnects: 0, messages: 0, subscriptions: 0, donations: 0 };
      if (!this.current.targets.includes(event.id)) this.current.targets.push(event.id);
      if (event.state === 'error' && previous !== 'error') this.current.errors++;
      if (event.state === 'connecting' && previous === 'error') this.current.reconnects++;
      this.active.set(event.id, event.state);
    }
    if (this.current && this.active.size === 0) this.finish();
  }
  onEvent(event: RelayEvent) {
    if (!this.current) return;
    if (event.kind === 'chat') this.current.messages++;
    if (event.kind === 'subscription') this.current.subscriptions++;
    if (event.kind === 'donation') this.current.donations++;
  }
  private finish() {
    const current = this.current!;
    this.current = undefined;
    const { startedMs, ...entry } = current;
    this.history.push({ ...entry, endedAt: new Date().toISOString(), durationSeconds: Math.max(0, Math.floor((Date.now() - startedMs) / 1000)) });
    this.history = this.history.slice(-500);
    if (!this.readable) return;
    try {
      const temp = `${this.file}.${randomUUID()}.tmp`;
      writeFileSync(temp, JSON.stringify(this.history, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      renameSync(temp, this.file);
    } catch { this.readable = false; }
  }
  snapshot() {
    const cpu = os.cpus().reduce((sum, c) => ({ idle: sum.idle + c.times.idle, total: sum.total + c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq }), { idle: 0, total: 0 });
    const delta = this.cpu ? cpu.total - this.cpu.total : 0;
    const cpuPercent = this.cpu && delta > 0 ? Math.max(0, Math.min(100, (1 - (cpu.idle - this.cpu.idle) / delta) * 100)) : null;
    this.cpu = cpu;
    return { current: this.current ? { startedAt: this.current.startedAt, durationSeconds: Math.floor((Date.now() - this.current.startedMs) / 1000), targets: [...this.current.targets], errors: this.current.errors, reconnects: this.current.reconnects, messages: this.current.messages } : null,
      history: this.history.map(entry => ({ ...entry, targets: [...entry.targets] })), persistenceOk: this.readable,
      systemCpuPercent: cpuPercent, systemRamUsedBytes: os.totalmem() - os.freemem(), relayRamBytes: process.memoryUsage().rss, gpuPercent: null, vramBytes: null, viewerCounts: null };
  }
}
