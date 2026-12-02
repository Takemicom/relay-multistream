const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventBus } = require(process.env.RELAY_EVENT_BUS || './event-bus.js');
test('events are deduplicated, bounded and returned as copies', () => {
  const bus = new EventBus(2, 3);
  let emitted = 0;
  bus.on('event', () => emitted++);
  const event = id => ({ id, source: 'test', kind: 'chat', at: '2026-01-01T00:00:00Z', text: 'hello' });
  assert(bus.publish(event('1')));
  assert(!bus.publish(event('1')));
  assert(bus.publish(event('2')));
  assert(bus.publish(event('3')));
  assert.equal(emitted, 3);
  assert.deepEqual(bus.list().map(x => x.id), ['2', '3']);
  const result = bus.list(); result[0].text = 'changed';
  assert.equal(bus.list()[0].text, 'hello');
});
