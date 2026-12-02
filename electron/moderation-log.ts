import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

type Platform = 'Twitch' | 'YouTube';
type Action = 'delete' | 'timeout' | 'ban';
type Entry = { id: string; at: string; platform: Platform; action: Action; messageId: string; userId: string; status: 'requested' | 'confirmed' | 'failed' };
export class ModerationLog {
  constructor(private readonly file: string, private readonly maxBytes = 2 * 1024 * 1024) {}
  private append(entry: Entry) {
    let size = 0;
    try { size = statSync(this.file).size; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const line = `${JSON.stringify(entry)}\n`;
    if (size + Buffer.byteLength(line) > this.maxBytes) throw new Error('Журнал модерации заполнен');
    appendFileSync(this.file, line, { encoding: 'utf8', mode: 0o600 });
  }
  begin(platform: Platform, action: Action, messageId: string, userId: string) {
    const entry: Entry = { id: randomUUID(), at: new Date().toISOString(), platform, action, messageId, userId, status: 'requested' };
    this.append(entry); return entry;
  }
  finish(entry: Entry, status: 'confirmed' | 'failed') { this.append({ ...entry, at: new Date().toISOString(), status }); }
  list() {
    let raw: string;
    try { raw = readFileSync(this.file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    if (Buffer.byteLength(raw) > this.maxBytes) throw new Error('Журнал модерации слишком велик');
    try { return raw.split('\n').filter(Boolean).slice(-200).map(line => JSON.parse(line) as Entry); }
    catch { throw new Error('Журнал модерации повреждён'); }
  }
}
