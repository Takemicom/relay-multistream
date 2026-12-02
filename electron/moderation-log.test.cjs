const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ModerationLog } = require(process.env.RELAY_MODERATION_LOG || './moderation-log.js');
test('audit stores requested and confirmed actions without message content', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-audit-')), 'audit.jsonl');
  const log = new ModerationLog(file);
  const entry = log.begin('Twitch', 'delete', 'message-id', '123');
  log.finish(entry, 'confirmed');
  assert.deepEqual(log.list().map(x => x.status), ['requested', 'confirmed']);
  assert(!fs.readFileSync(file, 'utf8').includes('message body'));
  assert.throws(() => new ModerationLog(file, 1).begin('Twitch', 'delete', 'message-id', '123'));
});
