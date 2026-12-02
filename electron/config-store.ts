import { readFileSync, writeFileSync, renameSync, readdirSync, lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export type ConnectionConfig = { id: number; name: string; url: string; key: string; enabled: boolean };
type StoredConnection = ConnectionConfig & { urlEncrypted?: boolean };
export type SecretStorage = {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
};

function decode(raw: string, storage: SecretStorage): ConnectionConfig[] {
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) throw new Error('invalid configuration');
    if (entries.length && !storage.isEncryptionAvailable()) throw new Error('encryption unavailable');
    return entries.map((item: StoredConnection) => {
      if (!item || !Number.isSafeInteger(item.id) || typeof item.name !== 'string' || typeof item.url !== 'string' || typeof item.key !== 'string' || typeof item.enabled !== 'boolean') throw new Error('invalid connection');
      return { id: item.id, name: item.name, enabled: item.enabled,
        url: item.urlEncrypted === true ? storage.decryptString(Buffer.from(item.url, 'base64')) : item.url,
        key: storage.decryptString(Buffer.from(item.key, 'base64')) };
    });
  } catch { throw new Error('Не удалось загрузить сохранённые подключения'); }
}

export function loadConfig(file: string, storage: SecretStorage): ConnectionConfig[] {
  try { return decode(readFileSync(file, 'utf8'), storage); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('Не удалось загрузить сохранённые подключения');
  }
}

function encode(connections: ConnectionConfig[], storage: SecretStorage): string {
  if (!Array.isArray(connections)) throw new Error('Некорректный список подключений');
  if (connections.length && !storage.isEncryptionAvailable()) throw new Error('Системное шифрование недоступно; подключения не сохранены');
  const saved = connections.map(({ id, name, url, key, enabled }) => {
    if (!Number.isSafeInteger(id) || typeof name !== 'string' || typeof url !== 'string' || typeof key !== 'string' || typeof enabled !== 'boolean') throw new Error('Некорректное подключение');
    return { id, name, enabled, urlEncrypted: true,
      url: storage.encryptString(url).toString('base64'), key: storage.encryptString(key).toString('base64') };
  });
  return JSON.stringify(saved, null, 2);
}
function atomicReplace(file: string, contents: string) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(temporary, file);
}
function encryptedBackup(file: string, raw: string, storage: SecretStorage, reason: 'legacy' | 'restore') {
  if (!storage.isEncryptionAvailable()) throw new Error('Системное шифрование недоступно');
  const backup = `${file}.${reason}-${randomUUID()}.backup`;
  writeFileSync(backup, storage.encryptString(raw).toString('base64'), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

export function saveConfig(file: string, connections: ConnectionConfig[], storage: SecretStorage): void {
  const saved = encode(connections, storage);
  let previous: string | undefined;
  try { previous = readFileSync(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (previous !== undefined) {
    let legacy: unknown;
    try { legacy = JSON.parse(previous); } catch { throw new Error('Исходный файл подключений не читается'); }
    if (!Array.isArray(legacy)) throw new Error('Исходный файл подключений не читается');
    if (legacy.some(item => item?.urlEncrypted !== true)) {
      encryptedBackup(file, previous, storage, 'legacy');
    }
  }
  // Never truncate the existing configuration before the new encrypted content is complete.
  atomicReplace(file, saved);
}

export function listBackups(file: string): { name: string; modifiedAt: string }[] {
  const prefix = `${path.basename(file)}.`;
  return readdirSync(path.dirname(file)).filter(name => name.startsWith(prefix) && /^(?:legacy|restore)-[a-f0-9-]{36}\.backup$/i.test(name.slice(prefix.length))).map(name => ({ name, stat: lstatSync(path.join(path.dirname(file), name)) })).filter(item => item.stat.isFile() && !item.stat.isSymbolicLink() && item.stat.size <= 10 * 1024 * 1024).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs).slice(0, 100).map(item => ({ name: item.name, modifiedAt: item.stat.mtime.toISOString() }));
}

export function restoreBackup(file: string, name: string, storage: SecretStorage): void {
  if (!storage.isEncryptionAvailable() || !listBackups(file).some(item => item.name === name)) throw new Error('Резервная копия недоступна');
  const encrypted = readFileSync(path.join(path.dirname(file), name), 'utf8');
  const recovered = decode(storage.decryptString(Buffer.from(encrypted, 'base64')), storage);
  const next = encode(recovered, storage);
  try { encryptedBackup(file, readFileSync(file, 'utf8'), storage, 'restore'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  atomicReplace(file, next);
}
