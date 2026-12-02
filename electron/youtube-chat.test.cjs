const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventBus } = require(process.env.RELAY_EVENT_BUS || './event-bus.js');
const { YouTubeChat } = require(process.env.RELAY_YOUTUBE_CHAT || './youtube-chat.js');
test('YouTube chat, paid events, deduplication and writes use simulated API', async () => {
  const realSet = global.setTimeout, realClear = global.clearTimeout;
  const timers = new Map(); let next = 0;
  global.setTimeout = (fn, ms) => { const id = ++next; timers.set(id, { fn, ms }); return id; };
  global.clearTimeout = id => timers.delete(id);
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    if (options.method === 'GET') return { ok: true, status: 200, json: async () => ({ nextPageToken: 'next', pollingIntervalMillis: 7000, items: [{ id: 'msg', snippet: { type: 'superChatEvent', publishedAt: '2026-01-01', displayMessage: 'hello' }, authorDetails: { channelId: 'channel_123', displayName: 'viewer', profileImageUrl: 'https://yt3.ggpht.com/avatar?secret=synthetic', isChatModerator: true } }] }) };
    if (options.method === 'DELETE') return { ok: true, status: 204 };
    return { ok: true, status: 200, json: async () => ({ id: 'sent' }) };
  };
  const bus = new EventBus(), chat = new YouTubeChat(bus, request);
  try {
    await chat.connect({ token: 'synthetic-token', liveChatId: 'chat_id' });
    assert.equal(chat.status(), 'connected');
    assert.deepEqual(bus.list().map(x => x.kind), ['chat', 'donation']);
    assert(!JSON.stringify(bus.list()).includes('secret=discard'));
    assert(!JSON.stringify(bus.list()).includes('synthetic-token'));
    const timer = [...timers.entries()].find(([, value]) => value.ms === 7000);
    assert(timer); timers.delete(timer[0]); timer[1].fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bus.list().length, 2);
    assert(calls.some(x => x.url.includes('pageToken=next')));
    assert.equal(await chat.send('message'), true);
    await assert.rejects(chat.send('message', 'reply-id'));
    assert.equal(await chat.moderate('delete', 'msg', 'channel_123'), true);
    assert.equal(await chat.moderate('ban', 'msg', 'channel_123'), true);
    assert.equal(JSON.parse(calls.find(x => x.url.includes('liveChat/bans?')).options.body).snippet.type, 'permanent');
  } finally { chat.disconnect(); global.setTimeout = realSet; global.clearTimeout = realClear; }
});

test('YouTube resolves chat from video ID and reports viewers only when supplied', async () => {
  const calls = [];
  const request = async (url) => {
    calls.push(url);
    if (url.includes('/videos?')) return { ok: true, status: 200, json: async () => ({ items: [{ liveStreamingDetails: { activeLiveChatId: 'chat-id', concurrentViewers: '42' } }] }) };
    return { ok: true, status: 200, json: async () => ({ items: [], pollingIntervalMillis: 30000 }) };
  };
  const chat = new YouTubeChat(new EventBus(), request);
  try {
    await chat.connect({ token: 'synthetic-token', videoId: 'video-id' });
    assert(calls.some(url => url.includes('liveChatId=chat-id')));
    assert.equal((await chat.refreshViewers()).viewers, 42);
    assert.equal((await chat.refreshViewers()).viewers, 42);
    assert.equal(calls.filter(url => url.includes('/videos?')).length, 2);
  } finally { chat.disconnect(); }
});
