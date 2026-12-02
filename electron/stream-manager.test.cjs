const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');

test('outputs remain independent, retry the original input and wait for killed children', () => {
  const realSpawn = childProcess.spawn;
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const children = [];
  const timers = new Map();
  let timerId = 0;
  global.setTimeout = (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; };
  global.clearTimeout = id => timers.delete(id);
  childProcess.spawn = (executable, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; return true; };
    children.push({ child, args, executable });
    return child;
  };
  try {
    const { StreamManager } = require(process.env.RELAY_STREAM_MANAGER || './stream-manager.js');
    const manager = new StreamManager('mock-ffmpeg');
    const events = [];
    manager.on('event', event => events.push(event));
    const a = { id: 1, name: 'a', url: 'rtmp://example.invalid/app', key: ' synthetic-secret ', enabled: true };
    const b = { ...a, id: 2, name: 'b' };
    const input = 'rtmp://example.invalid/input';
    manager.start(a, input);
    manager.start(b, input);
    manager.start(a, input);
    assert.equal(children.length, 2);
    children[0].child.stderr.emit('data', Buffer.from('error synthetic-secret\n'));
    children[0].child.emit('exit', 1);
    assert(!children[1].child.killed);
    assert(!JSON.stringify(events).includes(a.key.trim()));
    const retry = [...timers.entries()].find(([, timer]) => timer.ms === 3000);
    assert(retry);
    timers.delete(retry[0]);
    retry[1].fn();
    assert.equal(children.length, 3);
    assert.equal(children[2].args[children[2].args.indexOf('-i') + 1], input);
    manager.stop(a.id);
    assert(children[2].child.killed);
    manager.start(a, input);
    assert.equal(children.length, 3);
    children[2].child.emit('exit', null);
    assert.equal(children.length, 4);
    assert(!children[1].child.killed);
    manager.stopAll();
    assert(children[1].child.killed);
    assert(children[3].child.killed);
  } finally {
    childProcess.spawn = realSpawn;
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
  }
});

test('stalled frame progress restarts only the affected output', () => {
  const realSpawn = childProcess.spawn;
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const children = [];
  const timers = new Map();
  let timerId = 0;
  global.setTimeout = (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; };
  global.clearTimeout = id => timers.delete(id);
  childProcess.spawn = () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; return true; };
    children.push(child);
    return child;
  };
  try {
    const { StreamManager } = require(process.env.RELAY_STREAM_MANAGER || './stream-manager.js');
    const manager = new StreamManager('mock-ffmpeg');
    const events = [];
    manager.on('event', event => events.push(event));
    const target = { id: 1, name: 'a', url: 'rtmp://example.invalid/app', key: 'synthetic', enabled: true };
    manager.start(target, 'rtmp://example.invalid/input');
    manager.start({ ...target, id: 2 }, 'rtmp://example.invalid/input');
    children[0].stderr.emit('data', Buffer.from('frame=1\n'));
    const firstTimer = [...timers.entries()].find(([, timer]) => timer.ms === 45000);
    assert(firstTimer);
    children[0].stderr.emit('data', Buffer.from('frame=2\n'));
    assert(!timers.has(firstTimer[0]));
    const stalled = [...timers.entries()].find(([, timer]) => timer.ms === 45000);
    assert(stalled);
    timers.delete(stalled[0]);
    stalled[1].fn();
    assert(children[0].killed);
    assert(!children[1].killed);
    children[0].emit('exit', null);
    assert(events.some(event => event.id === 1 && event.state === 'error' && event.message.includes('45 секунд')));
    const retry = [...timers.entries()].find(([, timer]) => timer.ms === 3000);
    assert(retry);
    timers.delete(retry[0]);
    retry[1].fn();
    assert.equal(children.length, 3);
    manager.stopAll();
    assert.equal([...timers.values()].filter(timer => timer.ms === 45000).length, 0);
  } finally {
    childProcess.spawn = realSpawn;
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
  }
});
