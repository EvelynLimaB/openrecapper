'use strict';

/**
 * Renderer — plain JS, no Node. Everything privileged goes through
 * `window.gm` (see preload.js). Text from config is always written with
 * textContent, never innerHTML.
 *
 * Shortcuts are captured game style: click Alterar, press the combination.
 * The capture rules live in accelerator.js, shared with the main process.
 */

const api = window.gm;
const Accelerator = window.Accelerator;

const PALETTE = [
  '#E74C3C',
  '#E67E22',
  '#F1C40F',
  '#2ECC71',
  '#1ABC9C',
  '#3498DB',
  '#9B59B6',
  '#E84393',
  '#95A5A6',
];

const HOTKEY_NAMES = ['dm', 'npc', 'resend'];
const HOTKEY_LABELS = { dm: 'DM', npc: 'novo NPC', resend: 'reenviar último' };

const els = {
  lastLabel: document.getElementById('lastLabel'),
  status: document.getElementById('status'),
  shortcutWarn: document.getElementById('shortcutWarn'),
  setupCode: document.getElementById('setupCode'),
  setupImport: document.getElementById('setupImport'),
  dmUser: document.getElementById('dmUser'),
  webhookUrl: document.getElementById('webhookUrl'),
  secret: document.getElementById('secret'),
  alwaysOnTop: document.getElementById('alwaysOnTop'),
  saveConfig: document.getElementById('saveConfig'),
  configMsg: document.getElementById('configMsg'),
  hudEnabled: document.getElementById('hudEnabled'),
  hudPosition: document.getElementById('hudPosition'),
  hudSeconds: document.getElementById('hudSeconds'),
  hudHint: document.getElementById('hudHint'),
  hotkeyDm: document.getElementById('hotkeyDm'),
  hotkeyNpc: document.getElementById('hotkeyNpc'),
  hotkeyResend: document.getElementById('hotkeyResend'),
  saveHotkeys: document.getElementById('saveHotkeys'),
  hotkeyHint: document.getElementById('hotkeyHint'),
  footDm: document.getElementById('footDm'),
  footSlots: document.getElementById('footSlots'),
  footNpc: document.getElementById('footNpc'),
  footResend: document.getElementById('footResend'),
  roster: document.getElementById('roster'),
  addSlot: document.getElementById('addSlot'),
  saveSlots: document.getElementById('saveSlots'),
  resend: null,
  npcOverlay: document.getElementById('npcOverlay'),
  npcCard: document.getElementById('npcCard'),
  npcName: document.getElementById('npcName'),
  npcError: document.getElementById('npcError'),
  npcCancel: document.getElementById('npcCancel'),
  npcConfirm: document.getElementById('npcConfirm'),
};

let state = null;
let rosterSignature = '';
let busy = false;

/** In-memory drafts: nothing is persisted until Salvar. */
let draftHotkeys = null;
let draftSlotAccelerators = null;

/** Active capture session, if any. */
let capture = null;

const hotkeyControls = new Map();

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function statusText(kind, message) {
  const prefix = {
    ok: 'OK',
    error: 'Erro',
    pending: 'Enviando',
    idle: 'Status',
  }[kind] || 'Status';
  return `${prefix}: ${message}`;
}

function setConfigMsg(message, tone) {
  els.configMsg.textContent = message || '';
  els.configMsg.style.color =
    tone === 'error'
      ? 'var(--err)'
      : tone === 'warn'
        ? 'var(--warn)'
        : tone === 'ok'
          ? 'var(--ok)'
          : 'var(--muted)';
}

function slotLabel(slotNumber) {
  return `Ctrl+Alt+${slotNumber}`;
}

function resetDrafts() {
  draftHotkeys = { ...((state && state.hotkeys) || {}) };
  draftSlotAccelerators = new Map(
    ((state && state.slots) || []).map((slot) => [slot.slot, slot.accelerator || '']),
  );
}

/** Keep drafts in step with slots added/removed elsewhere, without losing captures. */
function reconcileDrafts() {
  if (!state) return;
  if (!draftHotkeys) draftHotkeys = { ...(state.hotkeys || {}) };
  if (!draftSlotAccelerators) draftSlotAccelerators = new Map();

  const valid = new Set(state.slots.map((slot) => slot.slot));
  for (const slotNumber of [...draftSlotAccelerators.keys()]) {
    if (!valid.has(slotNumber)) draftSlotAccelerators.delete(slotNumber);
  }
  for (const slot of state.slots) {
    if (!draftSlotAccelerators.has(slot.slot)) {
      draftSlotAccelerators.set(slot.slot, slot.accelerator || '');
    }
  }
}

/** Every shortcut in play, draft included. */
function shortcutEntries() {
  const entries = [];
  for (const slot of state ? state.slots : []) {
    entries.push({
      id: `slot:${slot.slot}`,
      label: `slot ${slot.slot} (${slot.name})`,
      value: draftSlotAccelerators.get(slot.slot) || '',
    });
  }
  for (const name of HOTKEY_NAMES) {
    entries.push({
      id: `hotkey:${name}`,
      label: HOTKEY_LABELS[name],
      value: (draftHotkeys && draftHotkeys[name]) || '',
    });
  }
  return entries;
}

function shortcutKey(value) {
  return Accelerator.normalizeAccelerator(value || '').toLowerCase();
}

/** First other shortcut already using `accelerator`, or null. */
function findDuplicate(id, accelerator) {
  const target = shortcutKey(accelerator);
  if (!target) return null;
  for (const entry of shortcutEntries()) {
    if (entry.id === id) continue;
    if (entry.value && shortcutKey(entry.value) === target) return entry;
  }
  return null;
}

/** Client-side validation of the whole draft set (same rule as main). */
function validateDrafts() {
  const seen = new Map();
  for (const entry of shortcutEntries()) {
    if (!entry.value) continue;
    if (!Accelerator.isValidAccelerator(entry.value)) {
      return `Atalho ${entry.label}: combinação inválida`;
    }
    const key = shortcutKey(entry.value);
    if (seen.has(key)) {
      return `Atalho duplicado "${entry.value}": usado em ${seen.get(key)} e ${entry.label}`;
    }
    seen.set(key, entry.label);
  }
  return '';
}

// ---------------------------------------------------------------------------
// Shortcut capture control
// ---------------------------------------------------------------------------

/** How long a capture waits for a valid key before giving up. */
const CAPTURE_TIMEOUT_MS = 20000;

/**
 * Serialise suspend/resume IPC: a cancel followed quickly by a new capture
 * must resume before it suspends again, never after.
 */
let hotkeyQueue = Promise.resolve();
function queueHotkey(task) {
  hotkeyQueue = hotkeyQueue.then(task, task);
  return hotkeyQueue;
}

async function beginCapture(control) {
  if (capture) capture.cancel();

  const machine = Accelerator.createCaptureState();
  machine.begin();
  let resumed = false;
  let timer = null;

  function releaseHotkeys() {
    if (resumed) return;
    resumed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    // Queued after the suspend (and after any previous capture's resume), so
    // the order is always suspend → resume.
    queueHotkey(() => api.resumeHotkeys()).catch(() => {});
  }

  function teardown() {
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('mousedown', onOutside, true);
    window.removeEventListener('blur', onBlur);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (capture && capture.machine === machine) capture = null;
  }

  function cancelCapture() {
    if (!machine.isActive()) return;
    machine.cancel();
    teardown();
    releaseHotkeys();
    control.paint();
  }

  function commitCapture(value) {
    const event = machine.finish(value);
    if (event.action !== 'commit') return;
    teardown();
    releaseHotkeys();
    control.value = event.accelerator;
    if (typeof control.onCommit === 'function') control.onCommit(control.value);
    control.paint();
  }

  function onKey(event) {
    if (!machine.isActive()) return;
    // While capturing the window owns every key: nothing leaks to the app.
    event.preventDefault();
    event.stopPropagation();

    if (event.key === 'Tab') {
      cancelCapture();
      return;
    }

    const result = machine.handle(event);
    if (result.action === 'keep') return; // modifier, dead key or lone invalid key
    if (result.action === 'cancel') {
      cancelCapture();
      return;
    }

    if (result.accelerator !== '') {
      const duplicate = findDuplicate(control.id, result.accelerator);
      if (duplicate) {
        control.status.textContent = `Já usado em ${duplicate.label}. Escolha outra combinação.`;
        control.status.classList.add('error');
        control.kbd.textContent = 'Pressione a combinação…';
        setConfigMsg(`Atalho ${control.label}: já usado em ${duplicate.label}`, 'error');
        return; // keep capturing
      }
    }

    commitCapture(result.accelerator);
  }

  function onOutside(event) {
    if (control.root.contains(event.target)) return;
    cancelCapture();
  }

  function onBlur() {
    cancelCapture();
  }

  capture = { control, machine, cancel: cancelCapture };

  control.root.classList.add('capturing');
  control.kbd.classList.remove('empty');
  control.kbd.textContent = 'Pressione a combinação…';
  control.status.textContent = 'Capturando atalho… Esc cancela, Backspace desativa.';
  control.status.classList.remove('error');
  control.button.disabled = true;

  // Release the OS-level shortcuts before listening: an already registered
  // combo is consumed by `globalShortcut` and never reaches this window's
  // keydown. If the IPC fails, capture anyway — a free combo still works.
  try {
    await queueHotkey(() => api.suspendHotkeys());
  } catch {
    // continue with the capture
  }
  if (!machine.isActive()) return; // cancelled or replaced while suspending

  timer = setTimeout(() => {
    if (!machine.isActive()) return;
    cancelCapture();
    control.status.textContent = 'Captura expirada — tente de novo.';
    control.status.classList.add('error');
  }, CAPTURE_TIMEOUT_MS);

  window.addEventListener('keydown', onKey, true);
  window.addEventListener('mousedown', onOutside, true);
  window.addEventListener('blur', onBlur);
}

function createShortcutControl({ id, label, value, onCommit }) {
  const root = document.createElement('div');
  root.className = 'shortcut';
  root.dataset.shortcut = id;

  const kbd = document.createElement('kbd');
  kbd.className = 'combo';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tiny';
  button.textContent = 'Alterar';
  button.setAttribute('aria-label', `Alterar atalho ${label}`);

  const status = document.createElement('span');
  status.className = 'capture-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const control = {
    id,
    label,
    root,
    kbd,
    button,
    status,
    value: '',
    onCommit: typeof onCommit === 'function' ? onCommit : null,
    paint() {
      if (capture && capture.control === control) return;
      root.classList.remove('capturing');
      kbd.textContent = control.value || '-';
      kbd.classList.toggle('empty', !control.value);
      kbd.title = control.value || 'Atalho desativado';
      status.textContent = '';
      status.classList.remove('error');
      // Numpad keys only reach the accelerator with NumLock on; say so inline
      // (status line of the shortcut, never a modal).
      if (control.value && Accelerator.isNumpadAccelerator(control.value)) {
        status.textContent = 'Teclado numérico: mantenha NumLock ligado.';
      }
      button.disabled = false;
      button.textContent = 'Alterar';
    },
    setValue(next) {
      control.value = next || '';
      control.paint();
    },
  };

  button.addEventListener('click', () => {
    if (capture && capture.control === control) return;
    beginCapture(control);
  });

  control.setValue(value);
  root.append(kbd, button, status);
  return control;
}

function ensureHotkeyControls() {
  for (const name of HOTKEY_NAMES) {
    if (hotkeyControls.has(name)) continue;
    const container = { dm: els.hotkeyDm, npc: els.hotkeyNpc, resend: els.hotkeyResend }[name];
    const control = createShortcutControl({
      id: `hotkey:${name}`,
      label: HOTKEY_LABELS[name],
      value: (draftHotkeys && draftHotkeys[name]) || '',
      onCommit: (value) => {
        draftHotkeys[name] = value;
      },
    });
    container.append(control.root);
    hotkeyControls.set(name, control);
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderStatus() {
  const status = state.status || { kind: 'idle', message: '' };
  els.status.textContent = statusText(status.kind, status.message);
  els.status.className = status.kind || 'idle';
  if (status.at) {
    els.status.title = new Date(status.at).toLocaleTimeString();
  }

  if (state.shortcutErrors && state.shortcutErrors.length > 0) {
    els.shortcutWarn.hidden = false;
    els.shortcutWarn.textContent = `Atalho não registrado (já em uso): ${state.shortcutErrors.join(', ')}`;
  } else {
    els.shortcutWarn.hidden = true;
    els.shortcutWarn.textContent = '';
  }

  if (els.resend) {
    els.resend.hidden = !state.canResend;
    els.resend.textContent = state.pendingLabel ? `Reenviar “${state.pendingLabel}”` : 'Reenviar último';
  }
}

function renderConfig() {
  reconcileDrafts();

  if (document.activeElement !== els.webhookUrl) {
    els.webhookUrl.value = state.webhookUrl || '';
  }
  // Never wipe a secret the user is mid-way through typing.
  if (document.activeElement !== els.secret) {
    els.secret.value = '';
  }
  els.secret.placeholder = state.hasSecret
    ? '•••••••• (salvo — deixe vazio para manter)'
    : 'não configurado';
  if (document.activeElement !== els.alwaysOnTop) {
    els.alwaysOnTop.checked = Boolean(state.alwaysOnTop);
  }

  const hud = state.hud || { enabled: true, position: 'bottom-right', hideAfterMs: 3000 };
  if (document.activeElement !== els.hudEnabled) {
    els.hudEnabled.checked = Boolean(hud.enabled);
  }
  if (document.activeElement !== els.hudPosition) {
    els.hudPosition.value = hud.position || 'bottom-right';
  }
  if (document.activeElement !== els.hudSeconds) {
    els.hudSeconds.value = String(Math.round((hud.hideAfterMs || 3000) / 1000));
  }
  els.hudHint.textContent = hud.enabled
    ? 'Canto do monitor principal.'
    : 'Desativado: os atalhos continuam funcionando.';

  ensureHotkeyControls();
  for (const name of HOTKEY_NAMES) {
    const control = hotkeyControls.get(name);
    if (control) control.setValue(draftHotkeys[name] || '');
  }

  els.dmUser.textContent = state.dmUserId
    ? `DM no servidor: <@${state.dmUserId}>`
    : 'DM no servidor: não definido';

  els.footDm.textContent = draftHotkeys.dm || '—';
  els.footNpc.textContent = draftHotkeys.npc || '—';
  els.footResend.textContent = draftHotkeys.resend || '—';
  const slots = state.slots || [];
  els.footSlots.textContent = slots[0]
    ? (draftSlotAccelerators.get(slots[0].slot) || '—') + (slots.length > 1 ? '…' : '')
    : '—';
}

function buildSlotRow(slot) {
  const item = document.createElement('li');
  item.className = 'slot';
  if (slot.slot === state.activeSlot) item.classList.add('active');

  const key = document.createElement('span');
  key.className = 'key';
  key.textContent = String(slot.slot);
  key.title = slotLabel(slot.slot);

  const swatch = document.createElement('span');
  swatch.className = 'swatch';
  swatch.style.background = slot.color;
  swatch.title = slot.color;

  const name = document.createElement('input');
  name.type = 'text';
  name.value = slot.name;
  name.maxLength = 80;
  name.spellcheck = false;
  name.setAttribute('aria-label', `Nome do slot ${slot.slot}`);
  name.addEventListener('change', () => {
    const nextName = name.value.trim();
    if (!nextName) {
      name.value = slot.name;
      setConfigMsg('O nome do slot não pode ficar vazio', 'error');
      return;
    }
    const slots = state.slots.map((s) => (s.slot === slot.slot ? { ...s, name: nextName } : s));
    persist({ slots }, 'Nome salvo');
  });
  name.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      name.blur();
    }
  });

  const activate = document.createElement('button');
  activate.type = 'button';
  activate.className = 'tiny';
  activate.textContent = slot.slot === state.activeSlot ? 'ativo' : 'ativar';
  activate.disabled = slot.slot === state.activeSlot;
  activate.title = 'Definir como slot ativo';
  activate.addEventListener('click', async () => {
    activate.disabled = true;
    const result = await api.activateSlot(slot.slot);
    if (result && result.ok && result.state) {
      state = result.state;
      render();
    }
  });

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'danger tiny';
  remove.textContent = '×';
  remove.title = `Remover slot ${slot.slot}`;
  remove.addEventListener('click', () => {
    if (state.slots.length <= 1) {
      setConfigMsg('Mantenha ao menos um slot', 'error');
      return;
    }
    const slots = state.slots.filter((s) => s.slot !== slot.slot);
    persist({ slots }, 'Slot removido');
  });

  const main = document.createElement('div');
  main.className = 'slot-main';
  main.append(key, swatch, name, activate, remove);

  const shortcut = document.createElement('div');
  shortcut.className = 'slot-shortcut';
  const shortcutLabel = document.createElement('span');
  shortcutLabel.textContent = 'atalho';
  const control = createShortcutControl({
    id: `slot:${slot.slot}`,
    label: `do slot ${slot.slot}`,
    value: draftSlotAccelerators.get(slot.slot) || '',
    onCommit: (value) => {
      draftSlotAccelerators.set(slot.slot, value);
    },
  });
  shortcut.append(shortcutLabel, control.root);
  item.append(main, shortcut);
  return item;
}

function renderRoster(force) {
  const signature = JSON.stringify({
    slots: state.slots,
    active: state.activeSlot,
    accelerators: [...draftSlotAccelerators.entries()],
  });
  if (!force && signature === rosterSignature) return;
  rosterSignature = signature;

  els.roster.textContent = '';
  if (!state.slots || state.slots.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'Nenhum slot — adicione um abaixo.';
    els.roster.append(empty);
  } else {
    for (const slot of state.slots) els.roster.append(buildSlotRow(slot));
  }
  els.addSlot.disabled = state.slots.length >= 9;
}

function render() {
  if (!state) return;
  reconcileDrafts();
  els.lastLabel.textContent = state.lastLabel || '—';
  els.lastLabel.style.color = state.lastLabel ? 'var(--text)' : 'var(--muted)';
  renderStatus();
  renderConfig();
  renderRoster(false);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function persist(draft, okMessage, syncShortcuts) {
  if (busy) return false;
  busy = true;
  try {
    const result = await api.saveConfig(draft);
    if (result && result.ok && result.state) {
      state = result.state;
      if (syncShortcuts) resetDrafts();
      rosterSignature = '';
      render();
      setConfigMsg(okMessage || 'Salvo', 'ok');
      return true;
    }
    setConfigMsg((result && result.message) || 'Não foi possível salvar', 'error');
    return false;
  } catch (err) {
    setConfigMsg(`Erro ao salvar: ${err.message}`, 'error');
    return false;
  } finally {
    busy = false;
  }
}

/** Persist a HUD change on top of the current HUD settings. */
function persistHud(patch) {
  const base = (state && state.hud) || { enabled: true, position: 'bottom-right', hideAfterMs: 3000 };
  return persist({ hud: { ...base, ...patch } }, 'HUD atualizado');
}

async function saveSettings() {
  reconcileDrafts();
  const invalid = validateDrafts();
  if (invalid) {
    setConfigMsg(invalid, 'error');
    return;
  }

  const draft = {
    webhookUrl: els.webhookUrl.value.trim(),
    alwaysOnTop: els.alwaysOnTop.checked,
    hotkeys: { ...draftHotkeys },
  };
  const secret = els.secret.value;
  if (secret.length > 0) draft.secret = secret;

  els.saveConfig.disabled = true;
  try {
    await persist(draft, 'Configuração salva', true);
  } finally {
    els.saveConfig.disabled = false;
  }
}

async function saveHotkeys() {
  reconcileDrafts();
  const invalid = validateDrafts();
  if (invalid) {
    setConfigMsg(invalid, 'error');
    return;
  }
  els.saveHotkeys.disabled = true;
  try {
    await persist({ hotkeys: { ...draftHotkeys } }, 'Atalhos salvos', true);
  } finally {
    els.saveHotkeys.disabled = false;
  }
}

async function saveSlotShortcuts() {
  reconcileDrafts();
  const invalid = validateDrafts();
  if (invalid) {
    setConfigMsg(invalid, 'error');
    return;
  }
  const slots = state.slots.map((slot) => ({
    ...slot,
    accelerator: draftSlotAccelerators.get(slot.slot) || '',
  }));
  els.saveSlots.disabled = true;
  try {
    await persist({ slots }, 'Atalhos do roster salvos', true);
  } finally {
    els.saveSlots.disabled = false;
  }
}

/** The code is decoded in main; the renderer only forwards the string. */
async function importSetup() {
  const code = els.setupCode.value.trim();
  if (!code) {
    setConfigMsg('Cole o código de setup gerado pelo /pair', 'error');
    els.setupCode.focus();
    return;
  }
  els.setupImport.disabled = true;
  setConfigMsg('Importando setup…');
  try {
    const result = await api.importPairCode(code);
    if (result && result.ok && result.state) {
      state = result.state;
      resetDrafts();
      rosterSignature = '';
      render();
      els.setupCode.value = '';
      if (result.warning) {
        setConfigMsg(`Setup importado. ${result.warning}`, 'warn');
      } else {
        setConfigMsg('Setup importado', 'ok');
      }
    } else {
      setConfigMsg((result && result.message) || 'Falha ao importar o setup', 'error');
    }
  } catch (err) {
    setConfigMsg(`Erro ao importar: ${err.message}`, 'error');
  } finally {
    els.setupImport.disabled = false;
  }
}

function nextFreeSlot(used) {
  for (let n = 1; n <= 9; n += 1) {
    if (!used.has(n)) return n;
  }
  return 0;
}

function addSlot() {
  const used = new Set(state.slots.map((s) => s.slot));
  const slotNumber = nextFreeSlot(used);
  if (!slotNumber) {
    setConfigMsg('Máximo de 9 slots', 'error');
    return;
  }
  const slots = [
    ...state.slots,
    {
      slot: slotNumber,
      name: `Novo ${slotNumber}`,
      color: PALETTE[(slotNumber - 1) % PALETTE.length],
    },
  ].sort((a, b) => a.slot - b.slot);
  persist({ slots }, 'Slot adicionado');
}

async function resend() {
  if (!els.resend) return;
  els.resend.disabled = true;
  try {
    const result = await api.resend();
    if (!result || !result.ok) {
      setConfigMsg((result && result.message) || 'Falha ao reenviar', 'error');
    }
  } finally {
    els.resend.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// NPC prompt
// ---------------------------------------------------------------------------

function openNpcPrompt() {
  els.npcError.textContent = '';
  els.npcName.value = '';
  els.npcOverlay.classList.add('open');
  // The window may have just been shown; wait a frame so focus sticks.
  requestAnimationFrame(() => {
    els.npcName.focus();
    els.npcName.select();
  });
}

function closeNpcPrompt() {
  els.npcOverlay.classList.remove('open');
  els.npcError.textContent = '';
}

async function submitNpc(event) {
  if (event) event.preventDefault();
  const name = els.npcName.value.trim();
  if (!name) {
    els.npcError.textContent = 'Informe um nome';
    els.npcName.focus();
    return;
  }
  els.npcConfirm.disabled = true;
  els.npcError.textContent = 'Enviando…';
  try {
    const result = await api.createNpc(name);
    if (result && result.ok) {
      closeNpcPrompt();
      setConfigMsg(result.message || 'NPC criado', 'ok');
    } else {
      els.npcError.textContent = (result && result.message) || 'Falha ao criar NPC';
    }
  } catch (err) {
    els.npcError.textContent = `Erro: ${err.message}`;
  } finally {
    els.npcConfirm.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Wire-up
// ---------------------------------------------------------------------------

function buildResendButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tiny';
  button.hidden = true;
  button.style.marginTop = '6px';
  button.addEventListener('click', resend);
  els.status.insertAdjacentElement('afterend', button);
  els.resend = button;
}

function wire() {
  buildResendButton();
  els.saveConfig.addEventListener('click', saveSettings);
  els.saveHotkeys.addEventListener('click', saveHotkeys);
  els.saveSlots.addEventListener('click', saveSlotShortcuts);
  els.setupImport.addEventListener('click', importSetup);
  els.setupCode.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      importSetup();
    }
  });
  els.alwaysOnTop.addEventListener('change', () => {
    persist({ alwaysOnTop: els.alwaysOnTop.checked }, 'Preferência salva');
  });
  els.hudEnabled.addEventListener('change', () => {
    persistHud({ enabled: els.hudEnabled.checked });
  });
  els.hudPosition.addEventListener('change', () => {
    persistHud({ position: els.hudPosition.value });
  });
  els.hudSeconds.addEventListener('change', () => {
    const seconds = Math.min(10, Math.max(1, Number.parseInt(els.hudSeconds.value, 10) || 3));
    els.hudSeconds.value = String(seconds);
    persistHud({ hideAfterMs: seconds * 1000 });
  });
  els.addSlot.addEventListener('click', addSlot);
  els.npcCard.addEventListener('submit', submitNpc);
  els.npcCancel.addEventListener('click', closeNpcPrompt);
  els.npcOverlay.addEventListener('mousedown', (event) => {
    if (event.target === els.npcOverlay) closeNpcPrompt();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && els.npcOverlay.classList.contains('open')) {
      event.preventDefault();
      closeNpcPrompt();
    }
  });
}

async function boot() {
  if (!Accelerator) {
    els.status.textContent = 'Erro: accelerator.js não carregou';
    els.status.className = 'error';
    return;
  }

  wire();
  try {
    state = await api.getState();
    resetDrafts();
    render();
  } catch (err) {
    els.status.textContent = `Erro ao carregar: ${err.message}`;
    els.status.className = 'error';
  }

  api.onState((next) => {
    state = next;
    // Keep unsaved captures: only reconcile slots that appeared/disappeared.
    reconcileDrafts();
    render();
  });

  api.onNpcPrompt(() => openNpcPrompt());
}

boot();
