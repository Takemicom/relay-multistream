const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

test('main process wires IPC with fake Electron and isolated application state', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-main-mock-'));
  const handlers = new Map(), appEvents = new Map();
  const app = { isPackaged: false, getAppPath: () => root, getPath: () => root, whenReady: () => Promise.resolve(), on: (name, fn) => appEvents.set(name, fn), quit() {} };
  class FakeWindow {
    constructor() { this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, send() {}, isDestroyed: () => false }); }
    isDestroyed() { return false; }
    loadURL() {}
    loadFile() {}
  }
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from('sealed:' + value.split('').reverse().join('')), decryptString: data => data.toString().slice(7).split('').reverse().join('') };
  const electron = { app, BrowserWindow: FakeWindow, ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, Menu: { setApplicationMenu() {} }, safeStorage, Notification: class { static isSupported() { return false; } } };
  const updater = Object.assign(new EventEmitter(), { checkForUpdates: async () => null, downloadUpdate: async () => {}, quitAndInstall() {} });
  const original = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'electron') return electron;
    if (request === 'electron-updater') return { autoUpdater: updater };
    return original.call(this, request, parent, isMain);
  };
  try {
    require(path.join(path.dirname(process.env.RELAY_CONFIG_STORE), 'main.js'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(handlers.get('api:status')().running, false);
    assert.equal(handlers.get('obs:status')(), 'disconnected');
    assert.equal(handlers.get('twitch:status')(), 'disconnected');
    assert.equal(handlers.get('youtube:status')(), 'disconnected');
    assert.deepEqual(handlers.get('stream:activity')(), []);
    const target = { id: 7, name: 'demo', url: 'rtmp://example.invalid/private', key: 'synthetic-secret', enabled: true };
    handlers.get('config:save')(null, [target]);
    assert.equal(handlers.get('config:load')()[0].key, target.key);
    const data = fs.readFileSync(path.join(root, 'connections.json'), 'utf8');
    assert(!data.includes(target.key)); assert(!data.includes(target.url));
    assert.equal(handlers.get('stats:snapshot')().current, null);
    assert.deepEqual(handlers.get('automation:list')(), []);
    appEvents.get('window-all-closed')();
  } finally { Module._load = original; }
});
