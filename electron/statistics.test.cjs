const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Statistics } = require(process.env.RELAY_STATISTICS || './statistics.js');
const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-stats-')), 'stats.json');
test('session statistics count events and survive reload without message content', () => {
  const p = file(), stats = new Statistics(p);
  stats.onStream({ id: 1, state: 'connecting' });
  stats.onStream({ id: 1, state: 'live' });
  stats.onEvent({ id: 'm', source: 'Twitch', kind: 'chat', at: '2026-01-01', text: 'synthetic private message' });
  stats.onStream({ id: 1, state: 'error' });
  stats.onStream({ id: 1, state: 'connecting' });
  stats.onStream({ id: 1, state: 'ready' });
  const history = new Statistics(p).snapshot().history;
  assert.equal(history.length, 1);
  assert.equal(history[0].messages, 1);
  assert.equal(history[0].errors, 1);
  assert.equal(history[0].reconnects, 1);
  assert(!fs.readFileSync(p, 'utf8').includes('synthetic private message'));
});
test('unreadable history is not overwritten', () => {
  const p = file(); fs.writeFileSync(p, '{bad');
  const stats = new Statistics(p);
  stats.onStream({ id: 1, state: 'connecting' }); stats.onStream({ id: 1, state: 'ready' });
  assert.equal(stats.snapshot().persistenceOk, false);
  assert.equal(fs.readFileSync(p, 'utf8'), '{bad');
});
