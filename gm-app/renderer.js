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

const HOTKEY_NAMES = ['dm', 'npc', 'resend', 'sceneNext', 'scenePrev'];
const HOTKEY_LABELS = {
  dm: 'DM',
  npc: 'novo NPC',
  resend: 'reenviar último',
  sceneNext: 'próxima cena',
  scenePrev: 'cena anterior',
};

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
  hotkeySceneNext: document.getElementById('hotkeySceneNext'),
  hotkeyScenePrev: document.getElementById('hotkeyScenePrev'),
  saveHotkeys: document.getElementById('saveHotkeys'),
  hotkeyHint: document.getElementById('hotkeyHint'),
  footDm: document.getElementById('footDm'),
  footSlots: document.getElementById('footSlots'),
  footNpc: document.getElementById('footNpc'),
  footResend: document.getElementById('footResend'),
  sceneSelect: document.getElementById('sceneSelect'),
  sceneName: document.getElementById('sceneName'),
  sceneNew: document.getElementById('sceneNew'),
  sceneRename: document.getElementById('sceneRename'),
  roster: document.getElementById('roster'),
  addSlot: document.getElementById('addSlot'),
  saveSlots: document.getElementById('saveSlots'),
  rosterHint: document.getElementById('rosterHint'),
  secretPlainWarn: null,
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
let sceneSignature = '';
let busy = false;

/** In-memory drafts: nothing is persisted until Salvar. */
let draftHotkeys = null;
let draftSlotAccelerators = null;
/** Draft name + colour per slot number: roster edits land here until Salvar. */
let draftSlots = null;

/** Duplicated names in the current draft, refreshed on every roster render. */
let duplicateNameList = [];

/** Active capture session, if any. */
let capture = null;

const hotkeyControls = new Map();
/** Slot shortcut controls of the current roster render, keyed by slot number. */
const slotControls = new Map();
/** Every shortcut control, keyed by its id (`slot:1`, `hotkey:dm`, …). */
const controlById = new Map();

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

/** Show an error in both the config line and the header status. */
function reportInvalid(message) {
  setConfigMsg(message, 'error');
  els.status.textContent = statusText('error', message);
  els.status.className = 'error';
}

/** Reset only the dm/npc/resend drafts: slot drafts are saved separately. */
function resetHotkeyDrafts() {
  draftHotkeys = { ...((state && state.hotkeys) || {}) };
}

function resetDrafts() {
  resetHotkeyDrafts();
  draftSlotAccelerators = new Map(
    ((state && state.slots) || []).map((slot) => [slot.slot, slot.accelerator || '']),
  );
  draftSlots = new Map(
    ((state && state.slots) || []).map((slot) => [slot.slot, { name: slot.name, color: slot.color }]),
  );
}

/** Keep drafts in step with slots added/removed elsewhere, without losing captures. */
function reconcileDrafts() {
  if (!state) return;
  if (!draftHotkeys) draftHotkeys = { ...(state.hotkeys || {}) };
  if (!draftSlotAccelerators) draftSlotAccelerators = new Map();
  if (!draftSlots) draftSlots = new Map();

  const valid = new Set(state.slots.map((slot) => slot.slot));
  for (const slotNumber of [...draftSlotAccelerators.keys()]) {
    if (!valid.has(slotNumber)) draftSlotAccelerators.delete(slotNumber);
  }
  for (const slotNumber of [...draftSlots.keys()]) {
    if (!valid.has(slotNumber)) draftSlots.delete(slotNumber);
  }
  for (const slot of state.slots) {
    if (!draftSlotAccelerators.has(slot.slot)) {
      draftSlotAccelerators.set(slot.slot, slot.accelerator || '');
    }
    if (!draftSlots.has(slot.slot)) {
      draftSlots.set(slot.slot, { name: slot.name, color: slot.color });
    }
  }
}

/** Name + colour currently shown for a slot (draft first, config second). */
function slotMeta(slot) {
  const meta = draftSlots && draftSlots.get(slot.slot);
  if (meta) return meta;
  return { name: slot.name, color: slot.color };
}

/** The whole roster as the drafts see it, ready to send to main. */
function draftSlotList() {
  return (state ? state.slots : []).map((slot) => {
    const meta = slotMeta(slot);
    return {
      slot: slot.slot,
      name: meta.name,
      color: meta.color,
      accelerator: (draftSlotAccelerators && draftSlotAccelerators.get(slot.slot)) || '',
    };
  });
}

/**
 * Names (trimmed) reused by more than one draft slot, comparing without case so
 * `Kasane ` clashes with `kasane`. Main refuses the save on the same rule.
 */
function duplicateSlotNames() {
  const roster = draftSlotList();
  const counts = new Map();
  for (const entry of roster) {
    const key = String(entry.name || '').trim().toLowerCase();
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const seen = new Set();
  const names = [];
  for (const entry of roster) {
    const value = String(entry.name || '').trim();
    const key = value.toLowerCase();
    if (!key || (counts.get(key) || 0) < 2 || seen.has(key)) continue;
    seen.add(key);
    names.push(value);
  }
  return names;
}

/** Every shortcut in play, draft included. */
function shortcutEntries() {
  const entries = [];
  for (const slot of state ? state.slots : []) {
    entries.push({
      id: `slot:${slot.slot}`,
      label: `slot ${slot.slot} (${slotMeta(slot).name})`,
      value: (draftSlotAccelerators && draftSlotAccelerators.get(slot.slot)) || '',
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

/**
 * Repaint every shortcut's duplicate marker from the current drafts. Duplicates
 * are allowed while editing — capture accepts them — but they are flagged so
 * the GM fixes the set before Salvar.
 */
function refreshConflicts() {
  const controls = [...hotkeyControls.values(), ...slotControls.values()];
  for (const control of controls) {
    if (capture && capture.control === control) continue;
    const duplicate = findDuplicate(control.id, control.value);
    control.root.classList.toggle('conflict', Boolean(duplicate));
    if (duplicate) {
      control.status.textContent = `Duplicado com ${duplicate.label} — ajuste antes de salvar.`;
      control.status.classList.add('error');
    } else if (control.value && Accelerator.isNumpadAccelerator(control.value)) {
      control.status.textContent = 'Teclado numérico: mantenha NumLock ligado.';
      control.status.classList.remove('error');
    } else {
      control.status.textContent = '';
      control.status.classList.remove('error');
    }
  }
  updateRosterHint();
}

/** “● = slot ativo”, plus warnings for duplicates and unsaved changes. */
function updateRosterHint() {
  if (!els.rosterHint || !state) return;
  const dirty = state.slots.some((slot) => {
    const meta = slotMeta(slot);
    const accelerator = (draftSlotAccelerators && draftSlotAccelerators.get(slot.slot)) || '';
    return (
      meta.name !== slot.name ||
      meta.color !== slot.color ||
      accelerator !== (slot.accelerator || '')
    );
  });
  const notes = [];
  if (duplicateNameList.length > 0) {
    notes.push(
      `nomes duplicados (${duplicateNameList.join(', ')}) — renomeie antes de salvar`,
    );
  }
  if (dirty) notes.push('alterações não salvas — clique em “Salvar atalhos”');
  els.rosterHint.textContent = notes.length
    ? `● = slot ativo · ${notes.join(' · ')}`
    : '● = slot ativo';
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

/** Diagnostics go to `<userData>/app.log` via the main process. */
function log(message) {
  try {
    if (api && typeof api.logEvent === 'function') api.logEvent(String(message));
  } catch {
    // Logging must never interrupt a capture.
  }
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

  /** Arm (or re-arm) the inactivity timeout, e.g. while typing manually. */
  function armTimer() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      if (!machine.isActive()) return;
      cancelCapture();
      control.status.textContent = 'Captura expirada — tente de novo.';
      control.status.classList.add('error');
    }, CAPTURE_TIMEOUT_MS);
  }

  function teardown() {
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('mousedown', onOutside, true);
    window.removeEventListener('blur', onBlur);
    control.manualInput.removeEventListener('input', onManualInput);
    control.manualInput.removeEventListener('keydown', onManualKey);
    control.manualApply.removeEventListener('click', onManualApply);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (capture && capture.machine === machine) capture = null;
  }

  function cancelCapture() {
    if (!machine.isActive()) return;
    machine.cancel();
    log(`capture cancel: ${control.id}`);
    teardown();
    releaseHotkeys();
    control.paint();
    refreshConflicts();
  }

  function commitCapture(value) {
    const event = machine.finish(value);
    if (event.action !== 'commit') return;
    log(`capture commit: ${control.id} = ${event.accelerator || 'desativado'}`);
    teardown();
    releaseHotkeys();
    control.value = event.accelerator;
    if (typeof control.onCommit === 'function') control.onCommit(control.value);
    control.paint();
    refreshConflicts();
  }

  /**
   * Trade shortcuts with another slot when that is unambiguous: the other
   * slot gets this capture's previous value. Only slots swap; dm/npc/resend
   * keep the duplicate marker instead. The old value must not be shared with
   * a third shortcut, or the trade could create a new duplicate.
   */
  function autoSwap(duplicate) {
    if (!duplicate) return false;
    if (!control.id.startsWith('slot:') || !duplicate.id.startsWith('slot:')) return false;
    const previous = control.value;
    if (!previous || !Accelerator.isValidAccelerator(previous)) return false;
    if (findDuplicate(control.id, previous)) return false;
    const other = controlById.get(duplicate.id);
    if (!other) return false;
    other.value = previous;
    if (typeof other.onCommit === 'function') other.onCommit(previous);
    other.paint();
    return true;
  }

  /**
   * Commit a value typed in the manual field. Same path as the key capture:
   * duplicate check, autoSwap, conflict marker and draft update all happen in
   * `commitCapture`. An invalid value keeps the field and shows the parser
   * message in the status line.
   */
  function applyManual() {
    if (!machine.isActive()) return;
    const parsed = Accelerator.parseAccelerator(control.manualInput.value);
    if (!parsed.ok) {
      control.status.textContent = parsed.message;
      control.status.classList.add('error');
      control.manualInput.focus();
      return;
    }
    if (parsed.accelerator !== '') {
      autoSwap(findDuplicate(control.id, parsed.accelerator));
    }
    commitCapture(parsed.accelerator);
  }

  function onKey(event) {
    if (!machine.isActive()) return;

    // The manual field belongs to the user while it has focus: plain typing
    // and editing keys must not be swallowed (or committed as a shortcut).
    // A real combination (Ctrl/Alt/Meta) still goes through the capture path.
    if (control.manual.contains(event.target)) {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelCapture();
        return;
      }
      if (!event.ctrlKey && !event.altKey && !event.metaKey) return;
    }

    // While capturing the window owns every key: nothing leaks to the app.
    event.preventDefault();
    event.stopPropagation();

    log(
      `capture key ${JSON.stringify({
        key: event.key,
        code: event.code,
        ctrlKey: Boolean(event.ctrlKey),
        altKey: Boolean(event.altKey),
        shiftKey: Boolean(event.shiftKey),
        metaKey: Boolean(event.metaKey),
      })}`
    );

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

    // A combination may already belong to another shortcut. Accept it anyway:
    // trading two shortcuts is impossible if capture refuses the other side,
    // and the conflict marker plus Salvar are what keep the set valid.
    if (result.accelerator !== '') {
      autoSwap(findDuplicate(control.id, result.accelerator));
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

  function onManualInput() {
    if (machine.isActive()) armTimer();
  }

  function onManualKey(event) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    applyManual();
  }

  function onManualApply() {
    applyManual();
  }

  capture = { control, machine, cancel: cancelCapture, applyManual };

  control.root.classList.add('capturing');
  control.root.classList.remove('conflict');
  control.kbd.classList.remove('empty');
  control.kbd.textContent = 'Pressione a combinação — ou digite abaixo.';
  control.status.textContent = 'Capturando atalho… Esc cancela, Backspace desativa.';
  control.status.classList.remove('error');
  control.button.disabled = true;
  control.manual.hidden = false;
  control.manualInput.value = '';
  log(`capture start: ${control.id} (${control.value || 'vazio'})`);

  // Attach the manual-entry handlers before the suspend IPC: the field is
  // already visible, and applying it queues suspend → resume in order.
  control.manualInput.addEventListener('input', onManualInput);
  control.manualInput.addEventListener('keydown', onManualKey);
  control.manualApply.addEventListener('click', onManualApply);

  // Release the OS-level shortcuts before listening: an already registered
  // combo is consumed by `globalShortcut` and never reaches this window's
  // keydown. If the IPC fails, capture anyway — a free combo still works.
  try {
    await queueHotkey(() => api.suspendHotkeys());
  } catch {
    // continue with the capture
  }
  if (!machine.isActive()) return; // cancelled or replaced while suspending

  armTimer();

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

  // Manual entry: some environments never deliver the combination to the
  // window (another app owns it, two instances, a layout that remaps keys).
  // This field lets the GM write the accelerator and take the exact same
  // commit path as the key capture.
  const manual = document.createElement('div');
  manual.className = 'capture-manual';
  manual.hidden = true;

  const manualInput = document.createElement('input');
  manualInput.type = 'text';
  manualInput.className = 'capture-input';
  manualInput.placeholder = 'Control+Alt+1';
  manualInput.spellcheck = false;
  manualInput.autocomplete = 'off';
  manualInput.setAttribute('aria-label', `Digitar atalho ${label}`);

  const manualApply = document.createElement('button');
  manualApply.type = 'button';
  manualApply.className = 'tiny';
  manualApply.textContent = 'Aplicar';
  manualApply.setAttribute('aria-label', `Aplicar atalho digitado ${label}`);

  manual.append(manualInput, manualApply);

  const control = {
    id,
    label,
    root,
    kbd,
    button,
    status,
    manual,
    manualInput,
    manualApply,
    value: '',
    onCommit: typeof onCommit === 'function' ? onCommit : null,
    paint() {
      if (capture && capture.control === control) return;
      manual.hidden = true;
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
  controlById.set(id, control);
  root.append(kbd, button, status, manual);
  return control;
}

function ensureHotkeyControls() {
  for (const name of HOTKEY_NAMES) {
    if (hotkeyControls.has(name)) continue;
    const container = {
      dm: els.hotkeyDm,
      npc: els.hotkeyNpc,
      resend: els.hotkeyResend,
      sceneNext: els.hotkeySceneNext,
      scenePrev: els.hotkeyScenePrev,
    }[name];
    if (!container) continue;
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
  if (els.secretPlainWarn) {
    els.secretPlainWarn.hidden = !state.secretPlain;
    els.secretPlainWarn.textContent = state.secretPlain
      ? 'Aviso: safeStorage indisponível neste sistema — o secret fica em texto puro no config.json.'
      : '';
  }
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

  const meta = slotMeta(slot);

  const key = document.createElement('span');
  key.className = 'key';
  key.textContent = String(slot.slot);
  key.title = slotLabel(slot.slot);

  const swatch = document.createElement('span');
  swatch.className = 'swatch';
  swatch.style.background = meta.color;
  swatch.title = meta.color;

  const name = document.createElement('input');
  name.type = 'text';
  name.value = meta.name;
  name.maxLength = 80;
  name.spellcheck = false;
  name.setAttribute('aria-label', `Nome do slot ${slot.slot}`);
  // Renaming is a draft too: it lands in config with “Salvar atalhos”.
  name.addEventListener('change', () => {
    const nextName = name.value.trim();
    if (!nextName) {
      name.value = meta.name;
      setConfigMsg('O nome do slot não pode ficar vazio', 'error');
      return;
    }
    draftSlots.set(slot.slot, { name: nextName, color: slotMeta(slot).color });
    render();
  });
  name.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      name.blur();
    }
  });

  // Mark a name reused elsewhere: still a draft, but Salvar will refuse it.
  if (duplicateNameList.some((value) => value.toLowerCase() === meta.name.trim().toLowerCase())) {
    item.classList.add('dup-name');
    item.style.outline = '2px solid var(--warn)';
    item.style.outlineOffset = '-2px';
    name.title = 'Nome duplicado no roster — renomeie antes de salvar';
  }

  // Reorder by character: name + colour move, the slot number stays.
  const ordered = state.slots.map((s) => s.slot).sort((a, b) => a - b);
  const position = ordered.indexOf(slot.slot);

  const up = document.createElement('button');
  up.type = 'button';
  up.className = 'tiny move';
  up.textContent = '↑';
  up.title = 'Trocar personagem com o slot anterior';
  up.setAttribute('aria-label', `Mover ${meta.name} para o slot anterior`);
  up.disabled = position <= 0;
  up.addEventListener('click', () => moveSlot(slot.slot, -1));

  const down = document.createElement('button');
  down.type = 'button';
  down.className = 'tiny move';
  down.textContent = '↓';
  down.title = 'Trocar personagem com o próximo slot';
  down.setAttribute('aria-label', `Mover ${meta.name} para o próximo slot`);
  down.disabled = position < 0 || position >= ordered.length - 1;
  down.addEventListener('click', () => moveSlot(slot.slot, 1));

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
    const slots = draftSlotList()
      .filter((entry) => entry.slot !== slot.slot)
      .map(({ slot: number, name: value, color, accelerator }) => ({
        slot: number,
        name: value,
        color,
        accelerator,
      }));
    persist({ slots }, 'Slot removido');
  });

  const main = document.createElement('div');
  main.className = 'slot-main';
  main.append(key, swatch, name, up, down, activate, remove);

  const shortcut = document.createElement('div');
  shortcut.className = 'slot-shortcut';
  const shortcutLabel = document.createElement('span');
  shortcutLabel.textContent = 'atalho';
  const control = createShortcutControl({
    id: `slot:${slot.slot}`,
    label: `do slot ${slot.slot}`,
    value: (draftSlotAccelerators && draftSlotAccelerators.get(slot.slot)) || '',
    onCommit: (value) => {
      draftSlotAccelerators.set(slot.slot, value);
    },
  });
  slotControls.set(slot.slot, control);
  shortcut.append(shortcutLabel, control.root);
  item.append(main, shortcut);
  return item;
}

function renderRoster(force) {
  const signature = JSON.stringify({
    slots: state.slots,
    active: state.activeSlot,
    accelerators: [...draftSlotAccelerators.entries()],
    meta: draftSlots ? [...draftSlots.entries()] : [],
  });
  if (!force && signature === rosterSignature) return;
  rosterSignature = signature;

  duplicateNameList = duplicateSlotNames();
  slotControls.clear();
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

/** Scene dropdown + name field. Only rebuilt when a scene id/name changes. */
function renderScenes() {
  const scenes = state.scenes || [];
  const signature = `${scenes.map((scene) => `${scene.id}:${scene.name}`).join('|')}|${state.activeScene}`;
  if (signature !== sceneSignature) {
    sceneSignature = signature;
    els.sceneSelect.textContent = '';
    for (const scene of scenes) {
      const option = document.createElement('option');
      option.value = scene.id;
      option.textContent = `${scene.index}. ${scene.name}`;
      els.sceneSelect.append(option);
    }
  }
  if (document.activeElement !== els.sceneSelect) {
    els.sceneSelect.value = state.activeScene;
  }
  if (document.activeElement !== els.sceneName) {
    const active = scenes.find((scene) => scene.id === state.activeScene);
    els.sceneName.value = active ? active.name : '';
  }
}

function render() {
  if (!state) return;
  reconcileDrafts();
  els.lastLabel.textContent = state.lastLabel || '—';
  els.lastLabel.style.color = state.lastLabel ? 'var(--text)' : 'var(--muted)';
  renderScenes();
  renderStatus();
  renderConfig();
  renderRoster(false);
  refreshConflicts();
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Persist a draft. `resetScope` decides which drafts are re-synced from the
 * saved state: 'hotkeys' (Salvar Configuração / Salvar Atalhos), 'all'
 * (Salvar atalhos do roster) or falsy (no reset — e.g. a HUD toggle).
 * Resetting everything on a settings save used to throw away the GM's unsaved
 * slot edits.
 */
async function persist(draft, okMessage, resetScope) {
  if (busy) return false;
  busy = true;
  try {
    const result = await api.saveConfig(draft);
    if (result && result.ok && result.state) {
      state = result.state;
      if (resetScope === 'all') resetDrafts();
      else if (resetScope === 'hotkeys') resetHotkeyDrafts();
      rosterSignature = '';
      render();
      setConfigMsg(okMessage || 'Salvo', 'ok');
      return true;
    }
    reportInvalid((result && result.message) || 'Não foi possível salvar');
    return false;
  } catch (err) {
    reportInvalid(`Erro ao salvar: ${err.message}`);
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
    reportInvalid(invalid);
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
    await persist(draft, 'Configuração salva', 'hotkeys');
  } finally {
    els.saveConfig.disabled = false;
  }
}

async function saveHotkeys() {
  reconcileDrafts();
  const invalid = validateDrafts();
  if (invalid) {
    reportInvalid(invalid);
    return;
  }
  els.saveHotkeys.disabled = true;
  try {
    await persist({ hotkeys: { ...draftHotkeys } }, 'Atalhos salvos', 'hotkeys');
  } finally {
    els.saveHotkeys.disabled = false;
  }
}

async function saveSlotShortcuts() {
  reconcileDrafts();
  const invalid = validateDrafts();
  if (invalid) {
    reportInvalid(invalid);
    return;
  }
  // Same rule as main: two characters cannot share a name (case/space apart).
  const duplicates = duplicateSlotNames();
  if (duplicates.length > 0) {
    reportInvalid(
      `Nomes duplicados: ${duplicates.join(', ')} — renomeie os slots antes de salvar`,
    );
    return;
  }
  // Names, colours, order and accelerators are all saved together.
  const slots = draftSlotList();
  els.saveSlots.disabled = true;
  try {
    await persist({ slots }, 'Roster e atalhos salvos', 'all');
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

/**
 * Swap a character with its neighbour (by slot number). Still a draft: the
 * roster only changes in config on “Salvar atalhos”.
 */
function moveSlot(slotNumber, direction) {
  const ordered = state.slots.map((slot) => slot.slot).sort((a, b) => a - b);
  const index = ordered.indexOf(slotNumber);
  const target = ordered[index + direction];
  if (index < 0 || target == null) return;
  const swapped = Accelerator.swapSlots(draftSlotList(), slotNumber, target);
  for (const entry of swapped) {
    draftSlots.set(entry.slot, { name: entry.name, color: entry.color });
  }
  render();
}

function addSlot() {
  const used = new Set(state.slots.map((s) => s.slot));
  const slotNumber = nextFreeSlot(used);
  if (!slotNumber) {
    setConfigMsg('Máximo de 9 slots', 'error');
    return;
  }
  const roster = draftSlotList();
  const slots = [
    ...roster,
    {
      slot: slotNumber,
      name: `Personagem ${slotNumber}`,
      color: PALETTE[(slotNumber - 1) % PALETTE.length],
      // The slot's own number may already be taken (after a removal) or its
      // neighbour's shortcut may have been moved: pick a free one.
      accelerator: Accelerator.findFreeAccelerator(roster, draftHotkeys, slotNumber),
    },
  ].sort((a, b) => a.slot - b.slot);
  persist({ slots }, 'Slot adicionado');
}

/** Shared handler for the three scene IPCs: adopt the returned state. */
async function sceneAction(promise, okMessage) {
  try {
    const result = await promise;
    if (result && result.ok && result.state) {
      state = result.state;
      resetDrafts();
      rosterSignature = '';
      sceneSignature = '';
      render();
      setConfigMsg(okMessage || 'Cena atualizada', 'ok');
      return;
    }
    reportInvalid((result && result.message) || 'Não foi possível atualizar a cena');
  } catch (err) {
    reportInvalid(`Erro na cena: ${err.message}`);
  }
}

function switchScene(id) {
  if (!id || id === state.activeScene) return;
  sceneAction(api.switchScene(id), 'Cena trocada');
}

function createScene() {
  sceneAction(api.createScene(els.sceneName.value.trim()), 'Cena criada');
}

function renameScene() {
  sceneAction(api.renameScene(els.sceneName.value.trim()), 'Cena renomeada');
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

/** Inline warning under the secret field when the disk keeps it in plain text. */
function buildSecretWarning() {
  const note = document.createElement('p');
  note.className = 'hint';
  note.hidden = true;
  note.setAttribute('role', 'status');
  note.style.margin = '6px 0 0';
  note.style.fontSize = '11px';
  note.style.lineHeight = '1.35';
  note.style.color = 'var(--warn)';
  const anchor = els.secret.closest('label') || els.secret;
  anchor.insertAdjacentElement('afterend', note);
  els.secretPlainWarn = note;
}

function wire() {
  buildResendButton();
  buildSecretWarning();
  // Best-effort: a renderer going away mid-capture must not leave the global
  // shortcuts unregistered (main also has a 30 s watchdog for this).
  window.addEventListener('beforeunload', () => {
    try {
      api.resumeHotkeys();
    } catch {
      // The bridge may already be gone during teardown.
    }
  });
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
  els.sceneSelect.addEventListener('change', () => switchScene(els.sceneSelect.value));
  els.sceneNew.addEventListener('click', createScene);
  els.sceneRename.addEventListener('click', renameScene);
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
    // A scene switch (hotkey, tray) brings a different roster with the same
    // slot numbers: drafts must start over or they show the old scene's names.
    const previousScene = state ? state.activeScene : null;
    state = next;
    if (previousScene && next.activeScene && previousScene !== next.activeScene) {
      resetDrafts();
      rosterSignature = '';
      sceneSignature = '';
    }
    // Keep unsaved captures: only reconcile slots that appeared/disappeared.
    reconcileDrafts();
    render();
  });

  api.onNpcPrompt(() => openNpcPrompt());
}

boot();
