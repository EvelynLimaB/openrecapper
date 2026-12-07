'use strict';

/**
 * Setup-code + hotkey logic tests. Runs with plain Node, no Electron:
 *
 *   node test-app-logic.js
 */

const assert = require('node:assert');

const {
  DEFAULT_HOTKEYS,
  base64UrlEncode,
  parsePairCode,
  applyPairCode,
  normalizeConfig,
  normalizeAccelerator,
  validateShortcutSet,
  swapSlots,
  findFreeAccelerator,
  buildNpcCommand,
  hudHeightForSlots,
  hudHeightFor,
  HUD_COMPACT_HEIGHT,
  sceneFor,
  activeSceneOf,
  cycleScene,
  findDuplicateNames,
  secretStorageMode,
  prepareConfigForDisk,
  readSecretFromDisk,
} = require('./main.js');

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

/** Build the exact string the bot's `/pair` produces. */
function makeCode(payload, withPrefix = true) {
  const segment = base64UrlEncode(Buffer.from(JSON.stringify(payload), 'utf8'));
  return withPrefix ? `ocrpair:${segment}` : segment;
}

const WEBHOOK = 'https://discord.com/api/webhooks/1234567890/token-abc_XYZ';

const GOOD = {
  v: 1,
  webhookUrl: WEBHOOK,
  secret: 's3cr3t-value-0123456789',
  channelId: '111111111111111111',
  guildId: '222222222222222222',
  dmUserId: '333333333333333333',
  slots: [
    { slot: 1, name: 'Kasane', color: '#3498db' },
    { slot: 2, name: 'Aoi', color: '#E74C3C' },
  ],
};

console.log('parsePairCode');

// 1. A hand-built code decodes back into its fields.
test('1. decodifica código gerado à mão', () => {
  const parsed = parsePairCode(makeCode(GOOD));
  assert.strictEqual(parsed.ok, true, parsed.message);
  const data = parsed.data;
  assert.strictEqual(data.v, 1);
  assert.strictEqual(data.webhookUrl, WEBHOOK);
  assert.strictEqual(data.secret, GOOD.secret);
  assert.strictEqual(data.channelId, GOOD.channelId);
  assert.strictEqual(data.guildId, GOOD.guildId);
  assert.strictEqual(data.dmUserId, GOOD.dmUserId);
  assert.deepStrictEqual(data.slots, [
    { slot: 1, name: 'Kasane', color: '#3498DB' },
    { slot: 2, name: 'Aoi', color: '#E74C3C' },
  ]);
});

// 2. The "ocrpair:" prefix is optional.
test('2. aceita sem o prefixo ocrpair:', () => {
  const withPrefix = parsePairCode(makeCode(GOOD, true));
  const without = parsePairCode(makeCode(GOOD, false));
  assert.strictEqual(without.ok, true, without.message);
  assert.deepStrictEqual(without.data, withPrefix.data);
  // Surrounding whitespace and wrapped lines are tolerated.
  const messy = parsePairCode(`  ${makeCode(GOOD, true).slice(0, 12)}\n${makeCode(GOOD, true).slice(12)}  `);
  assert.strictEqual(messy.ok, true, messy.message);
});

// 3. Another version is refused.
test('3. rejeita v diferente de 1', () => {
  const parsed = parsePairCode(makeCode({ ...GOOD, v: 2 }));
  assert.strictEqual(parsed.ok, false);
  assert.match(parsed.message, /Versão/);
});

// 4. Empty secret is refused.
test('4. rejeita secret vazio', () => {
  assert.strictEqual(parsePairCode(makeCode({ ...GOOD, secret: '' })).ok, false);
  assert.strictEqual(parsePairCode(makeCode({ ...GOOD, secret: '   ' })).ok, false);
  const { secret, ...withoutSecret } = GOOD;
  assert.strictEqual(parsePairCode(makeCode(withoutSecret)).ok, false);
});

// 5. Slot numbers outside 1..9 are refused.
test('5. rejeita slot fora de 1..9', () => {
  assert.strictEqual(
    parsePairCode(makeCode({ ...GOOD, slots: [{ slot: 0, name: 'Zero', color: '#3498DB' }] })).ok,
    false,
  );
  assert.strictEqual(
    parsePairCode(makeCode({ ...GOOD, slots: [{ slot: 10, name: 'Dez', color: '#3498DB' }] })).ok,
    false,
  );
  assert.strictEqual(
    parsePairCode(makeCode({ ...GOOD, slots: [{ slot: 1.5, name: 'Meio', color: '#3498DB' }] })).ok,
    false,
  );
});

// 6. Colours are normalised to upper case (#rrggbb -> #RRGGBB).
test('6. normaliza cor minúscula para maiúscula', () => {
  const parsed = parsePairCode(makeCode({ ...GOOD, slots: [{ slot: 4, name: 'Yue', color: '#0f9d58' }] }));
  assert.strictEqual(parsed.ok, true, parsed.message);
  assert.strictEqual(parsed.data.slots[0].color, '#0F9D58');
});

// Extra: malformed input never throws.
test('6b. código inválido não lança', () => {
  for (const bad of ['', '   ', 'ocrpair:', 'ocrpair:!!!!', 'ocrpair:' + base64UrlEncode(Buffer.from('nao-json')), null, 42]) {
    const parsed = parsePairCode(bad);
    assert.strictEqual(parsed.ok, false);
    assert.strictEqual(typeof parsed.message, 'string');
  }
});

console.log('\naccelerators');

// 7b. Manual entry: the field accepts aliases/case and rejects a bare key.
test('7b. parser do campo manual (Ctrl+Alt+1)', () => {
  const Acc = require('./accelerator.js');
  assert.deepStrictEqual(Acc.parseAccelerator('Ctrl+Alt+1'), {
    ok: true,
    accelerator: 'Control+Alt+1',
  });
  assert.deepStrictEqual(Acc.parseAccelerator('control+alt+1'), {
    ok: true,
    accelerator: 'Control+Alt+1',
  });
  assert.strictEqual(Acc.parseAccelerator('1').ok, false);
  assert.strictEqual(Acc.parseAccelerator('').ok, false);
  assert.strictEqual(Acc.parseAccelerator('   ').ok, false);
});

// 7. Accelerator validation: modifiers + key, no duplicates.
test('7. valida atalho (aceita, vazio, sem modificador, duplicata)', () => {
  const ok = normalizeAccelerator('Control+Alt+1');
  assert.strictEqual(ok.ok, true, ok.message);
  assert.strictEqual(ok.accelerator, 'Control+Alt+1');

  assert.strictEqual(normalizeAccelerator('').ok, false);
  assert.strictEqual(normalizeAccelerator('   ').ok, false);
  assert.strictEqual(normalizeAccelerator('1').ok, false);
  assert.match(normalizeAccelerator('1').message, /modificador/);
  assert.strictEqual(normalizeAccelerator('F5').ok, true);
  assert.strictEqual(normalizeAccelerator('Hyper+1').ok, false);
  assert.strictEqual(normalizeAccelerator('Control+').ok, false);

  // Aliases and case are canonicalised, so the comparison is case-insensitive.
  assert.strictEqual(normalizeAccelerator('ctrl+alt+1').accelerator, 'Control+Alt+1');
  assert.strictEqual(normalizeAccelerator('command+shift+k').accelerator, 'Shift+Super+K');

  const clean = validateShortcutSet(
    [{ slot: 1, name: 'Kasane', accelerator: 'Control+Alt+1' }],
    { dm: 'Control+Alt+0', npc: 'Control+Alt+N', resend: 'Control+Alt+R' },
  );
  assert.strictEqual(clean.ok, true, clean.message);

  const duplicated = validateShortcutSet(
    [
      { slot: 1, name: 'Kasane', accelerator: 'Control+Alt+1' },
      { slot: 2, name: 'Aoi', accelerator: 'control+alt+1' },
    ],
    { dm: 'Control+Alt+0', npc: 'Control+Alt+N', resend: 'Control+Alt+R' },
  );
  assert.strictEqual(duplicated.ok, false);
  assert.match(duplicated.message, /duplicado/i);

  const clashWithHotkey = validateShortcutSet(
    [{ slot: 1, name: 'Kasane', accelerator: 'Control+Alt+R' }],
    { dm: 'Control+Alt+0', npc: 'Control+Alt+N', resend: 'Control+Alt+R' },
  );
  assert.strictEqual(clashWithHotkey.ok, false);
});

console.log('\nconfig migration');

// 8. A legacy config (no accelerator/hotkeys) gains the defaults, losing nothing.
test('8. migra config antiga sem perder dados', () => {
  const legacy = {
    webhookUrl: 'https://discord.com/api/webhooks/9/token',
    secret: 'legacy-secret',
    slots: [
      { slot: 3, name: 'Mira', color: '#abcdef' },
      { slot: 1, name: 'Kasane', color: '#3498DB' },
    ],
    activeSlot: 3,
    alwaysOnTop: false,
  };
  const config = normalizeConfig(legacy);

  assert.strictEqual(config.webhookUrl, legacy.webhookUrl);
  assert.strictEqual(config.secret, legacy.secret);
  assert.strictEqual(config.activeSlot, 3);
  assert.strictEqual(config.alwaysOnTop, false);
  assert.deepStrictEqual(
    config.slots.map((s) => ({ slot: s.slot, name: s.name, color: s.color })),
    [
      { slot: 1, name: 'Kasane', color: '#3498DB' },
      { slot: 3, name: 'Mira', color: '#ABCDEF' },
    ],
  );
  assert.deepStrictEqual(
    config.slots.map((s) => s.accelerator),
    ['Control+Alt+1', 'Control+Alt+3'],
  );
  assert.deepStrictEqual(config.hotkeys, DEFAULT_HOTKEYS);
  assert.strictEqual(config.dmUserId, '');
});

// Extra: applying a pair code keeps an existing webhook when the code has none.
test('8b. applyPairCode mantém webhook quando vem null', () => {
  const base = normalizeConfig({
    webhookUrl: WEBHOOK,
    secret: 'old-secret',
    slots: [{ slot: 7, name: 'Velho', color: '#123456', accelerator: 'Control+Shift+7' }],
  });
  const parsed = parsePairCode(makeCode({ ...GOOD, webhookUrl: null }));
  assert.strictEqual(parsed.ok, true, parsed.message);
  const next = applyPairCode(base, parsed.data);

  assert.strictEqual(next.webhookUrl, WEBHOOK);
  assert.strictEqual(next.secret, GOOD.secret);
  assert.strictEqual(next.dmUserId, GOOD.dmUserId);
  assert.strictEqual(next.activeSlot, 1);
  assert.deepStrictEqual(
    next.slots.map((s) => s.slot),
    [1, 2],
  );
  // Slot 1 did not exist before, so it takes the default accelerator.
  assert.strictEqual(next.slots[0].accelerator, 'Control+Alt+1');
  assert.strictEqual(validateShortcutSet(next.slots, next.hotkeys).ok, true);
});

console.log('\nhud config');

// Extra: a legacy config (v1, no hud) gains the HUD defaults.
test('8c. migra config antiga com hud padrao', () => {
  const legacy = {
    webhookUrl: WEBHOOK,
    secret: 'legacy-secret',
    slots: [{ slot: 1, name: 'Kasane', color: '#3498DB' }],
  };
  const config = normalizeConfig(legacy);
  assert.deepStrictEqual(config.hud, {
    enabled: true,
    position: 'bottom-right',
    hideAfterMs: 3000,
    compact: false,
  });
});

// Extra: a valid hud block is preserved untouched.
test('8d. normalizeConfig preserva hud valido', () => {
  const config = normalizeConfig({
    slots: [{ slot: 1, name: 'Kasane', color: '#3498DB' }],
    hud: { enabled: false, position: 'top-left', hideAfterMs: 5000 },
  });
  assert.deepStrictEqual(config.hud, {
    enabled: false,
    position: 'top-left',
    hideAfterMs: 5000,
    compact: false,
  });
});

// Extra: invalid hud values fall back to defaults / are clamped.
test('8e. normalizeConfig corrige hud invalido', () => {
  const config = normalizeConfig({
    slots: [{ slot: 1, name: 'Kasane', color: '#3498DB' }],
    hud: { enabled: 'yes', position: 'middle', hideAfterMs: 999999 },
  });
  assert.strictEqual(config.hud.enabled, true);
  assert.strictEqual(config.hud.position, 'bottom-right');
  assert.strictEqual(config.hud.hideAfterMs, 10000);

  const tooSmall = normalizeConfig({ hud: { hideAfterMs: 0 } });
  assert.strictEqual(tooSmall.hud.hideAfterMs, 1000);

  const notAnObject = normalizeConfig({ hud: 'nope' });
  assert.deepStrictEqual(notAnObject.hud, {
    enabled: true,
    position: 'bottom-right',
    hideAfterMs: 3000,
    compact: false,
  });
});

console.log('\nshortcut capture state');

const Accelerator = require('./accelerator.js');

// 9. begin() activates; a modifier keeps capturing.
test('9. begin ativa e modificador mantém', () => {
  const capture = Accelerator.createCaptureState();
  capture.begin();
  assert.strictEqual(capture.isActive(), true);
  const result = capture.handle({ key: 'Control', code: 'ControlLeft', ctrlKey: true });
  assert.deepStrictEqual(result, { action: 'keep' });
  assert.strictEqual(capture.isActive(), true);
});

// 10. Escape cancels and deactivates.
test('10. Escape devolve cancel e desativa', () => {
  const capture = Accelerator.createCaptureState();
  capture.begin();
  assert.deepStrictEqual(capture.handle({ key: 'Escape', code: 'Escape' }), { action: 'cancel' });
  capture.cancel();
  assert.strictEqual(capture.isActive(), false);
});

// 11. Backspace commits an empty accelerator (shortcut disabled).
test('11. Backspace devolve commit com string vazia', () => {
  const capture = Accelerator.createCaptureState();
  capture.begin();
  assert.deepStrictEqual(capture.handle({ key: 'Backspace', code: 'Backspace' }), {
    action: 'commit',
    accelerator: '',
  });
});

// 12. A valid combination commits the canonical accelerator.
test('12. combinação válida devolve commit', () => {
  const capture = Accelerator.createCaptureState();
  capture.begin();
  const result = capture.handle({
    key: '5',
    code: 'Digit5',
    ctrlKey: true,
    altKey: true,
    shiftKey: true,
  });
  assert.deepStrictEqual(result, { action: 'commit', accelerator: 'Control+Alt+Shift+5' });
});

// 13. cancel() deactivates; later events keep.
test('13. cancel desativa', () => {
  const capture = Accelerator.createCaptureState();
  capture.begin();
  capture.cancel();
  assert.strictEqual(capture.isActive(), false);
  assert.deepStrictEqual(capture.handle({ key: 'Escape' }), { action: 'keep' });
});

// 14. finish() deactivates and emits the commit exactly once.
test('14. finish desativa e não emite duas vezes', () => {
  const capture = Accelerator.createCaptureState();
  capture.begin();
  assert.deepStrictEqual(capture.finish('Control+Alt+5'), {
    action: 'commit',
    accelerator: 'Control+Alt+5',
  });
  assert.strictEqual(capture.isActive(), false);
  assert.deepStrictEqual(capture.finish('Control+Alt+6'), { action: 'keep' });
});

// 15. begin() twice does not duplicate state; one capture, one commit.
test('15. begin duas vezes não duplica estado', () => {
  const capture = Accelerator.createCaptureState();
  capture.begin();
  capture.begin();
  assert.strictEqual(capture.isActive(), true);
  assert.deepStrictEqual(capture.finish('Control+Alt+7'), {
    action: 'commit',
    accelerator: 'Control+Alt+7',
  });
  assert.deepStrictEqual(capture.finish('Control+Alt+8'), { action: 'keep' });
});

console.log('\nroster: troca de atalhos e reordenação');

// 16. Exchanging two shortcuts yields a valid set (no self-deadlock).
test('16. conjunto com atalhos trocados é válido', () => {
  const swapped = validateShortcutSet(
    [
      { slot: 1, name: 'Kaede', accelerator: 'Control+Alt+2' },
      { slot: 2, name: 'Aoi', accelerator: 'Control+Alt+1' },
    ],
    DEFAULT_HOTKEYS,
  );
  assert.strictEqual(swapped.ok, true, swapped.message);
});

// 17. Two shortcuts on the same accelerator are still refused.
test('17. duplicata real é reprovada', () => {
  const duplicated = validateShortcutSet(
    [
      { slot: 1, name: 'Kaede', accelerator: 'Control+Alt+1' },
      { slot: 2, name: 'Aoi', accelerator: 'Control+Alt+1' },
    ],
    DEFAULT_HOTKEYS,
  );
  assert.strictEqual(duplicated.ok, false);
  assert.match(duplicated.message, /duplicado/i);
});

// 18. swapSlots moves name/colour and keeps slot + accelerator in place.
test('18. swapSlots troca nome/cor e mantém slot/atalho', () => {
  const slots = [
    { slot: 1, name: 'Kaede', color: '#111111', accelerator: 'Control+Alt+1' },
    { slot: 2, name: 'Aoi', color: '#222222', accelerator: 'Control+Alt+2' },
  ];
  const swapped = swapSlots(slots, 1, 2);
  assert.deepStrictEqual(swapped, [
    { slot: 1, name: 'Aoi', color: '#222222', accelerator: 'Control+Alt+1' },
    { slot: 2, name: 'Kaede', color: '#111111', accelerator: 'Control+Alt+2' },
  ]);
  // Pure: the input array is untouched.
  assert.strictEqual(slots[0].name, 'Kaede');
  assert.strictEqual(slots[1].name, 'Aoi');
});

// 19. Unknown or equal slots leave the roster untouched (but still a copy).
test('19. swapSlots em índices inválidos não altera nada', () => {
  const slots = [
    { slot: 1, name: 'Kaede', color: '#111111', accelerator: 'Control+Alt+1' },
    { slot: 2, name: 'Aoi', color: '#222222', accelerator: 'Control+Alt+2' },
  ];
  const expected = slots.map((slot) => ({ ...slot }));
  assert.deepStrictEqual(swapSlots(slots, 1, 9), expected);
  assert.deepStrictEqual(swapSlots(slots, 7, 8), expected);
  assert.deepStrictEqual(swapSlots(slots, 1, 1), expected);

  const copy = swapSlots(slots, 1, 9);
  assert.notStrictEqual(copy, slots, 'retorna uma cópia, não o mesmo array');
});

// 20. preferred number taken -> the next free number, here Control+Alt+2.
test('20. findFreeAccelerator evita o número ocupado', () => {
  const slots = [{ slot: 1, name: 'Kaede', color: '#111111', accelerator: 'Control+Alt+1' }];
  assert.strictEqual(findFreeAccelerator(slots, DEFAULT_HOTKEYS, 1), 'Control+Alt+2');
});

// 21. 1..9 all taken -> '' (shortcut disabled).
test('21. findFreeAccelerator desativa quando 1..9 estão ocupados', () => {
  const slots = [];
  for (let n = 1; n <= 9; n += 1) {
    slots.push({ slot: n, name: `P${n}`, color: '#111111', accelerator: `Control+Alt+${n}` });
  }
  assert.strictEqual(findFreeAccelerator(slots, DEFAULT_HOTKEYS, 4), '');
});

// 22. Control+Alt+0 is the DM hotkey and is never offered.
test('22. findFreeAccelerator nunca devolve Control+Alt+0', () => {
  assert.strictEqual(findFreeAccelerator([], DEFAULT_HOTKEYS, 0), 'Control+Alt+1');
  const slots = [];
  for (let n = 1; n <= 9; n += 1) {
    slots.push({ slot: n, name: `P${n}`, color: '#111111', accelerator: `Control+Alt+${n}` });
  }
  assert.strictEqual(findFreeAccelerator(slots, DEFAULT_HOTKEYS, 0), '');
  for (const preferred of [1, 5, 9]) {
    assert.notStrictEqual(
      findFreeAccelerator([], DEFAULT_HOTKEYS, preferred),
      'Control+Alt+0',
    );
  }
});

// 23. A slot whose accelerator the GM disabled stays disabled after a pair.
test('23. applyPairCode preserva atalho desativado ("")', () => {
  const base = normalizeConfig({
    webhookUrl: WEBHOOK,
    secret: 'old-secret',
    slots: [{ slot: 1, name: 'Velho', color: '#123456', accelerator: '' }],
  });
  assert.strictEqual(base.slots[0].accelerator, '');
  const parsed = parsePairCode(makeCode(GOOD));
  assert.strictEqual(parsed.ok, true, parsed.message);
  const next = applyPairCode(base, parsed.data);
  assert.strictEqual(next.slots[0].accelerator, '');
  // The new slot 2 still gets its default accelerator.
  assert.strictEqual(next.slots[1].accelerator, 'Control+Alt+2');
  assert.strictEqual(validateShortcutSet(next.slots, next.hotkeys).ok, true);
});

// 24. A pair code without dmUserId keeps the configured one.
test('24. applyPairCode mantem dmUserId quando o codigo nao traz o campo', () => {
  const base = normalizeConfig({
    webhookUrl: WEBHOOK,
    secret: 'old-secret',
    dmUserId: '999999999999999999',
    slots: [{ slot: 1, name: 'Velho', color: '#123456' }],
  });
  const { dmUserId, ...withoutDm } = GOOD;
  const parsed = parsePairCode(makeCode(withoutDm));
  assert.strictEqual(parsed.ok, true, parsed.message);
  const next = applyPairCode(base, parsed.data);
  assert.strictEqual(next.dmUserId, '999999999999999999');
});

// 25. Whitespace-only secret does not count as configured.
test('25. normalizeConfig descarta secret so de espacos', () => {
  assert.strictEqual(normalizeConfig({ secret: '   ' }).secret, '');
  assert.strictEqual(normalizeConfig({ secret: '  abc  ' }).secret, 'abc');
  assert.strictEqual(normalizeConfig({ secret: 42 }).secret, '');
});

console.log('\nNPC atômico');

// 26. A new NPC is one `create` command carrying the colour and instant.
test('26. buildNpcCommand gera create com color e at', () => {
  assert.deepStrictEqual(
    buildNpcCommand({ name: 'Kasane', color: '#3498DB', at: 1234, id: 'uuid-1' }),
    { v: 1, cmd: 'create', name: 'Kasane', color: '#3498DB', at: 1234, id: 'uuid-1' },
  );
  const generated = buildNpcCommand({ name: 'Aoi', color: '#E74C3C' });
  assert.strictEqual(generated.cmd, 'create');
  assert.strictEqual(generated.name, 'Aoi');
  assert.strictEqual(generated.color, '#E74C3C');
  assert.strictEqual(typeof generated.at, 'number');
  assert.strictEqual(typeof generated.id, 'string');
  assert.ok(generated.id.length > 0);
});

console.log('\nHUD: altura por slots');

// 27. One slot keeps 160; nine grow (and never pass the 260 ceiling).
test('27. hudHeightForSlots cresce e respeita 160..260', () => {
  assert.strictEqual(hudHeightForSlots(1), 160);
  assert.strictEqual(hudHeightForSlots(0), 160);
  const nine = hudHeightForSlots(9);
  assert.ok(nine > 160, `9 slots deveriam passar de 160 (foi ${nine})`);
  assert.ok(nine <= 260, `9 slots deveriam caber em 260 (foi ${nine})`);
  assert.strictEqual(hudHeightForSlots(100), 260);
  // Monotonic: each extra slot adds a row until the cap.
  assert.ok(hudHeightForSlots(3) > hudHeightForSlots(2));
});

console.log('\nnomes duplicados');

// 28. Duplicates ignore case and surrounding whitespace.
test('28. findDuplicateNames detecta Kasane/kasane e aceita distintos', () => {
  assert.deepStrictEqual(
    findDuplicateNames([{ name: 'Kasane ' }, { name: 'kasane' }]),
    ['Kasane'],
  );
  assert.deepStrictEqual(
    findDuplicateNames([{ name: 'Kasane' }, { name: 'Aoi' }, { name: 'Yue' }]),
    [],
  );
  assert.deepStrictEqual(
    findDuplicateNames([{ name: ' Kasane ' }, { name: 'Aoi' }, { name: 'KASANE' }]),
    ['Kasane'],
  );
  assert.deepStrictEqual(findDuplicateNames([]), []);
});

console.log('\nsecret no disco');

/** Stand-in for Electron safeStorage: reversible, no real crypto needed. */
const stubSafeStorage = {
  encrypt: (secret) => Buffer.from(`enc:${secret}`, 'utf8').toString('base64'),
  decrypt: (encoded) =>
    Buffer.from(encoded, 'base64').toString('utf8').replace(/^enc:/, ''),
};

// 29. With encryption available the disk holds `secretEnc` and no plaintext.
test('29. secret cifrado quando safeStorage disponível (round-trip)', () => {
  assert.strictEqual(secretStorageMode(true, 'abc'), 'encrypted');
  assert.strictEqual(secretStorageMode(false, 'abc'), 'plain');
  assert.strictEqual(secretStorageMode(true, ''), 'empty');

  const config = { webhookUrl: WEBHOOK, secret: 's3cr3t-value', slots: [], activeSlot: 1 };
  const disk = prepareConfigForDisk(config, {
    available: true,
    encrypt: stubSafeStorage.encrypt,
  });
  assert.strictEqual(disk.secretEnc, stubSafeStorage.encrypt('s3cr3t-value'));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(disk, 'secret'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(disk, 'secretPlain'), false);
  // The source object keeps its plaintext for this process's lifetime only.
  assert.strictEqual(config.secret, 's3cr3t-value');

  const reloaded = JSON.parse(JSON.stringify(disk));
  assert.strictEqual(
    readSecretFromDisk(reloaded, { available: true, decrypt: stubSafeStorage.decrypt }),
    's3cr3t-value',
  );
});

// 30. Without encryption the text stays, flagged so the UI can warn.
test('30. secretPlain quando safeStorage indisponível', () => {
  const config = { secret: 'legacy-secret', slots: [] };
  const disk = prepareConfigForDisk(config, { available: false });
  assert.strictEqual(disk.secret, 'legacy-secret');
  assert.strictEqual(disk.secretPlain, true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(disk, 'secretEnc'), false);

  assert.strictEqual(
    readSecretFromDisk(disk, { available: false }),
    'legacy-secret',
  );

  // An empty secret writes neither field.
  const empty = prepareConfigForDisk({ secret: '' }, { available: true });
  assert.deepStrictEqual(empty, {});
});

console.log('\ncenas');

// 31. A 1.1.0 config (flat slots + activeSlot) becomes the `main` scene.
test('31. migra 1.1.0 (slots+activeSlot) para a cena main', () => {
  const legacy = {
    secret: 'legacy-secret',
    slots: [
      { slot: 2, name: 'Aoi', color: '#E74C3C', accelerator: 'Control+Shift+9' },
      { slot: 1, name: 'Kasane', color: '#3498DB', accelerator: '' },
    ],
    activeSlot: 2,
  };
  const config = normalizeConfig(legacy);
  assert.strictEqual(config.scenes.length, 1);
  assert.strictEqual(config.activeScene, 'main');
  const scene = config.scenes[0];
  assert.strictEqual(scene.id, 'main');
  assert.strictEqual(scene.name, 'Principal');
  assert.strictEqual(scene.activeSlot, 2);
  // Names, colours and shortcuts survive the migration untouched.
  assert.deepStrictEqual(
    scene.slots.map((s) => [s.slot, s.name, s.color, s.accelerator]),
    [
      [1, 'Kasane', '#3498DB', ''],
      [2, 'Aoi', '#E74C3C', 'Control+Shift+9'],
    ],
  );
  // Legacy mirrors point at the active scene.
  assert.strictEqual(config.slots, scene.slots);
  assert.strictEqual(config.activeSlot, 2);
});

// 32. sceneFor finds by id; activeSceneOf follows `activeScene` and the mirrors.
test('32. sceneFor/activeSceneOf resolvem a cena', () => {
  const config = normalizeConfig({
    scenes: [
      { id: 'main', name: 'Principal', slots: [{ slot: 1, name: 'A', color: '#111111' }] },
      {
        id: 'taverna',
        name: 'Taverna',
        slots: [{ slot: 1, name: 'B', color: '#222222', accelerator: 'Control+Alt+2' }],
        activeSlot: 1,
      },
    ],
    activeScene: 'taverna',
  });
  assert.strictEqual(activeSceneOf(config).id, 'taverna');
  assert.strictEqual(sceneFor(config, 'main').name, 'Principal');
  assert.strictEqual(sceneFor(config, 'nope'), null);
  assert.strictEqual(config.slots[0].name, 'B');
  assert.strictEqual(config.activeSlot, 1);
});

// 33. Scene cycle steps and wraps both ways; one scene has nowhere to go.
test('33. cycleScene anda e dá a volta', () => {
  const config = normalizeConfig({
    scenes: [
      { id: 'a', name: 'A', slots: [{ slot: 1, name: 'A', color: '#111111' }] },
      { id: 'b', name: 'B', slots: [{ slot: 1, name: 'B', color: '#222222' }] },
      { id: 'c', name: 'C', slots: [{ slot: 1, name: 'C', color: '#333333' }] },
    ],
    activeScene: 'a',
  });
  assert.strictEqual(cycleScene(config, 1), 'b');
  assert.strictEqual(cycleScene({ ...config, activeScene: 'b' }, 1), 'c');
  assert.strictEqual(cycleScene({ ...config, activeScene: 'c' }, 1), 'a');
  assert.strictEqual(cycleScene(config, -1), 'c');
  assert.strictEqual(cycleScene(normalizeConfig({}), 1), null);
});

// 34. Only the active scene's slots are validated: the same accelerator may
// live in different scenes, but not twice inside one.
test('34. validateShortcutSet só considera a cena ativa', () => {
  const config = normalizeConfig({
    scenes: [
      { id: 'a', name: 'A', slots: [{ slot: 1, name: 'A', color: '#111111', accelerator: 'Control+Alt+1' }] },
      {
        id: 'b',
        name: 'B',
        slots: [
          { slot: 1, name: 'B', color: '#222222', accelerator: 'Control+Alt+1' },
          { slot: 2, name: 'B2', color: '#333333', accelerator: 'Control+Alt+2' },
        ],
      },
    ],
    activeScene: 'a',
  });
  assert.strictEqual(validateShortcutSet(activeSceneOf(config).slots, config.hotkeys).ok, true);
  assert.strictEqual(validateShortcutSet(sceneFor(config, 'b').slots, config.hotkeys).ok, true);

  const clash = normalizeConfig({
    scenes: [
      {
        id: 'a',
        name: 'A',
        slots: [
          { slot: 1, name: 'A', color: '#111111', accelerator: 'Control+Alt+1' },
          { slot: 2, name: 'A2', color: '#222222', accelerator: 'control+alt+1' },
        ],
      },
    ],
  });
  assert.strictEqual(validateShortcutSet(activeSceneOf(clash).slots, clash.hotkeys).ok, false);
});

// 35. Compact HUD is pinned to 120; expanded still follows the slot count.
test('35. HUD compacto mede 120 e expandido segue os slots', () => {
  const slots = [1, 2, 3].map((n) => ({ slot: n, name: `P${n}`, color: '#111111' }));
  const compact = normalizeConfig({ slots, hud: { compact: true } });
  assert.strictEqual(HUD_COMPACT_HEIGHT, 120);
  assert.strictEqual(hudHeightFor(compact), 120);
  const expanded = normalizeConfig({ slots, hud: { compact: false } });
  assert.strictEqual(hudHeightFor(expanded), hudHeightForSlots(3));
  assert.ok(hudHeightFor(expanded) > 120);
});

// 36. findFreeAccelerator sees the active scene's slots only.
test('36. findFreeAccelerator olha só os slots da cena ativa', () => {
  const config = normalizeConfig({
    scenes: [
      { id: 'a', name: 'A', slots: [{ slot: 1, name: 'A', color: '#111111', accelerator: 'Control+Alt+1' }] },
      {
        id: 'b',
        name: 'B',
        slots: [
          { slot: 1, name: 'B', color: '#222222', accelerator: 'Control+Alt+1' },
          { slot: 2, name: 'B2', color: '#333333', accelerator: 'Control+Alt+2' },
        ],
      },
    ],
    activeScene: 'b',
  });
  const active = activeSceneOf(config);
  // 1 and 2 are taken in the active scene; 3 is free (scene A does not matter).
  assert.strictEqual(findFreeAccelerator(active.slots, config.hotkeys, 1), 'Control+Alt+3');
  assert.strictEqual(findFreeAccelerator(config.slots, config.hotkeys, 3), 'Control+Alt+3');
});

// 37. Duplicate names are a per-scene rule.
test('37. nomes duplicados só contam dentro da mesma cena', () => {
  const config = normalizeConfig({
    scenes: [
      { id: 'a', name: 'A', slots: [{ slot: 1, name: 'Kasane', color: '#111111' }] },
      {
        id: 'b',
        name: 'B',
        slots: [
          { slot: 1, name: 'Kasane', color: '#222222' },
          { slot: 2, name: 'kasane ', color: '#333333' },
        ],
      },
    ],
    activeScene: 'a',
  });
  assert.deepStrictEqual(findDuplicateNames(activeSceneOf(config).slots), []);
  assert.deepStrictEqual(findDuplicateNames(sceneFor(config, 'b').slots), ['Kasane']);
});

// 38. An imported pair code replaces the active scene and keeps the others.
test('38. applyPairCode substitui só os slots da cena ativa', () => {
  const base = normalizeConfig({
    scenes: [
      {
        id: 'main',
        name: 'Principal',
        slots: [{ slot: 1, name: 'Velho', color: '#111111', accelerator: 'Control+Shift+1' }],
      },
      {
        id: 'taverna',
        name: 'Taverna',
        slots: [{ slot: 1, name: 'Taverna', color: '#222222', accelerator: 'Control+Shift+2' }],
      },
    ],
    activeScene: 'taverna',
    webhookUrl: WEBHOOK,
    secret: 'old-secret',
  });
  const parsed = parsePairCode(makeCode(GOOD));
  assert.strictEqual(parsed.ok, true, parsed.message);
  const next = applyPairCode(base, parsed.data);

  assert.strictEqual(next.activeScene, 'taverna');
  // Untouched scene keeps its name, colour and shortcut.
  assert.deepStrictEqual(sceneFor(next, 'main').slots.map((s) => s.name), ['Velho']);
  assert.strictEqual(sceneFor(next, 'main').slots[0].accelerator, 'Control+Shift+1');
  // Active scene is replaced by the imported roster (NPCs persisted by 1.4.0).
  assert.deepStrictEqual(next.slots.map((s) => s.name), ['Kasane', 'Aoi']);
  assert.strictEqual(next.activeSlot, 1);
  assert.strictEqual(validateShortcutSet(next.slots, next.hotkeys).ok, true);
});

if (failures.length > 0) {
  console.error(`\n${failures.length} falha(s) de ${passed + failures.length} asserções.`);
  process.exitCode = 1;
} else {
  console.log(`\n${passed} asserções passaram.`);
}
