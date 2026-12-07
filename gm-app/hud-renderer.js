'use strict';

/**
 * HUD renderer — plain JS, no Node. State arrives from main over `hud:state`
 * (see hud-preload.js). Every piece of text is written with textContent.
 */

const api = window.hud;

const els = {
  card: document.getElementById('hudCard'),
  caption: document.getElementById('hudCaption'),
  close: document.getElementById('hudClose'),
  colorBar: document.getElementById('colorBar'),
  labelName: document.getElementById('labelName'),
  status: document.getElementById('hudStatus'),
  slotStrip: document.getElementById('slotStrip'),
  sceneTag: document.getElementById('sceneTag'),
  npcBox: document.getElementById('npcBox'),
  npcInput: document.getElementById('npcInput'),
  npcHint: document.getElementById('npcHint'),
};

const DEFAULT_COLOR = '#4f9cf0';
const DEFAULT_HINT = 'Enter cria e seleciona · Esc cancela';

let current = null;
let slotsSignature = '';

function hexColor(value) {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : DEFAULT_COLOR;
}

/** Paint label, colour bar and status. */
function renderMain(state) {
  const color = hexColor(state.color);
  els.card.style.setProperty('--slot', color);
  els.colorBar.style.background = color;

  const label = String(state.label || '');
  els.labelName.textContent = label || '—';
  els.labelName.classList.toggle('empty', !label);

  const status = state.status || { kind: 'idle', text: '' };
  els.status.textContent = String(status.text || '');
  els.status.className = status.kind || 'idle';
  els.caption.textContent = state.mode === 'npc' ? 'Novo NPC' : 'OpenRecapper';
}

/** Rebuild the slot strip only when slots/active changed. */
function renderSlots(state) {
  const slots = Array.isArray(state.slots) ? state.slots : [];
  const signature = JSON.stringify({ slots, active: state.activeSlot });
  if (signature === slotsSignature) return;
  slotsSignature = signature;

  els.slotStrip.textContent = '';
  for (const slot of slots) {
    const pill = document.createElement('span');
    pill.className = 'slot';
    if (slot.slot === state.activeSlot) pill.classList.add('active');
    pill.title = `${slot.slot}. ${slot.name}`;

    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = String(slot.slot);

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = String(slot.name || '');

    pill.append(num, name);
    els.slotStrip.append(pill);
  }
  els.slotStrip.hidden = slots.length === 0;
}

/** `Cena 2/3` pill; hidden while the config has a single scene. */
function renderScene(state) {
  const scene = state.scene && typeof state.scene === 'object' ? state.scene : null;
  const count = scene ? Number(scene.count) || 0 : 0;
  const index = scene ? Number(scene.index) || 0 : 0;
  if (!scene || count <= 1 || index < 1) {
    els.sceneTag.hidden = true;
    els.sceneTag.textContent = '';
    els.sceneTag.removeAttribute('title');
    return;
  }
  els.sceneTag.hidden = false;
  els.sceneTag.textContent = `Cena ${index}/${count}`;
  els.sceneTag.title = scene.name
    ? `Cena ${index}/${count} — ${scene.name}`
    : `Cena ${index}/${count}`;
}

/**
 * Compact mirrors `hud.compact`: CSS hides the slot strip and main pins the
 * window to 120 px. NPC mode is always expanded (main forces it too).
 */
function renderCompact(state) {
  const compact = Boolean(state.compact) && state.mode !== 'npc';
  els.card.dataset.compact = compact ? 'true' : 'false';
}

function setNpcMode(mode) {
  const open = mode === 'npc';
  els.npcBox.classList.toggle('open', open);
  els.card.dataset.mode = open ? 'npc' : 'normal';
  els.npcHint.textContent = DEFAULT_HINT;
  els.npcHint.classList.remove('error');

  if (open) {
    els.npcInput.value = '';
    // The window is shown and focused by main just before this state arrives.
    requestAnimationFrame(() => els.npcInput.focus());
  }
}

function render(state) {
  if (!state || typeof state !== 'object') return;
  current = state;
  renderMain(state);
  renderSlots(state);
  renderScene(state);
  renderCompact(state);

  const mode = state.mode === 'npc' ? 'npc' : 'normal';
  if (els.card.dataset.mode !== mode) setNpcMode(mode);
  else if (mode === 'npc') els.npcInput.focus();
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

function submitNpc() {
  const name = els.npcInput.value.trim();
  if (!name) {
    els.npcHint.textContent = 'Informe um nome';
    els.npcHint.classList.add('error');
    els.npcInput.focus();
    return;
  }
  api.submitNpc(name);
  els.npcInput.value = '';
  els.npcHint.textContent = 'Enviando…';
  els.npcHint.classList.remove('error');
}

els.npcInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    submitNpc();
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    api.cancelNpc();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && (!current || current.mode !== 'npc')) {
    event.preventDefault();
    api.hide();
  }
});

els.close.addEventListener('click', () => api.hide());

/**
 * Card click toggles compact/expanded. The NPC prompt keeps its own clicks
 * (typing/focus) and the close button already has a handler; NPC mode is
 * skipped because main forces the expanded window while the prompt is open.
 */
els.card.addEventListener('click', (event) => {
  if (els.npcBox.contains(event.target) || els.close.contains(event.target)) return;
  if (!current || current.mode === 'npc') return;
  api.toggleCompact();
});

api.onState(render);
