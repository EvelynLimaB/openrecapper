'use strict';

/**
 * Signing tests. Runs with plain Node, no Electron:
 *
 *   node test-sign.js
 */

const assert = require('node:assert');
const crypto = require('node:crypto');

const {
  base64UrlEncode,
  base64UrlDecode,
  encodeCommand,
  signSegment,
  splitCommand,
} = require('./main.js');

const SECRET = 'test-control-secret-0123456789abcdef';

const PAYLOAD = {
  v: 1,
  cmd: 'as',
  name: 'Kasane',
  at: 1733000000000,
  id: '11111111-2222-3333-4444-555555555555',
};

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}`);
    console.log(`       ${err && err.message ? err.message : err}`);
  }
}

console.log('encodeCommand');

// 1. Wire shape: "ocr:" + two dot-separated segments.
test('1. formato ocr:<payload>.<assinatura>', () => {
  const wire = encodeCommand(PAYLOAD, SECRET);
  assert.ok(wire.startsWith('ocr:'), 'deve começar com "ocr:"');
  const parts = splitCommand(wire);
  assert.ok(parts, 'deve ter exatamente um separador "." com dois segmentos');
  assert.ok(parts.segment.length > 0, 'segmento do payload vazio');
  assert.ok(parts.signature.length > 0, 'segmento da assinatura vazio');
  assert.strictEqual(wire.split('.').length, 2, 'deve haver exatamente um ponto');
});

// 2. base64url alphabet: no "+", "/" or "=" anywhere.
test('2. base64url sem +, / ou =', () => {
  const wire = encodeCommand(PAYLOAD, SECRET);
  assert.ok(!wire.includes('+'), 'não deve conter "+"');
  assert.ok(!wire.includes('/'), 'não deve conter "/"');
  assert.ok(!wire.includes('='), 'não deve conter padding "="');
  const { segment } = splitCommand(wire);
  assert.match(segment, /^[A-Za-z0-9_-]+$/, 'payload deve ser base64url');
  assert.match(splitCommand(wire).signature, /^[A-Za-z0-9_-]+$/, 'assinatura deve ser base64url');
  // Round-trip: the segment really is the JSON payload.
  assert.deepStrictEqual(JSON.parse(base64UrlDecode(segment).toString('utf8')), PAYLOAD);
});

// 3. Deterministic HMAC for the same payload and secret.
test('3. HMAC determinístico', () => {
  const first = encodeCommand(PAYLOAD, SECRET);
  const second = encodeCommand({ ...PAYLOAD }, SECRET);
  assert.strictEqual(first, second);
  const { segment, signature } = splitCommand(first);
  const expected = base64UrlEncode(crypto.createHmac('sha256', SECRET).update(segment).digest());
  assert.strictEqual(signature, expected, 'assinatura deve ser HMAC-SHA256 do segmento');
  // Same payload, same secret, same signature even through signSegment.
  assert.strictEqual(signSegment(segment, SECRET), signature);
});

// 4. A different secret produces a different signature.
test('4. segredo diferente → assinatura diferente', () => {
  const a = splitCommand(encodeCommand(PAYLOAD, SECRET));
  const b = splitCommand(encodeCommand(PAYLOAD, 'outro-secret-qualquer-0123456789'));
  assert.strictEqual(a.segment, b.segment, 'o payload não muda');
  assert.notStrictEqual(a.signature, b.signature, 'a assinatura deve mudar');
});

// 5. Tampering with the payload breaks the signature.
test('5. payload adulterado → assinatura não confere', () => {
  const { segment, signature } = splitCommand(encodeCommand(PAYLOAD, SECRET));
  assert.strictEqual(signSegment(segment, SECRET), signature, 'controle: assinatura válida');

  const tampered = JSON.parse(base64UrlDecode(segment).toString('utf8'));
  tampered.name = 'Mallory';
  const tamperedSegment = base64UrlEncode(Buffer.from(JSON.stringify(tampered), 'utf8'));
  assert.notStrictEqual(tamperedSegment, segment, 'o payload adulterado deve diferir');
  assert.notStrictEqual(
    signSegment(tamperedSegment, SECRET),
    signature,
    'a assinatura recalculada não deve conferir',
  );

  // Editing the signature also fails.
  const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
  assert.notStrictEqual(flipped, signSegment(segment, SECRET));
});

// 6. Empty secret throws.
test('6. secret vazio → lança', () => {
  assert.throws(() => encodeCommand(PAYLOAD, ''), /secret vazio/);
  assert.throws(() => encodeCommand(PAYLOAD, undefined), /secret vazio/);
  assert.throws(() => encodeCommand(PAYLOAD, null), /secret vazio/);
});

if (failures.length > 0) {
  console.error(`\n${failures.length} falha(s) de ${passed + failures.length} asserções.`);
  process.exitCode = 1;
} else {
  console.log(`\n${passed} asserções passaram.`);
}
