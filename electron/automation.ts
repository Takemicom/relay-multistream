import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { RelayEvent } from './event-bus';

export type Rule = { id: string; enabled: boolean; kind: RelayEvent['kind']; source: string; contains: string; action: 'notify' | 'obs_scene'; value: string; sound: boolean };
const kinds = new Set(['chat', 'follow', 'subscription', 'donation', 'raid', 'stream', 'connection', 'error', 'moderation']);
function validate(raw: unknown): Rule[] {
  if (!Array.isArray(raw) || raw.length > 50) throw new Error('Некорректные сценарии');
  const ids = new Set<string>();
  return raw.map(rule => {
    if (!rule || typeof rule.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(rule.id) || ids.has(rule.id) || typeof rule.enabled !== 'boolean' || !kinds.has(rule.kind) || typeof rule.source !== 'string' || rule.source.length > 64 || typeof rule.contains !== 'string' || rule.contains.length > 128 || !['notify', 'obs_scene'].includes(rule.action) || typeof rule.value !== 'string' || !rule.value.trim() || rule.value.length > 256 || typeof rule.sound !== 'boolean') throw new Error('Некорректный сценарий');
    ids.add(rule.id);
    return { id: rule.id, enabled: rule.enabled, kind: rule.kind, source: rule.source, contains: rule.contains, action: rule.action, value: rule.value, sound: rule.sound };
  });
}
export class Automation {
  private rules: Rule[] = [];
  private last = new Map<string, number>();
  private readable = true;
  private inflight = 0;
  constructor(private readonly file: string, private readonly execute: (rule: Rule) => Promise<void>, private readonly reportError: () => void) {
    try { this.rules = validate(JSON.parse(readFileSync(file, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.readable = false; }
  }
  list(): Rule[] { if (!this.readable) throw new Error('Не удалось прочитать сценарии'); return this.rules.map(rule => ({ ...rule })); }
  save(raw: unknown) {
    if (!this.readable) throw new Error('Исходный файл сценариев не читается');
    const next = validate(raw);
    const temp = `${this.file}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(next, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(temp, this.file);
    this.rules = next;
  }
  trigger(event: RelayEvent) {
    if (event.filtered) return;
    for (const rule of this.rules) {
      if (!rule.enabled || rule.kind !== event.kind || (rule.source && rule.source !== event.source) || (rule.contains && !event.text.toLocaleLowerCase().includes(rule.contains.toLocaleLowerCase()))) continue;
      const now = Date.now();
      if (now - (this.last.get(rule.id) ?? 0) < 5000 || this.inflight >= 10) continue;
      this.last.set(rule.id, now); this.inflight++;
      Promise.resolve().then(() => this.execute({ ...rule })).catch(() => this.reportError()).finally(() => { this.inflight--; });
    }
  }
}
