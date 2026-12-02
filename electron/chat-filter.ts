import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { RelayEvent } from './event-bus';

type Config = { words: string[]; spam: boolean };
function validate(raw: unknown): Config {
  const value = raw as Config;
  if (!value || typeof value !== 'object' || !Array.isArray(value.words) || value.words.length > 100 || value.words.some(word => typeof word !== 'string' || !word.trim() || word.length > 64) || typeof value.spam !== 'boolean') throw new Error('Некорректный фильтр');
  return { words: [...new Set(value.words.map(word => word.trim()))], spam: value.spam };
}
export class ChatFilter {
  private config: Config = { words: [], spam: false };
  private valid = true;
  private recent = new Map<string, { text: string; at: number }>();
  constructor(private readonly file: string) {
    try { this.config = validate(JSON.parse(readFileSync(file, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.valid = false; }
  }
  get() { if (!this.valid) throw new Error('Не удалось прочитать фильтр'); return { ...this.config, words: [...this.config.words] }; }
  save(raw: unknown) {
    if (!this.valid) throw new Error('Исходный файл фильтра не читается');
    const value = validate(raw), temp = `${this.file}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(temp, this.file); this.config = value; this.recent.clear();
  }
  classify(event: RelayEvent): string[] {
    if (!['chat', 'donation', 'subscription'].includes(event.kind)) return [];
    if (!this.valid) return ['filter_unavailable'];
    const text = event.text.toLocaleLowerCase();
    const reasons = this.config.words.some(word => text.includes(word.toLocaleLowerCase())) ? ['word'] : [];
    if (event.kind === 'chat' && this.config.spam && event.userId) {
      const key = `${event.source}\u0000${event.userId}`, now = Date.now(), previous = this.recent.get(key);
      if (previous && previous.text === text && now - previous.at < 10000) reasons.push('repeat');
      this.recent.delete(key); this.recent.set(key, { text, at: now });
      while (this.recent.size > 1000) this.recent.delete(this.recent.keys().next().value!);
    }
    return reasons;
  }
}
