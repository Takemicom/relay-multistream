const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { MediaSupervisor } = require(process.env.RELAY_MEDIA_SUPERVISOR || './media-supervisor.js');
test('MediaMTX supervisor recovers after exit and only stops its own child', () => {
  const realSet = global.setTimeout, realClear = global.clearTimeout;
  const timers = new Map(), children = [];
  let id = 0;
  global.setTimeout = (fn, ms) => { const key = ++id; timers.set(key, { fn, ms }); return key; };
  global.clearTimeout = key => timers.delete(key);
  const spawn = () => {
    const child = new EventEmitter(); child.stdout = { resume() {} }; child.stderr = { resume() {} };
    child.killed = false; child.kill = () => { child.killed = true; };
    children.push(child); return child;
  };
  try {
    const supervisor = new MediaSupervisor('mock', 'config', spawn);
    supervisor.start(); supervisor.start();
    assert.equal(children.length, 1);
    children[0].emit('spawn');
    children[0].emit('close');
    const retry = [...timers.entries()].find(([, value]) => value.ms === 3000);
    assert(retry); timers.delete(retry[0]); retry[1].fn();
    assert.equal(children.length, 2);
    supervisor.stop();
    assert(children[1].killed);
    children[1].emit('close');
    assert.equal(timers.size, 0);
  } finally { global.setTimeout = realSet; global.clearTimeout = realClear; }
});
