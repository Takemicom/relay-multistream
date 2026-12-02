const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig, saveConfig, listBackups, restoreBackup } = require(process.env.RELAY_CONFIG_STORE || './config-store.js');

const fake = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from('sealed:' + value.split('').reverse().join('')),
  decryptString: value => {
    const text = value.toString();
    if (!text.startsWith('sealed:')) throw new Error('invalid ciphertext');
    return text.slice(7).split('').reverse().join('');
  },
};
const unavailable = { ...fake, isEncryptionAvailable: () => false };
const target = { id: 17, name: 'test', url: 'rtmps://example.invalid/private-path', key: 'synthetic-stream-key', enabled: true };
const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-config-test-')), 'connections.json');

test('new encrypted configuration round trips without plaintext URL or key', () => {
  const p = file();
  saveConfig(p, [target], fake);
  const disk = fs.readFileSync(p, 'utf8');
  assert(!disk.includes(target.key));
  assert(!disk.includes(target.url));
  assert.deepEqual(loadConfig(p, fake), [target]);
});

test('unavailable encryption cannot overwrite existing content', () => {
  const p = file();
  saveConfig(p, [target], fake);
  const before = fs.readFileSync(p, 'utf8');
  assert.throws(() => saveConfig(p, [target], unavailable), /шифрование/);
  assert.throws(() => loadConfig(p, unavailable), /загрузить/);
  assert.equal(fs.readFileSync(p, 'utf8'), before);
});

test('legacy encrypted key and unencrypted URL remain readable and migrate on save', () => {
  const p = file();
  fs.writeFileSync(p, JSON.stringify([{ ...target, key: fake.encryptString(target.key).toString('base64') }]));
  const loaded = loadConfig(p, fake);
  assert.deepEqual(loaded, [target]);
  saveConfig(p, loaded, fake);
  assert(!fs.readFileSync(p, 'utf8').includes(target.url));
  const backup = fs.readdirSync(path.dirname(p)).find(name => name.includes('.legacy-') && name.endsWith('.backup'));
  assert(backup);
  const encrypted = fs.readFileSync(path.join(path.dirname(p), backup), 'utf8');
  assert(!encrypted.includes(target.url));
  assert.equal(JSON.parse(fake.decryptString(Buffer.from(encrypted, 'base64')))[0].url, target.url);
});

test('invalid or undecryptable configuration is not treated as empty', () => {
  const p = file();
  assert.deepEqual(loadConfig(p, fake), []);
  fs.writeFileSync(p, '{broken');
  assert.throws(() => loadConfig(p, fake));
  assert.equal(fs.readFileSync(p, 'utf8'), '{broken');
  fs.writeFileSync(p, JSON.stringify([{ ...target, key: 'invalid' }]));
  assert.throws(() => loadConfig(p, fake));
});

test('explicit recovery preserves current configuration and restores only encrypted output', () => {
  const p = file();
  fs.writeFileSync(p, JSON.stringify([{ ...target, key: fake.encryptString(target.key).toString('base64') }]));
  saveConfig(p, loadConfig(p, fake), fake);
  const oldBackup = listBackups(p)[0].name;
  saveConfig(p, [{ ...target, name: 'new-name' }], fake);
  restoreBackup(p, oldBackup, fake);
  assert.equal(loadConfig(p, fake)[0].name, target.name);
  assert.equal(listBackups(p).length, 2);
  assert(!fs.readFileSync(p, 'utf8').includes(target.key));
  assert(!fs.readFileSync(p, 'utf8').includes(target.url));
  assert.throws(() => restoreBackup(p, '../outside', fake));
  assert.throws(() => restoreBackup(p, oldBackup, unavailable));
});
