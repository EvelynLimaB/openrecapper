'use strict';

/**
 * OpenRecapper GM app — main process.
 *
 * One window + one tray + a handful of global hotkeys. Each hotkey builds an
 * `ocr:` command signed with CONTROL_SECRET and POSTs it to the private-channel
 * webhook. The `at` field is the instant of the key press, so the label timeline
 * stays correct even when the network is slow.
 *
 * The signing function is pure and exported at the bottom so `test-sign.js` can
 * assert on it with plain Node (no Electron needed).
 */

const path = require('node:path');
const fs = require('node:fs');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const https = require('node:https');
const http = require('node:http');

/**
 * Electron is required lazily: when this file is loaded by plain `node`
 * (test-sign.js) `require('electron')` resolves to the npm shim that exports a
 * path string instead of the runtime API.
 */
let electron = null;
try {
  const mod = require('electron');
  if (mod && typeof mod === 'object' && mod.app) electron = mod;
} catch {
  electron = null;
}

const SEND_TIMEOUT_MS = 8000;
const MAX_SLOTS = 9;
const MAX_NAME_LENGTH = 80;
const MAX_STATUS_LENGTH = 300;

const DEFAULT_CONFIG = {
  webhookUrl: '',
  secret: '',
  slots: [{ slot: 1, name: 'Kasane', color: '#3498DB' }],
  activeSlot: 1,
  alwaysOnTop: true,
};

/** Palette used for auto-coloured NPCs. */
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

// ---------------------------------------------------------------------------
// Signing (pure)
// ---------------------------------------------------------------------------

function base64UrlEncode(buffer) {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlDecode(value) {
  const normalized = String(value).replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

/**
 * Build the wire string: `ocr:<b64url(json)>.<b64url(hmac_sha256(b64url(json), secret))>`.
 * @param {object} payload
 * @param {string} secret
 * @returns {string}
 */
function encodeCommand(payload, secret) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('secret vazio: configure CONTROL_SECRET antes de enviar comandos');
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('payload inválido');
  }
  const json = JSON.stringify(payload);
  const segment = base64UrlEncode(Buffer.from(json, 'utf8'));
  const mac = crypto.createHmac('sha256', secret).update(segment).digest();
  return `ocr:${segment}.${base64UrlEncode(mac)}`;
}

/** Signature segment for verification in tests. */
function signSegment(segment, secret) {
  return base64UrlEncode(crypto.createHmac('sha256', secret).update(segment).digest());
}

/** Split a wire command into its two segments, or null when malformed. */
function splitCommand(wire) {
  if (typeof wire !== 'string' || !wire.startsWith('ocr:')) return null;
  const rest = wire.slice(4);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot === rest.length - 1) return null;
  return { segment: rest.slice(0, dot), signature: rest.slice(dot + 1) };
}

// ---------------------------------------------------------------------------
// Pure helpers (config normalisation, ids, colors)
// ---------------------------------------------------------------------------

function isHexColor(value) {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
}

function clampName(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
}

function normalizeSlots(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const slots = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const slot = Number.parseInt(String(raw.slot), 10);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) continue;
    if (seen.has(slot)) continue;
    const name = clampName(raw.name);
    if (!name) continue;
    seen.add(slot);
    slots.push({
      slot,
      name,
      color: isHexColor(raw.color) ? String(raw.color).toUpperCase() : PALETTE[(slot - 1) % PALETTE.length],
    });
  }
  slots.sort((a, b) => a.slot - b.slot);
  return slots;
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const slots = normalizeSlots(source.slots);
  const activeSlot = Number.parseInt(String(source.activeSlot), 10);
  const config = {
    webhookUrl: typeof source.webhookUrl === 'string' ? source.webhookUrl.trim() : '',
    secret: typeof source.secret === 'string' ? source.secret : '',
    slots: slots.length > 0 ? slots : DEFAULT_CONFIG.slots.map((s) => ({ ...s })),
    activeSlot: Number.isInteger(activeSlot) ? activeSlot : 0,
    alwaysOnTop: typeof source.alwaysOnTop === 'boolean' ? source.alwaysOnTop : true,
  };
  if (!config.slots.some((s) => s.slot === config.activeSlot)) {
    config.activeSlot = config.slots[0] ? config.slots[0].slot : 0;
  }
  return config;
}

function isConfigured(config) {
  return Boolean(config && config.webhookUrl && config.secret);
}

function pickColor(name, slots) {
  const used = new Set((slots || []).map((s) => String(s.color || '').toUpperCase()));
  let hash = 0;
  for (const ch of String(name)) {
    hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  }
  const start = hash % PALETTE.length;
  for (let i = 0; i < PALETTE.length; i += 1) {
    const candidate = PALETTE[(start + i) % PALETTE.length];
    if (!used.has(candidate)) return candidate;
  }
  // Palette exhausted (9 slots, 9 colours): derive from the hash.
  const value = (hash % 0xffffff).toString(16).padStart(6, '0');
  return `#${value.toUpperCase()}`;
}

function validateWebhookUrl(value) {
  if (!value) return { ok: true, url: '' };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, message: 'URL do webhook inválida' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, message: 'A URL do webhook precisa ser http(s)' };
  }
  if (url.protocol === 'http:') {
    const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
    if (!local) {
      return { ok: false, message: 'Use https:// — o Discord só aceita webhook por HTTPS' };
    }
  }
  return { ok: true, url: url.toString() };
}

// ---------------------------------------------------------------------------
// Webhook transport (fetch with an https fallback, 8 s timeout)
// ---------------------------------------------------------------------------

function postWithNode(url, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      reject(new Error('URL do webhook inválida'));
      return;
    }
    const lib = target.protocol === 'http:' ? http : https;
    const payload = Buffer.from(body, 'utf8');
    const req = lib.request(
      target,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': payload.length,
          'user-agent': 'ocr-gm-app/0.1 (+openrecapper)',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').slice(0, 200);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: res.statusCode });
          } else {
            reject(new Error(`HTTP ${res.statusCode}${text ? `: ${text}` : ''}`));
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('timeout de 8 s'));
    });
    req.on('error', (err) => reject(err));
    req.end(payload);
  });
}

async function postWebhook(url, body, timeoutMs = SEND_TIMEOUT_MS) {
  if (typeof fetch === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout de 8 s')), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
      }
      return { status: res.status };
    } catch (err) {
      if (err && err.name === 'AbortError') throw new Error('timeout de 8 s');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  return postWithNode(url, body, timeoutMs);
}

// ---------------------------------------------------------------------------
// Tray / window icon — generated at runtime, no binary asset in the repo
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

/** Draw a simple rounded badge as a PNG buffer (RGBA, no text glyphs). */
function buildIconPng(size) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const radius = size * 0.47;
  for (let y = 0; y < size; y += 1) {
    raw[y * stride] = 0; // filter: none
    for (let x = 0; x < size; x += 1) {
      const i = y * stride + 1 + x * 4;
      const dist = Math.hypot(x - cx, y - cy);
      const coverage = Math.max(0, Math.min(1, radius - dist + 0.5));
      const t = size > 1 ? y / (size - 1) : 0;
      let r = Math.round(60 + 46 * t);
      let g = Math.round(120 + 70 * t);
      let b = Math.round(198 + 40 * t);
      // Inner ring reads as a recording dot at tray size.
      if (Math.abs(dist - radius * 0.42) < size * 0.085) {
        r = 245;
        g = 247;
        b = 250;
      }
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = Math.round(255 * coverage);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createIconImage() {
  if (!electron) return null;
  try {
    const image = electron.nativeImage.createFromBuffer(buildIconPng(64));
    if (!image.isEmpty()) return image;
  } catch {
    // fall through
  }
  return electron.nativeImage.createEmpty();
}

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------

const APP_ID = 'com.openrecapper.gm';
const state = {
  config: normalizeConfig(DEFAULT_CONFIG),
  lastLabel: '',
  status: { kind: 'idle', message: 'Aguardando configuração', at: 0 },
  shortcutErrors: [],
  pending: null, // last command that failed to deliver (kept for Ctrl+Alt+R)
  lastCommand: null,
};

let runtime = null; // { app, BrowserWindow, Tray, Menu, ipcMain, globalShortcut }
let win = null;
let tray = null;
let iconImage = null;
let quitting = false;

function setStatus(kind, message) {
  state.status = {
    kind,
    message: String(message || '').slice(0, MAX_STATUS_LENGTH),
    at: Date.now(),
  };
  broadcast();
}

function snapshot() {
  const config = state.config;
  return {
    configured: isConfigured(config),
    webhookUrl: config.webhookUrl,
    hasSecret: Boolean(config.secret),
    slots: config.slots.map((s) => ({ ...s })),
    activeSlot: config.activeSlot,
    alwaysOnTop: config.alwaysOnTop,
    lastLabel: state.lastLabel,
    status: { ...state.status },
    shortcutErrors: state.shortcutErrors.slice(),
    pendingLabel: state.pending ? state.pending.label : '',
    canResend: Boolean(state.pending || state.lastCommand),
  };
}

function broadcast() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('state', snapshot());
  }
}

// ---------------------------------------------------------------------------
// Config persistence (atomic: tmp + fsync + rename)
// ---------------------------------------------------------------------------

function configFile() {
  return path.join(runtime.app.getPath('userData'), 'config.json');
}

function loadConfig() {
  const file = configFile();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    state.config = normalizeConfig(DEFAULT_CONFIG);
    return;
  }
  try {
    state.config = normalizeConfig(JSON.parse(text));
  } catch {
    const backup = `${file}.bak`;
    try {
      fs.renameSync(file, backup);
    } catch {
      // ignore: a corrupt config is still replaced on next save
    }
    state.config = normalizeConfig(DEFAULT_CONFIG);
    setStatus('error', `config.json ilegível — backup em ${path.basename(backup)}`);
  }
}

async function saveConfig(config) {
  const file = configFile();
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true });
  const body = `${JSON.stringify(config, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const handle = await fs.promises.open(tmp, 'w');
  try {
    await handle.writeFile(body, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.rename(tmp, file);
}

// ---------------------------------------------------------------------------
// Command building + delivery
// ---------------------------------------------------------------------------

function makePayload({ cmd, name, color, at }) {
  const payload = {
    v: 1,
    cmd,
    name,
    at: typeof at === 'number' ? at : Date.now(),
    id: crypto.randomUUID(),
  };
  if (color) payload.color = color;
  return payload;
}

/**
 * Deliver one command. Keeps the payload (same `at`, same `id`) when delivery
 * fails so Ctrl+Alt+R can resend it verbatim.
 */
async function deliver(command) {
  const { webhookUrl, secret } = state.config;
  if (!webhookUrl || !secret) {
    setStatus('error', 'Não configurado: informe webhook e secret na janela');
    return { ok: false, message: 'não configurado' };
  }
  const { url, ok, message } = validateWebhookUrl(webhookUrl);
  if (!ok) {
    setStatus('error', message);
    return { ok: false, message };
  }

  let wire;
  try {
    wire = encodeCommand(command.payload, secret);
  } catch (err) {
    setStatus('error', err.message);
    return { ok: false, message: err.message };
  }

  state.lastCommand = command;
  setStatus('pending', `Enviando “${command.label}”…`);
  try {
    await postWebhook(url, JSON.stringify({ content: wire }), SEND_TIMEOUT_MS);
  } catch (err) {
    state.pending = command;
    setStatus('error', `Falha ao enviar “${command.label}”: ${err.message} — Ctrl+Alt+R reenvia`);
    return { ok: false, message: err.message };
  }
  state.pending = null;
  state.lastLabel = command.label;
  setStatus('ok', `Enviado: ${command.label}`);
  return { ok: true };
}

function sendAs(name) {
  const label = name;
  return deliver({
    payload: makePayload({ cmd: 'as', name, at: Date.now() }),
    label,
  });
}

function sendSlot(slotNumber) {
  const slot = state.config.slots.find((s) => s.slot === slotNumber);
  if (!slot) {
    setStatus('error', `Slot ${slotNumber} não existe — adicione no roster`);
    return Promise.resolve({ ok: false, message: 'slot vazio' });
  }
  state.config.activeSlot = slot.slot;
  return sendAs(slot.name);
}

async function resendLast() {
  const command = state.pending || state.lastCommand;
  if (!command) {
    setStatus('error', 'Nada para reenviar ainda');
    return { ok: false, message: 'nada para reenviar' };
  }
  // Same payload object: same `at` and same `id` (idempotent in the bot).
  return deliver(command);
}

async function createNpc(rawName) {
  const name = clampName(rawName);
  if (!name) return { ok: false, message: 'Informe um nome para o NPC' };
  const at = Date.now();
  const color = pickColor(name, state.config.slots);
  const added = await deliver({
    payload: makePayload({ cmd: 'add', name, at, color }),
    label: name,
  });
  if (!added.ok) return { ok: false, message: `add falhou: ${added.message}` };
  const applied = await deliver({
    payload: makePayload({ cmd: 'as', name, at }),
    label: name,
  });
  if (!applied.ok) return { ok: false, message: `NPC criado, mas o modo falhou: ${applied.message}` };
  return { ok: true, message: `NPC “${name}” ativo` };
}

// ---------------------------------------------------------------------------
// Window + tray + shortcuts (Electron only)
// ---------------------------------------------------------------------------

function showWindow() {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  const { BrowserWindow } = electron;
  win = new BrowserWindow({
    width: 380,
    height: 560,
    minWidth: 360,
    minHeight: 520,
    show: false,
    title: 'OpenRecapper GM',
    backgroundColor: '#1b1c20',
    autoHideMenuBar: true,
    alwaysOnTop: Boolean(state.config.alwaysOnTop),
    icon: iconImage || undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: false,
      devTools: true,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
}

function buildTrayMenu() {
  const { Menu } = electron;
  const items = [
    { label: 'Mostrar janela', click: () => showWindow() },
    { label: 'Esconder janela', click: () => win && win.hide() },
    { type: 'separator' },
    {
      label: 'Modo DM  (Ctrl+Alt+0)',
      click: () => {
        sendAs('DM');
      },
    },
  ];
  for (const slot of state.config.slots) {
    const marker = slot.slot === state.config.activeSlot ? '● ' : '   ';
    items.push({
      label: `${marker}${slot.slot}. ${slot.name}  (Ctrl+Alt+${slot.slot})`,
      click: () => {
        sendSlot(slot.slot);
      },
    });
  }
  items.push(
    { type: 'separator' },
    {
      label: 'Novo NPC…  (Ctrl+Alt+N)',
      click: () => {
        showWindow();
        if (win && !win.isDestroyed()) win.webContents.send('npc-prompt');
      },
    },
    {
      label: state.pending ? 'Reenviar último (pendente)' : 'Reenviar último  (Ctrl+Alt+R)',
      click: () => {
        resendLast();
      },
    },
    { type: 'separator' },
    {
      label: 'Sair',
      click: () => {
        quitting = true;
        electron.app.quit();
      },
    },
  );
  return Menu.buildFromTemplate(items);
}

function refreshTray() {
  if (!tray || tray.isDestroyed()) return;
  tray.setToolTip(
    isConfigured(state.config)
      ? `OpenRecapper GM — último: ${state.lastLabel || '—'}`
      : 'OpenRecapper GM — não configurado',
  );
  tray.setContextMenu(buildTrayMenu());
}

function createTray() {
  const { Tray } = electron;
  try {
    tray = new Tray(iconImage || electron.nativeImage.createEmpty());
    tray.on('click', () => showWindow());
    refreshTray();
  } catch (err) {
    tray = null;
    setStatus('error', `Bandeja indisponível: ${err.message}`);
  }
}

function registerShortcuts() {
  const { globalShortcut } = electron;
  globalShortcut.unregisterAll();
  const failures = [];

  const register = (accelerator, label, handler) => {
    try {
      const ok = globalShortcut.register(accelerator, handler);
      if (!ok) failures.push(label);
    } catch (err) {
      failures.push(`${label} (${err.message})`);
    }
  };

  register('Control+Alt+0', 'Ctrl+Alt+0 (DM)', () => {
    sendAs('DM');
  });

  for (const slot of state.config.slots) {
    register(`Control+Alt+${slot.slot}`, `Ctrl+Alt+${slot.slot} (${slot.name})`, () => {
      sendSlot(slot.slot);
    });
  }

  register('Control+Alt+N', 'Ctrl+Alt+N (novo NPC)', () => {
    showWindow();
    if (win && !win.isDestroyed()) win.webContents.send('npc-prompt');
  });

  register('Control+Alt+R', 'Ctrl+Alt+R (reenviar)', () => {
    resendLast();
  });

  state.shortcutErrors = failures;
  if (failures.length > 0) {
    setStatus('error', `Atalho em uso por outro app: ${failures.join(', ')}`);
  }
  broadcast();
}

function applyAlwaysOnTop(value) {
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(Boolean(value));
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function handleSaveConfig(draft) {
  const input = draft && typeof draft === 'object' ? draft : {};
  const next = { ...state.config };

  if (typeof input.webhookUrl === 'string') {
    const check = validateWebhookUrl(input.webhookUrl.trim());
    if (!check.ok) return { ok: false, message: check.message };
    next.webhookUrl = check.url;
  }
  if (input.clearSecret === true) {
    next.secret = '';
  } else if (typeof input.secret === 'string' && input.secret.length > 0) {
    next.secret = input.secret;
  }
  if (Array.isArray(input.slots)) {
    const slots = normalizeSlots(input.slots);
    if (slots.length === 0) return { ok: false, message: 'Mantenha ao menos um slot no roster' };
    next.slots = slots;
  }
  if (Number.isInteger(input.activeSlot)) {
    next.activeSlot = input.activeSlot;
  }
  if (typeof input.alwaysOnTop === 'boolean') {
    next.alwaysOnTop = input.alwaysOnTop;
  }
  if (!next.slots.some((s) => s.slot === next.activeSlot)) {
    next.activeSlot = next.slots[0].slot;
  }

  state.config = next;
  applyAlwaysOnTop(next.alwaysOnTop);
  registerShortcuts();
  refreshTray();

  return saveConfig(next)
    .then(() => {
      setStatus('ok', 'Configuração salva');
      return { ok: true, state: snapshot() };
    })
    .catch((err) => {
      setStatus('error', `Não foi possível salvar: ${err.message}`);
      return { ok: false, message: err.message };
    });
}

function registerIpc() {
  const { ipcMain } = electron;

  ipcMain.handle('config:get', () => snapshot());

  ipcMain.handle('config:save', (_event, draft) => handleSaveConfig(draft));

  ipcMain.handle('slot:activate', (_event, slotNumber) => {
    const slot = state.config.slots.find((s) => s.slot === Number(slotNumber));
    if (!slot) return { ok: false, message: 'slot inexistente' };
    state.config.activeSlot = slot.slot;
    saveConfig(state.config)
      .then(() => {
        refreshTray();
        setStatus('ok', `Slot ativo: ${slot.name}`);
      })
      .catch((err) => setStatus('error', `Não foi possível salvar: ${err.message}`));
    return { ok: true, state: snapshot() };
  });

  ipcMain.handle('npc:create', (_event, name) => createNpc(name));

  ipcMain.handle('command:resend', () => resendLast());

  ipcMain.handle('window:hide', () => {
    if (win && !win.isDestroyed()) win.hide();
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function whenReady() {
  const { app } = electron;
  runtime = {
    app,
    BrowserWindow: electron.BrowserWindow,
    Tray: electron.Tray,
    Menu: electron.Menu,
    ipcMain: electron.ipcMain,
    globalShortcut: electron.globalShortcut,
  };

  app.setAppUserModelId(APP_ID);

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => showWindow());

  app.whenReady().then(() => {
    loadConfig();
    iconImage = createIconImage();
    registerIpc();
    createWindow();
    createTray();
    registerShortcuts();
    if (!isConfigured(state.config)) {
      setStatus('idle', 'Não configurado: cole o webhook e o secret');
    } else {
      setStatus('idle', 'Pronto — atalhos ativos');
    }
  });

  app.on('activate', () => showWindow());

  app.on('window-all-closed', () => {
    // The tray keeps the app alive; quitting is explicit via the tray menu.
  });

  app.on('before-quit', () => {
    quitting = true;
  });

  app.on('will-quit', () => {
    electron.globalShortcut.unregisterAll();
    if (tray && !tray.isDestroyed()) tray.destroy();
  });
}

if (electron) {
  whenReady();
}

module.exports = {
  DEFAULT_CONFIG,
  PALETTE,
  base64UrlEncode,
  base64UrlDecode,
  encodeCommand,
  signSegment,
  splitCommand,
  normalizeConfig,
  normalizeSlots,
  clampName,
  pickColor,
  isHexColor,
  validateWebhookUrl,
  buildIconPng,
  crc32,
};
