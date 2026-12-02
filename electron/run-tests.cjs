const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-tests-'));
const run = args => spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', env }).status;
const env = { ...process.env };
for (const [name, file] of Object.entries({ RELAY_CONFIG_STORE: 'config-store', RELAY_STREAM_MANAGER: 'stream-manager', RELAY_OBS_CLIENT: 'obs-client', RELAY_EVENT_BUS: 'event-bus', RELAY_TWITCH_CHAT: 'twitch-chat', RELAY_YOUTUBE_CHAT: 'youtube-chat', RELAY_DONATION_ALERTS: 'donation-alerts', RELAY_CONTROL_API: 'control-api', RELAY_AUTOMATION: 'automation', RELAY_STATISTICS: 'statistics', RELAY_MEDIA_SUPERVISOR: 'media-supervisor', RELAY_MODERATION: 'moderation-approvals', RELAY_MODERATION_LOG: 'moderation-log', RELAY_CHAT_FILTER: 'chat-filter' })) env[name] = path.join(temp, `${file}.js`);
const compiler = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
const compiled = run([compiler, '-p', 'electron/tsconfig.json', '--outDir', temp]);
if (compiled !== 0) process.exit(compiled ?? 1);
const checked = run([compiler, '--noEmit', '-p', 'tsconfig.json']);
if (checked !== 0) process.exit(checked ?? 1);
const tests = fs.readdirSync(__dirname).filter(file => file.endsWith('.test.cjs')).sort().map(file => path.join('electron', file));
if (!tests.length) { process.stderr.write('No tests found.\n'); process.exit(1); }
process.exit(run(['--test', ...tests]) ?? 1);
