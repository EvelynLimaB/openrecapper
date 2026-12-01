'use strict';

/**
 * Accelerator module tests (pure, no Electron):
 *
 *   node test-accelerator.js
 */

const assert = require('node:assert');

const {
  acceleratorFromEvent,
  parseAccelerator,
  normalizeAccelerator,
  isValidAccelerator,
} = require('./accelerator.js');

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

const event = (props) => ({
  key: '',
  code: '',
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...props,
});

console.log('accelerator capture');

test('1. Control+Alt+1 a partir de Digit1', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: '1', code: 'Digit1', ctrlKey: true, altKey: true })),
    'Control+Alt+1',
  );
});

test('2. letra em maiúsculo', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: 'd', ctrlKey: true, shiftKey: true })),
    'Control+Shift+D',
  );
});

test('3. F9 sozinho é aceito', () => {
  assert.strictEqual(acceleratorFromEvent(event({ key: 'F9', code: 'F9' })), 'F9');
});

test('4. 1 sozinho continua capturando', () => {
  assert.strictEqual(acceleratorFromEvent(event({ key: '1', code: 'Digit1' })), null);
});

test('5. modificador sozinho continua capturando', () => {
  assert.strictEqual(acceleratorFromEvent(event({ key: 'Control', code: 'ControlLeft' })), null);
});

test('6. Escape cancela', () => {
  assert.strictEqual(acceleratorFromEvent(event({ key: 'Escape', code: 'Escape' })), 'CANCEL');
});

test('7. Backspace desativa', () => {
  assert.strictEqual(acceleratorFromEvent(event({ key: 'Backspace', code: 'Backspace' })), '');
});

test('8. ArrowUp vira Up', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: 'ArrowUp', code: 'ArrowUp', altKey: true })),
    'Alt+Up',
  );
});

test('9. espaço vira Space', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: ' ', code: 'Space', ctrlKey: true })),
    'Control+Space',
  );
});

test('10. Numpad vira num1', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: '1', code: 'Numpad1', ctrlKey: true })),
    'Control+num1',
  );
});

test('11. isValidAccelerator', () => {
  assert.strictEqual(isValidAccelerator(''), false);
  assert.strictEqual(isValidAccelerator('Control+Alt+1'), true);
  assert.strictEqual(isValidAccelerator('F5'), true);
  assert.strictEqual(isValidAccelerator('1'), false);
});

test('12. normalizeAccelerator canonicaliza', () => {
  assert.strictEqual(normalizeAccelerator('ctrl+alt+1'), 'Control+Alt+1');
});

test('13. tecla morta e IME continuam capturando', () => {
  assert.strictEqual(acceleratorFromEvent(event({ key: 'Dead', code: 'KeyE', ctrlKey: true })), null);
  assert.strictEqual(acceleratorFromEvent(event({ key: 'Process', code: 'KeyA' })), null);
  assert.strictEqual(acceleratorFromEvent(event({ key: 'Unidentified', code: '' })), null);
});

test('14. Super/Command e ordem canônica', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: 'k', code: 'KeyK', shiftKey: true, metaKey: true })),
    'Shift+Super+K',
  );
  assert.strictEqual(normalizeAccelerator('command+shift+k'), 'Shift+Super+K');
});

test('15. Delete com modificador ainda desativa', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: 'Delete', code: 'Delete', ctrlKey: true })),
    '',
  );
});

test('16. normalizeAccelerator devolve o original quando inválido', () => {
  assert.strictEqual(normalizeAccelerator('  Hyper+1  '), 'Hyper+1');
  assert.strictEqual(normalizeAccelerator(''), '');
});

console.log('\nnumpad');

test('17. NumpadAdd com Ctrl vira numadd', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: '+', code: 'NumpadAdd', ctrlKey: true })),
    'Control+numadd',
  );
});

test('18. NumpadSubtract com Ctrl vira numsub', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: '-', code: 'NumpadSubtract', ctrlKey: true })),
    'Control+numsub',
  );
});

test('19. NumpadDecimal vira numdec (com e sem NumLock)', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: 'Delete', code: 'NumpadDecimal', ctrlKey: true })),
    'Control+numdec',
  );
  assert.strictEqual(
    acceleratorFromEvent(event({ key: '.', code: 'NumpadDecimal', ctrlKey: true })),
    'Control+numdec',
  );
});

test('20. Numpad1 com key End vira num1', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: 'End', code: 'Numpad1', ctrlKey: true })),
    'Control+num1',
  );
});

test('21. Numpad8 com key ArrowUp e Alt vira num8', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: 'ArrowUp', code: 'Numpad8', altKey: true })),
    'Alt+num8',
  );
});

test('22. parseAccelerator aceita e canonicaliza numpad', () => {
  assert.strictEqual(parseAccelerator('ctrl+numadd').accelerator, 'Control+numadd');
  assert.strictEqual(normalizeAccelerator('CTRL+NUMDEC'), 'Control+numdec');
  assert.strictEqual(normalizeAccelerator('alt+nummult'), 'Alt+nummult');
  assert.strictEqual(normalizeAccelerator('shift+ctrl+numdiv'), 'Control+Shift+numdiv');
});

test('23. NumLock ligado: Numpad1 nao vira Control+1', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: '1', code: 'Numpad1', ctrlKey: true })),
    'Control+num1',
  );
});

test('24. NumpadEnter continua Enter', () => {
  assert.strictEqual(
    acceleratorFromEvent(event({ key: 'Enter', code: 'NumpadEnter', ctrlKey: true })),
    'Control+Enter',
  );
});

if (failures.length > 0) {
  console.log(`\n${failures.length} falha(s), ${passed} teste(s) ok`);
  process.exit(1);
}

console.log(`\n${passed} teste(s) ok`);
