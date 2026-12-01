import assert from 'assert';
import {
  buildPairCode,
  buildPairPayload,
  decodePairCode,
  PAIR_CODE_PREFIX,
  MAX_PAIR_SLOTS,
  PairPayload,
} from '../src/commands/pair';

let passed = 0;
function ok(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ok ${passed} - ${name}`);
}

const SECRET = 'k3y-9f8e7d6c5b4a39281706f5e4d3c2b1a0';
const WEBHOOK = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnop';

const baseCharacters = [
  { name: 'Kasane', color: '#3498DB' },
  { name: 'Shiki', color: '#F1C40F' },
  { name: 'Conrad', color: '#000000' },
];

function baseInput(overrides: Partial<Parameters<typeof buildPairPayload>[0]> = {}) {
  return {
    webhookUrl: WEBHOOK,
    secret: SECRET,
    channelId: '400000000000000001',
    guildId: '900000000000000001',
    dmUserId: '200000000000000001',
    characters: baseCharacters,
    ...overrides,
  };
}

const code = buildPairCode(baseInput());

ok('1. code starts with the ocrpair: prefix', () => {
  assert.ok(code.startsWith(PAIR_CODE_PREFIX), `missing prefix: ${code.slice(0, 20)}`);
  assert.strictEqual(code.slice(0, PAIR_CODE_PREFIX.length), 'ocrpair:');
});

ok('2. base64url body has no +, / or =', () => {
  const body = code.slice(PAIR_CODE_PREFIX.length);
  assert.ok(body.length > 0, 'empty body');
  assert.ok(!body.includes('+'), 'body contains +');
  assert.ok(!body.includes('/'), 'body contains /');
  assert.ok(!body.includes('='), 'body contains =');
  assert.ok(/^[A-Za-z0-9_-]+$/.test(body), 'body is not base64url');
});

ok('3. round-trip decodes to an equivalent payload', () => {
  const decoded = decodePairCode(code);
  const expected = buildPairPayload(baseInput());
  assert.deepStrictEqual(decoded, expected);
  assert.strictEqual(decoded.v, 1);
  assert.strictEqual(decoded.webhookUrl, WEBHOOK);
  assert.strictEqual(decoded.secret, SECRET);
  assert.strictEqual(decoded.channelId, '400000000000000001');
  assert.strictEqual(decoded.guildId, '900000000000000001');
  assert.strictEqual(decoded.dmUserId, '200000000000000001');
});

ok('4. slots are capped at 9 and numbered from 1', () => {
  const characters = Array.from({ length: 15 }, (_, index) => ({
    name: `Char${index + 1}`,
    color: '#FFFFFF',
  }));
  const decoded = decodePairCode(buildPairCode(baseInput({ characters })));

  assert.strictEqual(decoded.slots.length, MAX_PAIR_SLOTS);
  assert.strictEqual(decoded.slots.length, 9);
  assert.deepStrictEqual(
    decoded.slots.map((slot) => slot.slot),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.strictEqual(decoded.slots[0].name, 'Char1');
  assert.strictEqual(decoded.slots[8].name, 'Char9');
});

ok('5. webhookUrl: null is preserved', () => {
  const decoded = decodePairCode(buildPairCode(baseInput({ webhookUrl: null })));
  assert.strictEqual(decoded.webhookUrl, null);
  assert.ok('webhookUrl' in decoded, 'webhookUrl key missing');
});

ok('6. dmUserId: null is preserved', () => {
  const decoded = decodePairCode(buildPairCode(baseInput({ dmUserId: null })));
  assert.strictEqual(decoded.dmUserId, null);
  assert.ok('dmUserId' in decoded, 'dmUserId key missing');
});

ok('7. non-ASCII character names survive the UTF-8 round-trip', () => {
  const name = 'Céline 日本語 🎲';
  const decoded = decodePairCode(
    buildPairCode(baseInput({ characters: [{ name, color: '#E74C3C' }] })),
  );
  assert.strictEqual(decoded.slots[0].name, name);
  assert.strictEqual(decoded.slots[0].color, '#E74C3C');
});

ok('8. the secret never appears in clear text, only inside the base64', () => {
  const payload: PairPayload = decodePairCode(code);
  assert.strictEqual(payload.secret, SECRET);
  assert.ok(!code.includes(SECRET), 'secret leaked outside the encoded body');
  assert.ok(!code.includes('webhooks'), 'webhook URL leaked in clear text');
  // It must still be recoverable from the encoded body.
  assert.ok(Buffer.from(code, 'utf8').length > PAIR_CODE_PREFIX.length + SECRET.length);
});

console.log(`\n${passed} checks passed (test-pair-code)\n`);
