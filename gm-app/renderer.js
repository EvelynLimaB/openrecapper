'use strict';

/**
 * Renderer — plain JS, no Node. Everything privileged goes through
 * `window.gm` (see preload.js). Text from config is always written with
 * textContent, never innerHTML.
 */

const api = window.gm;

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
  hotkeyDm: document.getElementById('hotkeyDm'),
  hotkeyNpc: document.getElementById('hotkeyNpc'),
  hotkeyResend: document.getElementById('hotkeyResend'),
  footDm: document.getElementById('footDm'),
  footSlots: document.getElementById('footSlots'),
  footNpc: document.getElementById('footNpc'),
  footResend: document.getElementById('footResend'),
  roster: document.getElementById('roster'),
  addSlot: document.getElementById('addSlot'),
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
  if (document.activeElement !== els.webhookUrl) {
    els.webhookUrl.value = state.webhookUrl || '';
  }
  // Never wipe a secret the user is mid-way through typing.
  if (document.activeElement !== els.secret) {
    els.secret.value = '';
  }
  els.secret.placeholder = state.hasSecret ? '•••••••• (salvo — deixe vazio para manter)' : 'não configurado';
  if (document.activeElement !== els.alwaysOnTop) {
    els.alwaysOnTop.checked = Boolean(state.alwaysOnTop);
  }

  const hotkeys = state.hotkeys || {};
  const pairs = [
    [els.hotkeyDm, hotkeys.dm],
    [els.hotkeyNpc, hotkeys.npc],
    [els.hotkeyResend, hotkeys.resend],
  ];
  for (const [input, value] of pairs) {
    if (document.activeElement !== input) input.value = value || '';
  }

  els.dmUser.textContent = state.dmUserId
    ? `DM no servidor: <@${state.dmUserId}>`
    : 'DM no servidor: não definido';

  els.footDm.textContent = hotkeys.dm || '—';
  els.footNpc.textContent = hotkeys.npc || '—';
  els.footResend.textContent = hotkeys.resend || '—';
  const slots = state.slots || [];
  els.footSlots.textContent =
    slots.length > 1 ? `${slots[0].accelerator}…` : slots[0] ? slots[0].accelerator : '—';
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
  const accel = document.createElement('input');
  accel.type = 'text';
  accel.className = 'accel';
  accel.value = slot.accelerator || '';
  accel.maxLength = 64;
  accel.spellcheck = false;
  accel.setAttribute('aria-label', `Atalho do slot ${slot.slot}`);
  accel.title = 'Control, Alt, Shift ou Command + uma tecla';
  accel.addEventListener('change', () => {
    const value = accel.value.trim();
    const slots = state.slots.map((s) =>
      s.slot === slot.slot ? { ...s, accelerator: value } : s,
    );
    persist({ slots }, `Atalho do slot ${slot.slot} salvo`);
  });
  accel.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      accel.blur();
    }
  });
  shortcut.append(shortcutLabel, accel);
  item.append(main, shortcut);
  return item;
}

function renderRoster(force) {
  const signature = JSON.stringify({
    slots: state.slots,
    active: state.activeSlot,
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
  els.lastLabel.textContent = state.lastLabel || '—';
  els.lastLabel.style.color = state.lastLabel ? 'var(--text)' : 'var(--muted)';
  renderStatus();
  renderConfig();
  renderRoster(false);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function persist(draft, okMessage) {
  if (busy) return;
  busy = true;
  try {
    const result = await api.saveConfig(draft);
    if (result && result.ok && result.state) {
      state = result.state;
      rosterSignature = '';
      render();
      setConfigMsg(okMessage || 'Salvo', 'ok');
    } else {
      setConfigMsg((result && result.message) || 'Não foi possível salvar', 'error');
    }
  } catch (err) {
    setConfigMsg(`Erro ao salvar: ${err.message}`, 'error');
  } finally {
    busy = false;
  }
}

async function saveSettings() {
  const draft = {
    webhookUrl: els.webhookUrl.value.trim(),
    alwaysOnTop: els.alwaysOnTop.checked,
    hotkeys: {
      dm: els.hotkeyDm.value.trim(),
      npc: els.hotkeyNpc.value.trim(),
      resend: els.hotkeyResend.value.trim(),
    },
  };
  const secret = els.secret.value;
  if (secret.length > 0) draft.secret = secret;

  els.saveConfig.disabled = true;
  try {
    await persist(draft, 'Configuração salva');
  } finally {
    els.saveConfig.disabled = false;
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
  wire();
  try {
    state = await api.getState();
    render();
  } catch (err) {
    els.status.textContent = `Erro ao carregar: ${err.message}`;
    els.status.className = 'error';
  }

  api.onState((next) => {
    state = next;
    render();
  });

  api.onNpcPrompt(() => openNpcPrompt());
}

boot();
