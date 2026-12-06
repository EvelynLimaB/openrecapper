/**
 * Self-provisioned control secret + control channel store.
 *
 * Both are what make `/pair` work without editing `.env`:
 *  - `data/control-secret` holds a generated secret shared by bot and app;
 *  - `data/control-channel.json` holds the channel `/pair` created, which the
 *    bridge resolves per message (no restart).
 *
 * Everything is redirected to a temp directory; no real `data/` is touched.
 *
 * Run: npx tsx tests/test-control-stores.ts
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveAllowedChannelIds } from '../src/services/control-bridge';
import {
  resetControlSecretCache,
  resolveControlSecret,
} from '../src/services/control-secret-store';
import {
  clearControlChannel,
  getControlChannelForGuild,
  getControlChannelIds,
  resetControlChannelCache,
  setControlChannel,
} from '../src/services/control-channel-store';

let passed = 0;
function ok(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ok ${passed} - ${name}`);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openrecapper-control-'));
const secretFile = path.join(workDir, 'control-secret');
const channelFile = path.join(workDir, 'control-channel.json');
process.env.CONTROL_CHANNEL_FILE = channelFile;

const GUILD = '900000000000000001';
const CHANNEL = '400000000000000001';
const OTHER_CHANNEL = '400000000000000002';

ok('1. allowed channels include the env channel and the provisioned ones', () => {
  const allowed = resolveAllowedChannelIds('111111111111111111', [
    '222222222222222222',
    '',
  ]);
  assert.deepStrictEqual([...allowed].sort(), [
    '111111111111111111',
    '222222222222222222',
  ]);
});

ok('2. no configured and no provisioned channel means "dormant"', () => {
  assert.strictEqual(resolveAllowedChannelIds('', []).size, 0);
  assert.strictEqual(resolveAllowedChannelIds(undefined, []).size, 0);
});

ok('3. a missing secret is generated once and persisted as 64 hex chars', () => {
  const logs: string[] = [];
  const generated = resolveControlSecret({
    envSecret: '',
    filePath: secretFile,
    logger: (message) => logs.push(message),
  });

  assert.match(generated, /^[0-9a-f]{64}$/, 'not 32 bytes hex');
  assert.strictEqual(fs.readFileSync(secretFile, 'utf8').trim(), generated);
  assert.ok(
    logs.some((line) => line.includes('control secret gerado em')),
    'missing generation log line',
  );
  assert.ok(!logs.some((line) => line.includes(generated)), 'secret leaked into logs');

  if (process.platform !== 'win32') {
    const mode = fs.statSync(secretFile).mode & 0o777;
    assert.strictEqual(mode, 0o600, `expected 0600, got ${mode.toString(8)}`);
  }
});

ok('4. the stored secret is stable across calls and cache resets', () => {
  const first = resolveControlSecret({ envSecret: '', filePath: secretFile });
  const second = resolveControlSecret({ envSecret: '', filePath: secretFile });
  resetControlSecretCache();
  const afterRestart = resolveControlSecret({ envSecret: '', filePath: secretFile });

  assert.strictEqual(first, second);
  assert.strictEqual(afterRestart, first);
});

ok('5. an existing secret file is reused, never regenerated', () => {
  const known = 'a'.repeat(64);
  const otherFile = path.join(workDir, 'preset-secret');
  fs.writeFileSync(otherFile, known + '\n', 'utf8');

  const resolved = resolveControlSecret({ envSecret: '', filePath: otherFile });
  assert.strictEqual(resolved, known);
  assert.strictEqual(fs.readFileSync(otherFile, 'utf8').trim(), known);
});

ok('6. an explicit env secret wins over the file', () => {
  const resolved = resolveControlSecret({
    envSecret: 'from-env',
    filePath: path.join(workDir, 'unused-secret'),
  });
  assert.strictEqual(resolved, 'from-env');
  assert.strictEqual(fs.existsSync(path.join(workDir, 'unused-secret')), false);
});

ok('7. channel store starts empty and persists a provisioned channel', () => {
  resetControlChannelCache();
  assert.strictEqual(getControlChannelForGuild(GUILD), null);
  assert.deepStrictEqual(getControlChannelIds(), []);

  const result = setControlChannel(GUILD, CHANNEL);
  assert.strictEqual(result.created, true);
  assert.strictEqual(result.changed, true);
  assert.strictEqual(getControlChannelForGuild(GUILD), CHANNEL);
  assert.deepStrictEqual(getControlChannelIds(), [CHANNEL]);

  const persisted = JSON.parse(fs.readFileSync(channelFile, 'utf8')) as {
    channels: Array<{ guildId: string; channelId: string }>;
  };
  assert.deepStrictEqual(
    persisted.channels.map((entry) => [entry.guildId, entry.channelId]),
    [[GUILD, CHANNEL]],
  );
});

ok('8. the store survives a reload from disk', () => {
  resetControlChannelCache();
  assert.strictEqual(getControlChannelForGuild(GUILD), CHANNEL);
});

ok('9. setting the same channel is idempotent, a different one replaces it', () => {
  const same = setControlChannel(GUILD, CHANNEL);
  assert.strictEqual(same.created, false);
  assert.strictEqual(same.changed, false);

  const replaced = setControlChannel(GUILD, OTHER_CHANNEL);
  assert.strictEqual(replaced.created, false);
  assert.strictEqual(replaced.changed, true);
  assert.strictEqual(getControlChannelForGuild(GUILD), OTHER_CHANNEL);
});

ok('10. invalid snowflakes are rejected', () => {
  assert.throws(() => setControlChannel('not-a-guild', CHANNEL), /Invalid Discord guild id/);
  assert.throws(() => setControlChannel(GUILD, '12345'), /Invalid Discord channel id/);
});

ok('11. clearing removes the guild entry', () => {
  assert.strictEqual(clearControlChannel(GUILD), true);
  assert.strictEqual(clearControlChannel(GUILD), false);
  assert.strictEqual(getControlChannelForGuild(GUILD), null);
});

ok('12. the bridge accepts any configured or provisioned channel id', () => {
  resetControlChannelCache();
  setControlChannel(GUILD, CHANNEL);
  const allowed = resolveAllowedChannelIds(undefined, getControlChannelIds());
  assert.ok(allowed.has(CHANNEL));
  assert.ok(!allowed.has(OTHER_CHANNEL));
});

fs.rmSync(workDir, { recursive: true, force: true });

console.log(`\n${passed} checks passed (test-control-stores)\n`);
