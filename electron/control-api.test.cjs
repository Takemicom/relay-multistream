const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { ControlApi, CommandRegistry } = require(process.env.RELAY_CONTROL_API || './control-api.js');
const { EventBus } = require(process.env.RELAY_EVENT_BUS || './event-bus.js');

test('idempotency joins retries and rejects reuse with different content', async () => {
  const registry = new CommandRegistry(); let runs = 0;
  const run = async () => { runs++; return { confirmed: true }; };
  const a = registry.execute('synthetic_request_123', '{"a":1}', run);
  const b = registry.execute('synthetic_request_123', '{"a":1}', run);
  assert.deepEqual(await a, await b);
  assert.equal(runs, 1);
  await assert.rejects(registry.execute('synthetic_request_123', '{"a":2}', run), /conflict/);
  await assert.rejects(registry.execute('short', '{}', run));
});

test('API rejects origins, wrong roles and duplicate commands; WebSocket only publishes events', async () => {
  const bus = new EventBus(); let runs = 0, last;
  const api = new ControlApi({ events: bus, status: () => ({ ok: true }), obsStatus: () => 'disconnected', command: async command => { runs++; last = command; return { confirmed: true }; } });
  const readToken = 'r'.repeat(43), controlToken = 'c'.repeat(43);
  api.port = 12345;
  api.readHash = createHash('sha256').update(readToken).digest();
  api.controlHash = createHash('sha256').update(controlToken).digest();
  const invoke = async (method, url, token, body = '', extra = {}) => {
    const req = Readable.from(Array.isArray(body) ? body : body ? [body] : []);
    req.method = method; req.url = url;
    req.headers = { host: '127.0.0.1:12345', authorization: `Bearer ${token}`, ...extra };
    Object.defineProperty(req, 'socket', { value: { remoteAddress: '127.0.0.1' } });
    const res = { code: 0, text: '', writeHead(code) { this.code = code; }, end(text) { this.text = text; } };
    await api.handle(req, res);
    return { code: res.code, data: JSON.parse(res.text) };
  };
  assert.equal((await invoke('GET', '/v1/status', readToken)).code, 200);
  assert.equal((await invoke('GET', '/v1/status', readToken, '', { origin: 'https://example.invalid' })).code, 401);
  assert.equal((await invoke('GET', '/v1/status', readToken, '', { host: 'example.invalid:12345' })).code, 401);
  const headers = { 'content-type': 'application/json', 'idempotency-key': 'synthetic_request_123' };
  assert.equal((await invoke('POST', '/v1/commands', readToken, '{}', headers)).code, 403);
  assert.equal((await invoke('POST', '/v1/commands', controlToken, '{}', headers)).code, 200);
  assert.equal((await invoke('POST', '/v1/commands', controlToken, '{}', headers)).code, 200);
  assert.equal(runs, 1);
  assert.equal((await invoke('POST', '/v1/commands', controlToken, '{"x":1}', headers)).code, 409);
  const unicode = Buffer.from('{"message":"Привет"}');
  const split = unicode.indexOf(Buffer.from('П')) + 1;
  assert.equal((await invoke('POST', '/v1/commands', controlToken, [unicode.subarray(0, split), unicode.subarray(split)], { ...headers, 'idempotency-key': 'synthetic_request_456' })).code, 200);
  assert.equal(last.message, 'Привет');
  class MockSocket extends EventEmitter {
    remoteAddress = '127.0.0.1'; writableLength = 0; destroyed = false; writes = [];
    write(data) { this.writes.push(data); }
    destroy() { this.destroyed = true; this.emit('close'); }
    end(data) { this.writes.push(data); this.destroy(); }
  }
  const socket = new MockSocket();
  const req = { method: 'GET', url: '/v1/events/live', socket, headers: { host: '127.0.0.1:12345', authorization: `Bearer ${readToken}`, 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16, 1).toString('base64') } };
  api.upgrade(req, socket, Buffer.alloc(0));
  assert.match(socket.writes[0], /101 Switching Protocols/);
  api.onEvent({ id: 'event', text: 'hello' });
  assert.equal(socket.writes[1][0], 0x81);
  socket.emit('data', Buffer.from([0x81, 1, 0x61]));
  assert(socket.destroyed);
});
