/**
 * `--register` mode detection.
 *
 * The flag must be recognised from argv alone (no Discord, no config) so an
 * image-only install can run:
 *
 *   node dist/index.js --register
 *
 * Run: npx tsx tests/test-register-mode.ts
 */

import assert from 'assert';
import { isRegisterMode, REGISTER_FLAG } from '../src/register-mode';
import { registerCommands, slashCommands } from '../src/register-commands';

let passed = 0;
function ok(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ok ${passed} - ${name}`);
}

ok('1. REGISTER_FLAG is --register', () => {
  assert.strictEqual(REGISTER_FLAG, '--register');
});

ok('2. detects the flag after the script path (container invocation)', () => {
  assert.strictEqual(
    isRegisterMode(['/usr/local/bin/node', '/app/dist/index.js', '--register']),
    true,
  );
});

ok('3. detects the flag in any position', () => {
  assert.strictEqual(isRegisterMode(['node', '--register', 'dist/index.js']), true);
  assert.strictEqual(isRegisterMode(['--register']), true);
});

ok('4. a normal boot is not register mode', () => {
  assert.strictEqual(isRegisterMode(['node', 'dist/index.js']), false);
  assert.strictEqual(isRegisterMode(['node', 'dist/index.js', '--verbose']), false);
});

ok('5. near-misses never trigger registration', () => {
  for (const token of ['--registers', '--register=1', 'register', '--REGISTER', '-register']) {
    assert.strictEqual(
      isRegisterMode(['node', 'dist/index.js', token]),
      false,
      `unexpectedly matched ${token}`,
    );
  }
});

ok('6. missing or malformed argv is not register mode', () => {
  assert.strictEqual(isRegisterMode([]), false);
  assert.strictEqual(isRegisterMode(undefined), false);
  assert.strictEqual(isRegisterMode(null), false);
});

ok('7. importing register-commands has no side effects and exposes the function', () => {
  // The module used to call validateConfig() and fire the REST request at
  // import time; if that came back, this import would have thrown or issued a
  // network call. It must only export.
  assert.strictEqual(typeof registerCommands, 'function');
  assert.ok(Array.isArray(slashCommands), 'slashCommands is not an array');
  assert.ok(slashCommands.length >= 11, `expected >= 11 commands, got ${slashCommands.length}`);
  const names = slashCommands.map((command) => (command as { name: string }).name);
  assert.ok(names.includes('record'), 'missing /record');
  assert.ok(names.includes('pair'), 'missing /pair');
  assert.strictEqual(new Set(names).size, names.length, 'duplicate command names');
});

console.log(`\n${passed} checks passed (test-register-mode)\n`);
