'use strict';

/**
 * OpenRecapper GM app — main process.
 *
 * One window + one tray + configurable global hotkeys (accelerators per slot and
 * dm/npc/resend in config.json). Each hotkey builds an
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
const Accelerator = require('./accelerator.js');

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

/** Default hotkeys, also used as the migration target for old configs. */
const DEFAULT_HOTKEYS = {
  dm: 'Control+Alt+0',
  npc: 'Control+Alt+N',
  resend: 'Control+Alt+R',
  sceneNext: 'Control+Alt+PageDown',
  scenePrev: 'Control+Alt+PageUp',
};

const HOTKEY_LABELS = {
  dm: 'DM',
  npc: 'novo NPC',
  resend: 'reenviar',
  sceneNext: 'próxima cena',
  scenePrev: 'cena anterior',
};

/** Slot hotkey default: `Control+Alt+<slot>`. */
function defaultAccelerator(slotNumber) {
  return Accelerator.slotAccelerator(slotNumber);
}

const DEFAULT_SLOT = {
  slot: 1,
  name: 'Personagem 1',
  color: '#3498DB',
  accelerator: defaultAccelerator(1),
};

const DEFAULT_SCENE = { id: 'main', name: 'Principal', slots: [{ ...DEFAULT_SLOT }], activeSlot: 1 };

const DEFAULT_CONFIG = {
  webhookUrl: '',
  secret: '',
  dmUserId: '',
  scenes: [{ ...DEFAULT_SCENE, slots: [{ ...DEFAULT_SLOT }] }],
  activeScene: 'main',
  alwaysOnTop: true,
  hotkeys: { ...DEFAULT_HOTKEYS },
  hud: { enabled: true, position: 'bottom-right', hideAfterMs: 3000, compact: false },
};

/**
 * HUD (separate frameless window). `position` is a corner of the primary
 * display's work area; `hideAfterMs` is how long it stays after an update.
 * `compact` hides the slot strip and pins the window to HUD_COMPACT_HEIGHT.
 */
const HUD_DEFAULT = {
  enabled: true,
  position: 'bottom-right',
  hideAfterMs: 3000,
  compact: false,
};
const HUD_POSITIONS = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];
const HUD_MARGIN = 24;
const HUD_WIDTH = 420;
/**
 * HUD height grows with the roster: 160 px for one row of slots, +18 px per
 * extra slot, capped at 260. Nine slots must never be clipped.
 */
const HUD_HEIGHT_MIN = 160;
const HUD_HEIGHT_MAX = 260;
const HUD_ROW_HEIGHT = 18;
/** Compact HUD: label, colour and status only — no slot strip. */
const HUD_COMPACT_HEIGHT = 120;
const HUD_MIN_HIDE_MS = 1000;
const HUD_MAX_HIDE_MS = 10000;

/** Height for `slotCount` rows, clamped to 160..260. */
function hudHeightForSlots(slotCount) {
  const raw = Number(slotCount);
  const count = Number.isFinite(raw) ? Math.floor(raw) : 1;
  const clamped = Math.max(1, Math.min(MAX_SLOTS, count));
  const height = HUD_HEIGHT_MIN + (clamped - 1) * HUD_ROW_HEIGHT;
  return Math.min(HUD_HEIGHT_MAX, Math.max(HUD_HEIGHT_MIN, height));
}

/**
 * HUD height for a config: 120 when `hud.compact`, otherwise the usual
 * height for the active scene's slot count. (NPC mode is expanded separately.)
 */
function hudHeightFor(config) {
  if (config && config.hud && config.hud.compact) return HUD_COMPACT_HEIGHT;
  const scene = activeSceneOf(config);
  const slots = scene ? scene.slots : config && Array.isArray(config.slots) ? config.slots : [];
  return hudHeightForSlots(slots.length);
}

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

/** Comparison key for slot names (trimmed, case-insensitive). */
function nameKey(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

/**
 * Names used by more than one slot, ignoring case and surrounding whitespace
 * (`Kasane ` clashes with `kasane`). Returns one entry per duplicated name in
 * roster order, using the trimmed spelling of its first occurrence.
 */
function findDuplicateNames(slots) {
  const counts = new Map();
  for (const slot of slots || []) {
    const key = nameKey(slot && slot.name);
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const seen = new Set();
  const duplicates = [];
  for (const slot of slots || []) {
    const key = nameKey(slot && slot.name);
    if (!key || (counts.get(key) || 0) < 2 || seen.has(key)) continue;
    seen.add(key);
    duplicates.push(String(slot.name).trim());
  }
  return duplicates;
}

// ---------------------------------------------------------------------------
// Hotkey accelerators (pure): parse, canonicalise, compare
// ---------------------------------------------------------------------------

/**
 * Validate one accelerator (`Control+Alt+1`) and return its canonical form.
 * The rules live in `accelerator.js`, shared with the renderer capture UI.
 * @param {unknown} value
 * @returns {{ok: true, accelerator: string} | {ok: false, message: string}}
 */
function normalizeAccelerator(value) {
  return Accelerator.parseAccelerator(value);
}

/** Comparison key for duplicate detection (case-insensitive). */
function acceleratorKey(value) {
  const parsed = normalizeAccelerator(value);
  if (parsed.ok) return parsed.accelerator.toLowerCase();
  return String(value == null ? '' : value).trim().toLowerCase();
}

/**
 * Every shortcut in play: the active scene's slots plus the global hotkeys
 * (dm/npc/resend/sceneNext/scenePrev). Rejects invalid or duplicated
 * accelerators so nothing is registered twice. Shortcuts in other scenes are
 * not compared: only the active scene registers them.
 * @param {Array<{slot:number,name:string,accelerator?:string}>} slots
 * @param {{dm?:string,npc?:string,resend?:string,sceneNext?:string,scenePrev?:string}} hotkeys
 */
function validateShortcutSet(slots, hotkeys) {
  const entries = [];
  for (const slot of slots || []) {
    entries.push({
      label: `slot ${slot.slot} (${slot.name})`,
      accelerator: slot.accelerator === '' ? '' : slot.accelerator || defaultAccelerator(slot.slot),
    });
  }
  for (const name of Object.keys(DEFAULT_HOTKEYS)) {
    // A missing key means "not configured yet", which the app fills with the
    // default; only an explicit '' disables the shortcut.
    const configured =
      hotkeys && Object.prototype.hasOwnProperty.call(hotkeys, name)
        ? hotkeys[name]
        : DEFAULT_HOTKEYS[name];
    entries.push({ label: HOTKEY_LABELS[name] || name, accelerator: configured });
  }

  const seen = new Map();
  for (const entry of entries) {
    // '' means "desativado" and never clashes with anything.
    if (entry.accelerator === '') continue;
    const check = normalizeAccelerator(entry.accelerator);
    if (!check.ok) return { ok: false, message: `${entry.label}: ${check.message}` };
    const key = acceleratorKey(check.accelerator);
    if (seen.has(key)) {
      return {
        ok: false,
        message: `Atalho duplicado "${check.accelerator}": usado em ${seen.get(key)} e ${entry.label}`,
      };
    }
    seen.set(key, entry.label);
  }
  return { ok: true };
}

function normalizeSlots(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const slots = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    // Number.parseInt would accept "1abc"/1.9; require a clean integer.
    const slotValue = Number(raw.slot);
    const slot = Number.isInteger(slotValue) ? slotValue : NaN;
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) continue;
    if (seen.has(slot)) continue;
    const name = clampName(raw.name);
    if (!name) continue;
    const accelerator =
      raw.accelerator === ''
        ? { ok: true, accelerator: '' }
        : normalizeAccelerator(raw.accelerator);
    seen.add(slot);
    slots.push({
      slot,
      name,
      color: isHexColor(raw.color) ? String(raw.color).toUpperCase() : PALETTE[(slot - 1) % PALETTE.length],
      accelerator: accelerator.ok ? accelerator.accelerator : defaultAccelerator(slot),
    });
  }
  slots.sort((a, b) => a.slot - b.slot);
  return slots;
}

/** Slots + hotkeys, defaulting whatever a legacy config is missing. */
function normalizeHotkeys(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const hotkeys = {};
  for (const name of Object.keys(DEFAULT_HOTKEYS)) {
    const parsed =
      source[name] === ''
        ? { ok: true, accelerator: '' }
        : normalizeAccelerator(source[name]);
    hotkeys[name] = parsed.ok ? parsed.accelerator : DEFAULT_HOTKEYS[name];
  }
  return hotkeys;
}

/**
 * HUD settings, defaulting anything missing or invalid. `hideAfterMs` is
 * clamped to 1..10 s, which is also the range the config UI offers.
 */
function normalizeHud(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const enabled = typeof source.enabled === 'boolean' ? source.enabled : HUD_DEFAULT.enabled;
  const position = HUD_POSITIONS.includes(source.position)
    ? source.position
    : HUD_DEFAULT.position;

  const asNumber = typeof source.hideAfterMs === 'number' ? source.hideAfterMs : NaN;
  const hideAfterMs = Number.isFinite(asNumber)
    ? Math.min(HUD_MAX_HIDE_MS, Math.max(HUD_MIN_HIDE_MS, Math.round(asNumber)))
    : HUD_DEFAULT.hideAfterMs;
  const compact = typeof source.compact === 'boolean' ? source.compact : HUD_DEFAULT.compact;

  return { enabled, position, hideAfterMs, compact };
}

// ---------------------------------------------------------------------------
// Scenes: a page of slots. 1.1.0 stored one flat roster; 1.2.0 wraps it in a
// `main` scene and keeps the legacy `slots`/`activeSlot` as live mirrors of
// the active scene so the rest of the app (and older tests) keep working.
// ---------------------------------------------------------------------------

const MAX_SCENES = 12;
const SCENE_NAME_MAX = 60;

/** URL/file-safe id derived from a scene name (`Principal` -> `principal`). */
function sceneSlug(value, fallback) {
  const base = String(value == null ? '' : value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return base || fallback || 'cena';
}

/** `candidate` (slugged) or the first free `-2`, `-3`… variant. */
function uniqueSceneId(candidate, usedIds) {
  const used = usedIds instanceof Set ? usedIds : new Set(usedIds || []);
  const base = sceneSlug(candidate, 'cena');
  if (!used.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const id = `${base}-${n}`;
    if (!used.has(id)) return id;
  }
  return `${base}-${Date.now()}`;
}

function sceneIdFrom(name, scenes) {
  return uniqueSceneId(name, new Set((scenes || []).map((scene) => scene.id)));
}

function sceneFor(config, id) {
  const scenes = config && Array.isArray(config.scenes) ? config.scenes : [];
  const key = String(id == null ? '' : id);
  return scenes.find((scene) => scene.id === key) || null;
}

function activeSceneOf(config) {
  if (!config || !Array.isArray(config.scenes) || config.scenes.length === 0) return null;
  return sceneFor(config, config.activeScene) || config.scenes[0];
}

/**
 * Id of the scene `direction` steps away (wrapping around), or null when there
 * is only one scene. Pure: used by the scene hotkeys and pinned by the tests.
 */
function cycleScene(config, direction) {
  const scenes = config && Array.isArray(config.scenes) ? config.scenes : [];
  if (scenes.length < 2) return null;
  const current = scenes.findIndex((scene) => scene.id === config.activeScene);
  const step = Number(direction) < 0 ? -1 : 1;
  const index = ((current < 0 ? 0 : current) + step + scenes.length) % scenes.length;
  return scenes[index].id;
}

/** Point the legacy `slots`/`activeSlot` mirrors at the active scene. */
function syncSceneMirrors(config) {
  const scene = activeSceneOf(config);
  if (!scene) return config;
  config.activeScene = scene.id;
  config.slots = scene.slots;
  config.activeSlot = scene.activeSlot;
  return config;
}

/**
 * Scenes from a config. 1.1.0 configs (`slots` + `activeSlot`, no `scenes`)
 * become a single `main`/Principal scene with every name, colour and shortcut
 * preserved. Scenes without a single valid slot are dropped.
 */
function normalizeScenes(source) {
  const rawScenes = Array.isArray(source.scenes) ? source.scenes : null;
  if (rawScenes && rawScenes.length > 0) {
    const usedIds = new Set();
    const scenes = [];
    for (const raw of rawScenes) {
      if (!raw || typeof raw !== 'object') continue;
      const slots = normalizeSlots(raw.slots);
      if (slots.length === 0) continue;
      const name =
        clampName(raw.name).slice(0, SCENE_NAME_MAX) || `Cena ${scenes.length + 1}`;
      const id = uniqueSceneId(raw.id || name, usedIds);
      usedIds.add(id);
      const requested = Number.parseInt(String(raw.activeSlot), 10);
      const activeSlot = slots.some((slot) => slot.slot === requested)
        ? requested
        : slots[0].slot;
      scenes.push({ id, name, slots, activeSlot });
    }
    if (scenes.length > 0) return scenes.slice(0, MAX_SCENES);
  }

  // Legacy 1.0/1.1 shape: one flat roster.
  const slots = normalizeSlots(source.slots);
  const roster = slots.length > 0 ? slots : [{ ...DEFAULT_SLOT }];
  const requested = Number.parseInt(String(source.activeSlot), 10);
  const activeSlot = roster.some((slot) => slot.slot === requested)
    ? requested
    : roster[0].slot;
  return [{ id: 'main', name: 'Principal', slots: roster, activeSlot }];
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const scenes = normalizeScenes(source);
  const requestedScene = typeof source.activeScene === 'string' ? source.activeScene : '';
  const activeScene = scenes.some((scene) => scene.id === requestedScene)
    ? requestedScene
    : scenes[0].id;
  const config = {
    webhookUrl: typeof source.webhookUrl === 'string' ? source.webhookUrl.trim() : '',
    // Trimmed: a secret that is only whitespace is not "configured".
    secret: typeof source.secret === 'string' ? source.secret.trim() : '',
    // True when the config on disk holds the secret in plain text because
    // safeStorage was unavailable; the UI warns about it.
    secretPlain: source.secretPlain === true,
    dmUserId: typeof source.dmUserId === 'string' ? source.dmUserId.trim() : '',
    scenes,
    activeScene,
    // Mirrors of the active scene, rebuilt by syncSceneMirrors below.
    slots: [],
    activeSlot: 0,
    alwaysOnTop: typeof source.alwaysOnTop === 'boolean' ? source.alwaysOnTop : true,
    hotkeys: normalizeHotkeys(source.hotkeys),
    hud: normalizeHud(source.hud),
  };
  return syncSceneMirrors(config);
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
// Pair code (`/pair` → `ocrpair:<base64url(JSON)>`) — pure
// ---------------------------------------------------------------------------

const PAIR_PREFIX = 'ocrpair:';

/**
 * Decode and validate a setup code. Never throws: every failure comes back as
 * `{ ok: false, message }` so the window can show it in the status line.
 * @param {unknown} input
 */
function parsePairCode(input) {
  if (typeof input !== 'string') return { ok: false, message: 'Código de setup vazio' };
  let raw = input.trim();
  if (!raw) return { ok: false, message: 'Código de setup vazio' };
  if (raw.slice(0, PAIR_PREFIX.length).toLowerCase() === PAIR_PREFIX) {
    raw = raw.slice(PAIR_PREFIX.length);
  }
  // Discord users often paste codes wrapped across lines.
  raw = raw.replace(/\s+/g, '');
  if (!raw) return { ok: false, message: 'Código de setup vazio' };
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) {
    return { ok: false, message: 'Código de setup inválido (base64url esperado)' };
  }

  let data;
  try {
    data = JSON.parse(base64UrlDecode(raw).toString('utf8'));
  } catch {
    return { ok: false, message: 'Código de setup ilegível (base64/JSON inválido)' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, message: 'Código de setup não contém um objeto' };
  }
  if (data.v !== 1) {
    return { ok: false, message: `Versão de setup não suportada: ${String(data.v)} (esperado 1)` };
  }

  const secret = typeof data.secret === 'string' ? data.secret : '';
  if (!secret.trim()) return { ok: false, message: 'Código de setup sem secret' };

  let webhookUrl = null;
  if (data.webhookUrl != null) {
    if (typeof data.webhookUrl !== 'string') {
      return { ok: false, message: 'webhookUrl inválida no código de setup' };
    }
    const trimmedUrl = data.webhookUrl.trim();
    if (trimmedUrl) {
      const check = validateWebhookUrl(trimmedUrl);
      if (!check.ok) return { ok: false, message: `Código de setup: ${check.message}` };
      webhookUrl = check.url;
    }
  }

  if (!Array.isArray(data.slots) || data.slots.length === 0) {
    return { ok: false, message: 'Código de setup sem slots' };
  }
  const seen = new Set();
  const slots = [];
  for (const entry of data.slots) {
    if (!entry || typeof entry !== 'object') {
      return { ok: false, message: 'Slot inválido no código de setup' };
    }
    const slotValue = typeof entry.slot === 'boolean' ? NaN : Number(entry.slot);
    if (!Number.isInteger(slotValue) || slotValue < 1 || slotValue > MAX_SLOTS) {
      return { ok: false, message: `Slot fora de 1..${MAX_SLOTS} no código de setup` };
    }
    if (seen.has(slotValue)) {
      return { ok: false, message: `Slot ${slotValue} repetido no código de setup` };
    }
    const name = clampName(entry.name);
    if (!name) return { ok: false, message: `Slot ${slotValue} sem nome válido` };
    if (!isHexColor(entry.color)) {
      return { ok: false, message: `Cor inválida no slot ${slotValue} (use #RRGGBB)` };
    }
    seen.add(slotValue);
    slots.push({ slot: slotValue, name, color: String(entry.color).toUpperCase() });
  }
  slots.sort((a, b) => a.slot - b.slot);

  return {
    ok: true,
    data: {
      v: 1,
      webhookUrl,
      secret,
      channelId: data.channelId == null ? '' : String(data.channelId),
      guildId: data.guildId == null ? '' : String(data.guildId),
      dmUserId: data.dmUserId == null ? '' : String(data.dmUserId).trim(),
      slots,
    },
  };
}

/** Every shortcut back to the shipped defaults (used when import clashes). */
function resetShortcuts(config) {
  const base = normalizeConfig(config);
  const scenes = base.scenes.map((scene) => ({
    ...scene,
    slots: scene.slots.map((slot) => ({ ...slot, accelerator: defaultAccelerator(slot.slot) })),
  }));
  return normalizeConfig({ ...base, scenes, hotkeys: { ...DEFAULT_HOTKEYS } });
}

/**
 * Merge a parsed pair code into a config. The code's slots replace the roster
 * of the **active scene** only; the other scenes are preserved untouched. The
 * first imported slot becomes active in that scene, and a null webhookUrl
 * leaves the current one in place.
 * Accelerators already chosen for the same slot numbers in the active scene
 * are kept when they do not collide with the other shortcuts.
 */
function applyPairCode(config, data) {
  const base = normalizeConfig(config);
  const target = activeSceneOf(base);
  const previous = new Map((target ? target.slots : []).map((s) => [s.slot, s.accelerator]));
  // '' means "desativado": it is a real value, not a missing one, and it never
  // clashes with another shortcut, so it is kept out of the duplicate set.
  const used = new Set(
    [base.hotkeys.dm, base.hotkeys.npc, base.hotkeys.resend, base.hotkeys.sceneNext, base.hotkeys.scenePrev]
      .filter((value) => value !== '' && value != null)
      .map(acceleratorKey),
  );

  const slots = [];
  for (const entry of data.slots) {
    const fallback = defaultAccelerator(entry.slot);
    // `has`/`get` instead of `||`: an accelerator explicitly disabled ('') must
    // stay disabled across a pair import, not be reactivated by the fallback.
    let accelerator = previous.has(entry.slot) ? previous.get(entry.slot) : fallback;
    if (accelerator === '' || accelerator == null) {
      accelerator = '';
    } else if (used.has(acceleratorKey(accelerator))) {
      accelerator = fallback;
    }
    if (accelerator !== '') used.add(acceleratorKey(accelerator));
    slots.push({ slot: entry.slot, name: entry.name, color: entry.color, accelerator });
  }

  const targetId = target ? target.id : base.activeScene;
  const scenes = base.scenes.map((scene) =>
    scene.id === targetId
      ? { ...scene, slots, activeSlot: slots[0].slot }
      : scene,
  );
  const next = {
    ...base,
    secret: data.secret,
    scenes,
    activeScene: targetId,
  };
  // A pair code without dmUserId must not wipe the one already configured.
  // parsePairCode normalises a missing field to '', so an empty string is
  // treated the same as absent here.
  if (typeof data.dmUserId === 'string' && data.dmUserId !== '') {
    next.dmUserId = data.dmUserId;
  }
  if (typeof data.webhookUrl === 'string' && data.webhookUrl) {
    next.webhookUrl = data.webhookUrl;
  }
  return normalizeConfig(next);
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
  // Set when config.json could not be parsed at boot: the boot status must not
  // overwrite it, and it is cleared only once the user saves a valid config.
  bootError: null,
};

let runtime = null; // { app, BrowserWindow, Tray, Menu, ipcMain, globalShortcut }
let win = null;
let tray = null;
let iconImage = null;
let quitting = false;

/**
 * While the renderer captures a new shortcut, the registered accelerators are
 * unregistered: `globalShortcut` consumes the key at the OS level, so the
 * window would never receive the `keydown` for an already registered combo.
 */
let shortcutsSuspended = false;
/**
 * Safety net for a renderer that dies mid-capture: if nothing resumes the
 * shortcuts, the global accelerators stay dead until the app is restarted.
 */
const SUSPEND_WATCHDOG_MS = 30 * 1000;
let suspendWatchdog = null;

// ---------------------------------------------------------------------------
// Diagnostics log
// ---------------------------------------------------------------------------

const LOG_MAX_BYTES = 1024 * 1024;
const LOG_MAX_MESSAGE = 500;

/**
 * Strip secrets, pair codes and webhook URLs from a log line. The log is a
 * support artefact: it must never carry a credential to disk.
 */
function sanitizeLogMessage(message) {
  let text = String(message);
  text = text.replace(/ocrpair:[A-Za-z0-9_+/=-]+/gi, '<pair-code>');
  text = text.replace(/https?:\/\/[^\s]+/gi, '<url>');
  text = text.replace(/\b(secret|segredo|token|webhook)\b\s*[:=]\s*[^\s,;]+/gi, '$1=<redacted>');
  return text.slice(0, LOG_MAX_MESSAGE);
}

/**
 * Append one line to `<userData>/app.log`, rotated to `app.log.1` once it
 * passes 1 MB. Best-effort: diagnostics must never break a shortcut or send.
 */
function logEvent(message) {
  try {
    if (!electron || !electron.app || typeof electron.app.getPath !== 'function') return;
    const line = `${new Date().toISOString()} ${sanitizeLogMessage(message)}\n`;
    const file = path.join(electron.app.getPath('userData'), 'app.log');
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      // No log yet (or rotation failed): appending below is still safe.
    }
    fs.appendFileSync(file, line, 'utf8');
  } catch {
    // Never let logging take the app down.
  }
}

// ---------------------------------------------------------------------------
// HUD window state
// ---------------------------------------------------------------------------

let hud = null;
let hudHideTimer = null;
/**
 * Set when the display layout changed (or the roster height changed) while the
 * HUD was visible: the move happens on the next showHud instead of under the
 * GM's cursor.
 */
let hudNeedsReposition = false;

/**
 * Re-apply the HUD bounds. A hidden HUD is moved immediately; a visible one is
 * only flagged so the next showHud repositions it.
 */
function repositionHud() {
  if (!hud || hud.isDestroyed()) return;
  if (hud.isVisible()) {
    hudNeedsReposition = true;
    return;
  }
  hud.setBounds(hudBounds());
  hudNeedsReposition = false;
}

/** Follow monitor changes: resolution, scaling, unplugging, new displays. */
function watchDisplays() {
  try {
    const { screen } = electron;
    for (const name of ['display-metrics-changed', 'display-added', 'display-removed']) {
      screen.on(name, () => repositionHud());
    }
  } catch {
    // No screen module (non-GUI test load): nothing to watch.
  }
}

/** What the HUD is currently showing. Mirrored to the window over `hud:state`. */
const hudView = {
  label: '',
  color: '',
  status: { kind: 'idle', text: 'Pronto' },
  mode: 'normal',
};

function labelColor(name) {
  const scene = activeSceneOf(state.config);
  const slot = scene ? scene.slots.find((s) => s.name === name) : null;
  return slot ? slot.color : '';
}

function hudSnapshot() {
  const config = state.config;
  const scene = activeSceneOf(config);
  const scenes = Array.isArray(config.scenes) ? config.scenes : [];
  const index = scene ? scenes.findIndex((item) => item.id === scene.id) : -1;
  const slots = scene ? scene.slots : config.slots;
  return {
    label: hudView.label,
    color: hudView.color,
    status: { ...hudView.status },
    mode: hudView.mode,
    slots: slots.map((s) => ({ slot: s.slot, name: s.name, color: s.color })),
    activeSlot: scene ? scene.activeSlot : config.activeSlot,
    compact: Boolean(config.hud.compact),
    scene: scene
      ? { id: scene.id, name: scene.name, index: index + 1, count: scenes.length }
      : { id: '', name: '', index: 0, count: 0 },
  };
}

function sendHudState() {
  if (!hud || hud.isDestroyed()) return;
  hud.webContents.send('hud:state', hudSnapshot());
}

function updateHud(patch) {
  if (patch && typeof patch === 'object') {
    if (Object.prototype.hasOwnProperty.call(patch, 'label')) {
      hudView.label = String(patch.label == null ? '' : patch.label).slice(0, MAX_NAME_LENGTH);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'color')) {
      hudView.color = isHexColor(patch.color) ? String(patch.color).toUpperCase() : '';
    }
    if (patch.status && typeof patch.status === 'object') {
      hudView.status = {
        kind: patch.status.kind || 'idle',
        text: String(patch.status.text || '').slice(0, MAX_STATUS_LENGTH),
      };
    }
    if (patch.mode === 'npc' || patch.mode === 'normal') hudView.mode = patch.mode;
  }
  sendHudState();
}

function clearHudTimer() {
  if (hudHideTimer) {
    clearTimeout(hudHideTimer);
    hudHideTimer = null;
  }
}

/** Restart the auto-hide countdown; suspended while the NPC input is open. */
function scheduleHudHide() {
  clearHudTimer();
  if (!state.config.hud.enabled) return;
  if (hudView.mode === 'npc') return;
  const delay = state.config.hud.hideAfterMs;
  hudHideTimer = setTimeout(() => {
    hudHideTimer = null;
    hideHud();
  }, delay);
  if (typeof hudHideTimer.unref === 'function') hudHideTimer.unref();
}

function hideHud(force) {
  clearHudTimer();
  if (!force && hudView.mode === 'npc') return;
  if (hud && !hud.isDestroyed()) hud.hide();
}

/** Bounds for the configured corner of the primary display's work area. */
function hudBounds() {
  const { screen } = electron;
  const area = screen.getPrimaryDisplay().workArea;
  const position = state.config.hud.position;
  const scene = activeSceneOf(state.config);
  const slotCount = scene ? scene.slots.length : state.config.slots.length;
  // The NPC input needs the room, so NPC mode always uses the expanded height.
  const height =
    hudView.mode === 'npc' ? hudHeightForSlots(slotCount) : hudHeightFor(state.config);
  const x = position.endsWith('left')
    ? area.x + HUD_MARGIN
    : area.x + area.width - HUD_WIDTH - HUD_MARGIN;
  const y = position.startsWith('top')
    ? area.y + HUD_MARGIN
    : area.y + area.height - height - HUD_MARGIN;
  return { x: Math.round(x), y: Math.round(y), width: HUD_WIDTH, height };
}

function createHudWindow() {
  if (hud && !hud.isDestroyed()) return hud;
  const { BrowserWindow } = electron;
  const bounds = hudBounds();
  hud = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    focusable: true,
    title: 'OpenRecapper HUD',
    icon: iconImage || undefined,
    webPreferences: {
      preload: path.join(__dirname, 'hud-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: false,
      devTools: false,
    },
  });
  // Above fullscreen games where the platform allows it.
  hud.setAlwaysOnTop(true, 'screen-saver');
  hud.setMenuBarVisibility(false);
  hud.loadFile(path.join(__dirname, 'hud.html'));
  hud.webContents.on('did-finish-load', () => sendHudState());
  hud.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  hud.webContents.on('will-navigate', (event) => event.preventDefault());
  hud.webContents.on('will-attach-webview', (event) => event.preventDefault());
  hud.on('close', (event) => {
    // While the app is running, Alt+F4 on the HUD only hides it (the tray keeps
    // it alive). During a real quit the close must go through, otherwise
    // `app.quit()` is cancelled and the process never exits.
    if (quitting) return;
    event.preventDefault();
    hideHud(true);
  });
  hud.on('closed', () => {
    hud = null;
  });
  return hud;
}

/**
 * Update the HUD and show it without stealing focus from Discord/VTT.
 * No-op when the HUD is disabled in config.
 */
function showHud(patch) {
  if (!state.config.hud.enabled) return;
  createHudWindow();
  updateHud(patch);
  if (hudNeedsReposition) {
    hud.setBounds(hudBounds());
    hudNeedsReposition = false;
  }
  if (hud.isVisible() === false) hud.showInactive();
  scheduleHudHide();
}

/** Open the HUD in NPC mode: visible and focused so the input takes typing. */
function openNpcHud() {
  createHudWindow();
  clearHudTimer();
  updateHud({
    mode: 'npc',
    status: { kind: 'idle', text: 'Digite o nome do NPC' },
  });
  hud.setBounds(hudBounds());
  hud.show();
  hud.focus();
}

function closeNpcHud() {
  if (hudView.mode !== 'npc') return;
  updateHud({ mode: 'normal', status: { kind: 'idle', text: 'Cancelado' } });
  // Leave NPC mode before shrinking: hudBounds() reads hudView.mode.
  if (hud && !hud.isDestroyed()) {
    hud.setBounds(hudBounds());
    if (hud.isVisible()) scheduleHudHide();
  }
}

/**
 * Compact/expanded HUD, toggled by clicking the HUD card. Persisted without
 * touching the main window (the click already belongs to the HUD).
 */
function setHudCompact(compact) {
  const next = Boolean(compact);
  if (state.config.hud.compact === next) return { ok: true, state: snapshot() };
  state.config.hud.compact = next;
  if (hud && !hud.isDestroyed()) {
    hud.setBounds(hudBounds());
    hudNeedsReposition = false;
  }
  saveConfig(state.config).catch((err) =>
    logEvent(`hud compact save erro: ${err.message}`),
  );
  broadcast();
  sendHudState();
  return { ok: true, state: snapshot() };
}

function setHudEnabled(enabled) {
  state.config.hud.enabled = Boolean(enabled);
  if (!state.config.hud.enabled) {
    hideHud(true);
  } else if (hud && !hud.isDestroyed()) {
    repositionHud();
  }
  saveConfig(state.config).catch((err) =>
    setStatus('error', `Não foi possível salvar: ${err.message}`),
  );
  refreshTray();
  broadcast();
  setStatus('idle', state.config.hud.enabled ? 'HUD ativado' : 'HUD desativado');
}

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
    secretPlain: Boolean(config.secretPlain),
    dmUserId: config.dmUserId || '',
    // Active scene mirror (kept for the existing roster UI) …
    slots: config.slots.map((s) => ({ ...s })),
    activeSlot: config.activeSlot,
    // … plus the scene list: ids/names only, never slots twice.
    scenes: config.scenes.map((scene, index) => ({
      id: scene.id,
      name: scene.name,
      index: index + 1,
      slotCount: scene.slots.length,
      activeSlot: scene.activeSlot,
    })),
    activeScene: config.activeScene,
    alwaysOnTop: config.alwaysOnTop,
    hotkeys: { ...config.hotkeys },
    hud: { ...config.hud },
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

/** True when the platform can encrypt secrets at rest (Electron safeStorage). */
function encryptionAvailable() {
  try {
    return Boolean(
      electron && electron.safeStorage && electron.safeStorage.isEncryptionAvailable(),
    );
  } catch {
    return false;
  }
}

/**
 * How a secret is written to disk: 'encrypted' when safeStorage is available,
 * 'plain' (flagged `secretPlain`) when it is not, 'empty' with no secret.
 * Pure so the tests can pin the decision without Electron.
 */
function secretStorageMode(available, secret) {
  if (!secret) return 'empty';
  return available ? 'encrypted' : 'plain';
}

/**
 * The config as it goes to disk. The plaintext `secret` never survives when
 * encryption is available: it becomes `secretEnc` (base64 of the safeStorage
 * blob). Without encryption the text stays under `secret` with
 * `secretPlain: true` so the UI can warn.
 *
 * @param {object} config
 * @param {{available?: boolean, encrypt?: (secret: string) => string | null}} [env]
 */
function prepareConfigForDisk(config, { available = false, encrypt } = {}) {
  const out = { ...config };
  delete out.secret;
  delete out.secretEnc;
  delete out.secretPlain;
  // `slots`/`activeSlot` mirror the active scene in memory; the file keeps the
  // canonical `scenes` + `activeScene` only, so there is one source of truth.
  delete out.slots;
  delete out.activeSlot;

  const secret = typeof config.secret === 'string' ? config.secret : '';
  const mode = secretStorageMode(Boolean(available), secret);
  if (mode === 'empty') return out;

  if (mode === 'encrypted' && typeof encrypt === 'function') {
    const encoded = encrypt(secret);
    if (typeof encoded === 'string' && encoded) {
      out.secretEnc = encoded;
      return out;
    }
    // Encryption failed at write time: fall back to the flagged plain form
    // rather than dropping the secret the GM just typed.
  }
  out.secret = secret;
  out.secretPlain = true;
  return out;
}

/**
 * The secret read back from a config file, decrypting `secretEnc` when the
 * platform can. An unreadable blob yields '' (the app asks for it again).
 *
 * @param {object} raw parsed config.json
 * @param {{available?: boolean, decrypt?: (encoded: string) => string}} [env]
 */
function readSecretFromDisk(raw, { available = false, decrypt } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  if (typeof source.secretEnc === 'string' && source.secretEnc) {
    if (!available || typeof decrypt !== 'function') return '';
    try {
      const value = decrypt(source.secretEnc);
      return typeof value === 'string' ? value : '';
    } catch {
      return '';
    }
  }
  return typeof source.secret === 'string' ? source.secret : '';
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
    const raw = JSON.parse(text);
    const config = normalizeConfig(raw);
    // decryptString never runs for a plaintext-only config.
    config.secret = readSecretFromDisk(raw, {
      available: encryptionAvailable(),
      decrypt: (encoded) =>
        electron.safeStorage.decryptString(Buffer.from(encoded, 'base64')),
    }).trim();
    config.secretPlain = raw && raw.secretPlain === true;
    state.config = config;
  } catch {
    const backup = `${file}.bak`;
    try {
      fs.renameSync(file, backup);
    } catch {
      // ignore: a corrupt config is still replaced on next save
    }
    state.config = normalizeConfig(DEFAULT_CONFIG);
    state.bootError = 'config.json corrompido (backup config.json.bak)';
    setStatus('error', `config.json ilegível — backup em ${path.basename(backup)}`);
  }
}

async function saveConfig(config) {
  const file = configFile();
  const dir = path.dirname(file);
  const payload = prepareConfigForDisk(config, {
    available: encryptionAvailable(),
    encrypt: (secret) => {
      try {
        return electron.safeStorage.encryptString(secret).toString('base64');
      } catch {
        return null;
      }
    },
  });
  // Keep the in-memory flag in step with the shape just written; the snapshot
  // the UI receives after a save is what drives the "texto puro" warning.
  config.secretPlain = payload.secretPlain === true;
  await fs.promises.mkdir(dir, { recursive: true });
  const body = `${JSON.stringify(payload, null, 2)}\n`;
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
 * The one command a new NPC needs: the bot's `create` registers the character
 * and applies it with the same `at`, so no `add` + `as` pair is required.
 * Pure: the tests pin the exact payload.
 */
function buildNpcCommand({ name, color, at, id }) {
  return {
    v: 1,
    cmd: 'create',
    name,
    color,
    at: typeof at === 'number' ? at : Date.now(),
    id: id || crypto.randomUUID(),
  };
}

/**
 * Deliver one command. Keeps the payload (same `at`, same `id`) when delivery
 * fails so Ctrl+Alt+R can resend it verbatim.
 *
 * The HUD is updated optimistically before the network call: it shows the
 * label the GM pressed with "enviando…", then "enviado" or "erro: <motivo>".
 */
async function deliver(command) {
  const { webhookUrl, secret } = state.config;
  const color = labelColor(command.payload ? command.payload.name : '');
  showHud({
    label: command.label,
    color,
    status: { kind: 'pending', text: 'enviando…' },
  });

  /** Keep the HUD and the main window in sync on a failed delivery. */
  function hudError(reason) {
    updateHud({ status: { kind: 'error', text: `erro: ${reason}` } });
    scheduleHudHide();
  }

  if (!webhookUrl || !secret) {
    setStatus('error', 'Não configurado: informe webhook e secret na janela');
    hudError('não configurado');
    logEvent('send erro: não configurado');
    return { ok: false, message: 'não configurado' };
  }
  const { url, ok, message } = validateWebhookUrl(webhookUrl);
  if (!ok) {
    setStatus('error', message);
    hudError(message);
    logEvent(`send erro: ${message}`);
    return { ok: false, message };
  }

  let wire;
  try {
    wire = encodeCommand(command.payload, secret);
  } catch (err) {
    setStatus('error', err.message);
    hudError(err.message);
    logEvent(`send erro: ${err.message}`);
    return { ok: false, message: err.message };
  }

  state.lastCommand = command;
  setStatus('pending', `Enviando “${command.label}”…`);
  try {
    await postWebhook(url, JSON.stringify({ content: wire }), SEND_TIMEOUT_MS);
  } catch (err) {
    state.pending = command;
    logEvent(`send erro: ${command.label} (${command.payload ? command.payload.cmd : '?'}) — ${err.message}`);
    setStatus('error', `Falha ao enviar “${command.label}”: ${err.message} — Ctrl+Alt+R reenvia`);
    hudError(err.message);
    return { ok: false, message: err.message };
  }
  if (state.pending === command) state.pending = null;
  logEvent(`send ok: ${command.label} (${command.payload ? command.payload.cmd : '?'})`);
  state.lastLabel = command.label;
  setStatus('ok', `Enviado: ${command.label}`);
  updateHud({ status: { kind: 'ok', text: 'enviado' } });
  scheduleHudHide();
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
  const scene = activeSceneOf(state.config);
  const slot = scene ? scene.slots.find((s) => s.slot === slotNumber) : null;
  if (!scene || !slot) {
    setStatus('error', `Slot ${slotNumber} não existe — adicione no roster`);
    return Promise.resolve({ ok: false, message: 'slot vazio' });
  }
  scene.activeSlot = slot.slot;
  syncSceneMirrors(state.config);
  // Best-effort persistence: never delay or fail the send because of the disk.
  saveConfig(state.config)
    .then(() => refreshTray())
    .catch((err) => logEvent(`activeSlot save erro: ${err.message}`));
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
  // One atomic `create`: the bot registers the NPC and applies it with this
  // same `at`, so a slow network can no longer leave an `add` without an `as`.
  const payload = buildNpcCommand({ name, color, at });
  const sent = await deliver({ payload, label: name });
  if (!sent.ok) return { ok: false, message: `create falhou: ${sent.message}` };
  return { ok: true, message: `NPC “${name}” ativo` };
}

// ---------------------------------------------------------------------------
// Scenes (active page of slots)
// ---------------------------------------------------------------------------

/** Persist + re-register everything that depends on the active scene. */
function afterSceneChange(message) {
  // During a capture the shortcuts stay unregistered; resume re-registers.
  if (!shortcutsSuspended) registerShortcuts();
  refreshTray();
  sendHudState();
  broadcast();
  saveConfig(state.config).catch((err) =>
    setStatus('error', `Não foi possível salvar: ${err.message}`),
  );
  if (message) setStatus('ok', message);
}

function switchScene(sceneId) {
  const scene = sceneFor(state.config, sceneId);
  if (!scene) return { ok: false, message: 'cena inexistente' };
  if (scene.id === state.config.activeScene) return { ok: true, state: snapshot() };
  state.config.activeScene = scene.id;
  syncSceneMirrors(state.config);
  afterSceneChange(`Cena ativa: ${scene.name}`);
  return { ok: true, state: snapshot() };
}

/** Scene hotkeys: step forward/back with wrap-around. */
function cycleSceneBy(direction) {
  const id = cycleScene(state.config, direction);
  if (!id) {
    setStatus('idle', 'Só há uma cena');
    return { ok: false, message: 'só há uma cena' };
  }
  return switchScene(id);
}

function createScene(rawName) {
  const config = state.config;
  if (config.scenes.length >= MAX_SCENES) {
    return { ok: false, message: `Máximo de ${MAX_SCENES} cenas` };
  }
  const name = clampName(rawName).slice(0, SCENE_NAME_MAX) || `Cena ${config.scenes.length + 1}`;
  if (config.scenes.some((scene) => nameKey(scene.name) === nameKey(name))) {
    return { ok: false, message: `Já existe uma cena chamada “${name}”` };
  }
  const id = sceneIdFrom(name, config.scenes);
  const slot = {
    slot: 1,
    name: 'Personagem 1',
    color: PALETTE[0],
    accelerator: Accelerator.findFreeAccelerator([], config.hotkeys, 1),
  };
  config.scenes.push({ id, name, slots: [slot], activeSlot: 1 });
  config.activeScene = id;
  syncSceneMirrors(config);
  afterSceneChange(`Cena criada: ${name}`);
  return { ok: true, state: snapshot() };
}

function renameScene(rawName) {
  const scene = activeSceneOf(state.config);
  if (!scene) return { ok: false, message: 'nenhuma cena ativa' };
  const name = clampName(rawName).slice(0, SCENE_NAME_MAX);
  if (!name) return { ok: false, message: 'Informe o nome da cena' };
  if (
    state.config.scenes.some(
      (other) => other.id !== scene.id && nameKey(other.name) === nameKey(name),
    )
  ) {
    return { ok: false, message: `Já existe uma cena chamada “${name}”` };
  }
  scene.name = name;
  afterSceneChange(`Cena renomeada: ${name}`);
  return { ok: true, state: snapshot() };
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
      devTools: false,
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
  const { hotkeys } = state.config;
  const scenes = state.config.scenes;
  const active = activeSceneOf(state.config) || scenes[0];
  const items = [
    { label: 'Mostrar janela', click: () => showWindow() },
    { label: 'Esconder janela', click: () => win && win.hide() },
    {
      label: 'Mostrar HUD',
      click: () => {
        showHud({
          label: state.lastLabel,
          color: labelColor(state.lastLabel),
          status: { kind: 'idle', text: state.lastLabel ? 'rótulo atual' : 'HUD pronto' },
        });
      },
      enabled: Boolean(state.config.hud.enabled),
    },
    {
      label: 'HUD ativo',
      type: 'checkbox',
      checked: Boolean(state.config.hud.enabled),
      click: (item) => {
        setHudEnabled(item.checked);
      },
    },
    { type: 'separator' },
    {
      label: `Modo DM  (${hotkeys.dm})`,
      click: () => {
        sendAs('DM');
      },
    },
  ];
  items.push({
    label: 'Cena',
    submenu: [
      ...scenes.map((scene, index) => ({
        label: `${index + 1}. ${scene.name}`,
        type: 'radio',
        checked: scene.id === state.config.activeScene,
        click: () => {
          switchScene(scene.id);
        },
      })),
      { type: 'separator' },
      ...active.slots.map((slot) => ({
        label: `${slot.slot === active.activeSlot ? '● ' : '   '}${slot.slot}. ${slot.name}  (${slot.accelerator || 'sem atalho'})`,
        click: () => {
          sendSlot(slot.slot);
        },
      })),
      { type: 'separator' },
      {
        label: `Próxima cena  (${hotkeys.sceneNext || '—'})`,
        click: () => {
          cycleSceneBy(1);
        },
      },
      {
        label: `Cena anterior  (${hotkeys.scenePrev || '—'})`,
        click: () => {
          cycleSceneBy(-1);
        },
      },
    ],
  });
  items.push(
    { type: 'separator' },
    {
      label: `Novo NPC…  (${hotkeys.npc})`,
      click: () => {
        showWindow();
        if (win && !win.isDestroyed()) win.webContents.send('npc-prompt');
      },
    },
    {
      label: state.pending
        ? 'Reenviar último (pendente)'
        : `Reenviar último  (${hotkeys.resend})`,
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

  // A failing register() never aborts the loop: the remaining shortcuts are
  // still registered and the failures are surfaced in the window.
  const register = (accelerator, label, handler) => {
    // '' = atalho desativado pelo usuário: nothing to register.
    if (!accelerator) return;
    try {
      const ok = globalShortcut.register(accelerator, handler);
      if (!ok) {
        failures.push(`${label} (${accelerator})`);
        logEvent(`globalShortcut.register falhou: ${label} (${accelerator})`);
      }
    } catch (err) {
      failures.push(`${label} (${accelerator} — ${err.message})`);
      logEvent(`globalShortcut.register erro: ${label} (${accelerator} — ${err.message})`);
    }
  };

  const { hotkeys } = state.config;
  const scene = activeSceneOf(state.config);

  register(hotkeys.dm, 'DM', () => {
    sendAs('DM');
  });

  // Only the active scene's slots are registered: the other pages keep their
  // accelerators in config and are (re)bound when the scene is switched.
  for (const slot of scene ? scene.slots : []) {
    register(slot.accelerator, `slot ${slot.slot} (${slot.name})`, () => {
      sendSlot(slot.slot);
    });
  }

  register(hotkeys.sceneNext, 'próxima cena', () => {
    cycleSceneBy(1);
  });

  register(hotkeys.scenePrev, 'cena anterior', () => {
    cycleSceneBy(-1);
  });

  register(hotkeys.npc, 'novo NPC', () => {
    if (state.config.hud.enabled) {
      openNpcHud();
      return;
    }
    // HUD off: keep the original in-window prompt.
    showWindow();
    if (win && !win.isDestroyed()) win.webContents.send('npc-prompt');
  });

  register(hotkeys.resend, 'reenviar', () => {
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

/**
 * Release every global accelerator so the focused window receives the keys.
 * Idempotent: calling it twice only unregisters once.
 */
function suspendShortcuts() {
  if (!electron) return;
  shortcutsSuspended = true;
  electron.globalShortcut.unregisterAll();
  // If the renderer never calls resume (crash, closed window, lost IPC), come
  // back on our own so the GM is never left without hotkeys.
  if (suspendWatchdog) clearTimeout(suspendWatchdog);
  suspendWatchdog = setTimeout(() => {
    suspendWatchdog = null;
    if (!shortcutsSuspended) return;
    logEvent('hotkeys: watchdog — resume forçado após 30 s');
    resumeShortcuts();
  }, SUSPEND_WATCHDOG_MS);
  if (typeof suspendWatchdog.unref === 'function') suspendWatchdog.unref();
  logEvent('hotkeys: suspend (atalhos globais liberados)');
}

/**
 * Re-register from the current config after a capture. Idempotent: a no-op
 * unless `suspendShortcuts()` ran first, so a stray resume cannot double up.
 */
function resumeShortcuts() {
  if (suspendWatchdog) {
    clearTimeout(suspendWatchdog);
    suspendWatchdog = null;
  }
  if (!shortcutsSuspended) return;
  shortcutsSuspended = false;
  logEvent('hotkeys: resume');
  // registerShortcuts() reads state.config, so a save made during the capture
  // (which skipped registration) is applied here with the new accelerators.
  registerShortcuts();
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function handleSaveConfig(draft) {
  const input = draft && typeof draft === 'object' ? draft : {};
  // normalizeConfig clones deeply enough that editing `next` never touches the
  // live config (scenes, slots and hotkeys are fresh objects).
  const next = normalizeConfig(state.config);
  const scene = activeSceneOf(next);

  if (typeof input.webhookUrl === 'string') {
    const check = validateWebhookUrl(input.webhookUrl.trim());
    if (!check.ok) return { ok: false, message: check.message };
    next.webhookUrl = check.url;
  }
  if (input.clearSecret === true) {
    next.secret = '';
  } else if (typeof input.secret === 'string' && input.secret.length > 0) {
    // Same rule as normalizeConfig: whitespace alone is not a secret.
    next.secret = input.secret.trim();
  }
  if (Array.isArray(input.slots)) {
    // The UI always sends `accelerator`; validate it strictly instead of
    // letting normalizeSlots silently fall back to the default.
    for (const raw of input.slots) {
      if (!raw || typeof raw !== 'object') continue;
      if (!Object.prototype.hasOwnProperty.call(raw, 'accelerator')) continue;
      if (raw.accelerator === '') continue;
      const check = normalizeAccelerator(raw.accelerator);
      if (!check.ok) {
        return { ok: false, message: `Atalho do slot ${raw.slot}: ${check.message}` };
      }
    }
    const slots = normalizeSlots(input.slots);
    if (slots.length === 0) return { ok: false, message: 'Mantenha ao menos um slot no roster' };
    // normalizeSlots drops nameless/invalid entries: never persist a roster
    // smaller than the one the user sent without telling them.
    if (slots.length !== input.slots.length) {
      return { ok: false, message: 'Mantenha nome em todos os slots' };
    }
    // The roster being edited is the active scene's; other scenes stay as-is.
    scene.slots = slots;
    if (!scene.slots.some((s) => s.slot === scene.activeSlot)) {
      scene.activeSlot = scene.slots[0].slot;
    }
  }
  // Two characters with the same name make the HUD/labels ambiguous. The rule
  // is per scene: the same name in two different scenes is allowed.
  const duplicateNames = findDuplicateNames(scene.slots);
  if (duplicateNames.length > 0) {
    return {
      ok: false,
      message: `Nomes duplicados na cena: ${duplicateNames.join(', ')} — use nomes distintos`,
    };
  }
  if (input.hotkeys && typeof input.hotkeys === 'object' && !Array.isArray(input.hotkeys)) {
    const hotkeys = { ...next.hotkeys };
    for (const name of Object.keys(DEFAULT_HOTKEYS)) {
      if (!Object.prototype.hasOwnProperty.call(input.hotkeys, name)) continue;
      if (input.hotkeys[name] === '') {
        hotkeys[name] = '';
        continue;
      }
      const check = normalizeAccelerator(input.hotkeys[name]);
      if (!check.ok) {
        return { ok: false, message: `Atalho ${HOTKEY_LABELS[name] || name}: ${check.message}` };
      }
      hotkeys[name] = check.accelerator;
    }
    next.hotkeys = hotkeys;
  }
  if (Number.isInteger(input.activeSlot)) {
    scene.activeSlot = input.activeSlot;
  }
  if (!scene.slots.some((s) => s.slot === scene.activeSlot)) {
    scene.activeSlot = scene.slots[0].slot;
  }
  if (typeof input.activeScene === 'string' && sceneFor(next, input.activeScene)) {
    next.activeScene = input.activeScene;
  }
  if (typeof input.alwaysOnTop === 'boolean') {
    next.alwaysOnTop = input.alwaysOnTop;
  }
  if (input.hud && typeof input.hud === 'object' && !Array.isArray(input.hud)) {
    const merged = { ...next.hud };
    if (typeof input.hud.enabled === 'boolean') merged.enabled = input.hud.enabled;
    if (typeof input.hud.position === 'string') merged.position = input.hud.position;
    if (input.hud.hideAfterMs != null) merged.hideAfterMs = input.hud.hideAfterMs;
    if (typeof input.hud.compact === 'boolean') merged.compact = input.hud.compact;
    next.hud = normalizeHud(merged);
  }

  syncSceneMirrors(next);

  const shortcuts = validateShortcutSet(next.slots, next.hotkeys);
  if (!shortcuts.ok) return { ok: false, message: shortcuts.message };

  state.config = next;
  applyAlwaysOnTop(next.alwaysOnTop);
  if (!next.hud.enabled) {
    hideHud(true);
  } else if (hud && !hud.isDestroyed()) {
    repositionHud();
  }
  // During a capture the shortcuts stay unregistered; resumeShortcuts()
  // re-registers them from this new config afterwards.
  if (!shortcutsSuspended) registerShortcuts();
  refreshTray();

  return saveConfig(next)
    .then(() => {
      // A valid save is what clears the corrupt-config warning from boot.
      state.bootError = null;
      setStatus('ok', 'Configuração salva');
      return { ok: true, state: snapshot() };
    })
    .catch((err) => {
      setStatus('error', `Não foi possível salvar: ${err.message}`);
      return { ok: false, message: err.message };
    });
}

/**
 * Import a `/pair` code. Decoding happens here in main so the secret never
 * reaches the renderer; only the opaque code travels over IPC.
 */
async function importSetup(rawCode) {
  const parsed = parsePairCode(rawCode);
  if (!parsed.ok) {
    logEvent('pair import: erro');
    setStatus('error', parsed.message);
    return { ok: false, message: parsed.message };
  }

  let next = applyPairCode(state.config, parsed.data);
  let warning = '';
  if (!validateShortcutSet(next.slots, next.hotkeys).ok) {
    next = resetShortcuts(next);
    warning = 'Atalhos conflitantes no código — atalhos redefinidos para o padrão.';
  }
  if (parsed.data.webhookUrl === null) {
    warning = [warning, 'O código não trouxe webhook — cole a URL à mão.'].filter(Boolean).join(' ');
  }

  state.config = next;
  try {
    await saveConfig(next);
  } catch (err) {
    logEvent('pair import: erro');
    setStatus('error', `Não foi possível salvar: ${err.message}`);
    return { ok: false, message: err.message };
  }

  applyAlwaysOnTop(next.alwaysOnTop);
  if (!shortcutsSuspended) registerShortcuts();
  refreshTray();
  // Never log the code or the secret.
  logEvent('pair import: ok');
  console.log('imported setup code');
  if (warning) {
    setStatus('idle', `Setup importado. ${warning}`);
  } else {
    setStatus('ok', 'Setup importado');
  }
  return { ok: true, state: snapshot(), warning };
}

/**
 * Only frames loaded from a file inside this app may drive IPC. A null
 * `senderFrame` (destroyed or synthetic frame) is untrusted by definition.
 */
function isTrustedSender(event) {
  const frame = event && event.senderFrame;
  if (!frame) return false;
  let url;
  try {
    url = new URL(String(frame.url || ''));
  } catch {
    return false;
  }
  if (url.protocol !== 'file:') return false;

  let filePath = url.pathname;
  try {
    filePath = decodeURIComponent(filePath);
  } catch {
    // keep the raw pathname
  }
  // Windows file URLs carry the drive as "/D:/…".
  if (/^\/[A-Za-z]:/.test(filePath)) filePath = filePath.slice(1);

  const root = path.resolve(__dirname);
  const resolved = path.resolve(filePath);
  return resolved === root || resolved.startsWith(root + path.sep);
}

/** Log and answer a refused IPC call; never leak the sender URL to the UI. */
function rejectSender(event) {
  const where =
    event && event.senderFrame ? String(event.senderFrame.url || '?') : 'remetente nulo';
  logEvent(`ipc recusado: ${where}`);
  return { ok: false, message: 'chamada recusada: remetente não confiável' };
}

/** Wrap an `ipcMain.handle` callback with the sender check. */
function guardedHandle(handler) {
  return (event, ...args) => {
    if (!isTrustedSender(event)) return rejectSender(event);
    return handler(event, ...args);
  };
}

/** Wrap an `ipcMain.on` callback with the sender check (fire-and-forget). */
function guardedOn(handler) {
  return (event, ...args) => {
    if (!isTrustedSender(event)) {
      rejectSender(event);
      return undefined;
    }
    return handler(event, ...args);
  };
}

function registerIpc() {
  const { ipcMain } = electron;

  ipcMain.handle('config:get', guardedHandle(() => snapshot()));

  ipcMain.handle('config:save', guardedHandle((_event, draft) => handleSaveConfig(draft)));

  ipcMain.handle('pair:import', guardedHandle((_event, code) => importSetup(code)));

  ipcMain.handle(
    'slot:activate',
    guardedHandle((_event, slotNumber) => {
      const scene = activeSceneOf(state.config);
      const slot = scene ? scene.slots.find((s) => s.slot === Number(slotNumber)) : null;
      if (!scene || !slot) return { ok: false, message: 'slot inexistente' };
      scene.activeSlot = slot.slot;
      syncSceneMirrors(state.config);
      saveConfig(state.config)
        .then(() => {
          refreshTray();
          sendHudState();
          setStatus('ok', `Slot ativo: ${slot.name}`);
        })
        .catch((err) => setStatus('error', `Não foi possível salvar: ${err.message}`));
      return { ok: true, state: snapshot() };
    }),
  );

  // Scenes: the renderer only sends the id/name; ids and slots are built here.
  ipcMain.handle('scene:switch', guardedHandle((_event, id) => switchScene(id)));
  ipcMain.handle('scene:create', guardedHandle((_event, name) => createScene(name)));
  ipcMain.handle('scene:rename', guardedHandle((_event, name) => renameScene(name)));
  ipcMain.handle('scene:cycle', guardedHandle((_event, direction) => cycleSceneBy(direction)));

  ipcMain.handle('npc:create', guardedHandle((_event, name) => createNpc(name)));

  ipcMain.handle('command:resend', guardedHandle(() => resendLast()));

  // Shortcut capture: the renderer suspends the global accelerators while it
  // listens for a keydown, then resumes once the capture ends.
  ipcMain.handle(
    'hotkeys:suspend',
    guardedHandle(() => {
      suspendShortcuts();
      return { ok: true };
    }),
  );

  ipcMain.handle(
    'hotkeys:resume',
    guardedHandle(() => {
      resumeShortcuts();
      return { ok: true };
    }),
  );

  ipcMain.handle(
    'window:hide',
    guardedHandle(() => {
      if (win && !win.isDestroyed()) win.hide();
      return { ok: true };
    }),
  );

  // HUD → main. These are one-way (`send`) because the HUD only reports
  // intent; results arrive through `hud:state`.
  ipcMain.on(
    'hud:npc-submit',
    guardedOn((_event, name) => {
      if (hudView.mode !== 'npc') return;
      // Back to normal mode first so the auto-hide countdown can restart;
      // createNpc() then drives the HUD with "enviando…"/"enviado".
      updateHud({ mode: 'normal' });
      createNpc(name);
    }),
  );

  ipcMain.on(
    'hud:npc-cancel',
    guardedOn(() => {
      closeNpcHud();
      hideHud(true);
    }),
  );

  // Click on the HUD card: compact <-> expanded. NPC mode forces expanded.
  ipcMain.on(
    'hud:toggle-compact',
    guardedOn(() => {
      if (hudView.mode === 'npc') return;
      setHudCompact(!state.config.hud.compact);
    }),
  );

  ipcMain.on(
    'hud:close',
    guardedOn(() => {
      // Leaving NPC mode through the HUD's X must reset the mode, or the next
      // send keeps the input open and the auto-hide never restarts.
      closeNpcHud();
      hideHud(true);
    }),
  );

  // Renderer diagnostics (capture keystrokes, capture start/end). Validated
  // and capped again here: the renderer is the untrusted side of the bridge.
  ipcMain.on(
    'log:event',
    guardedOn((_event, message) => {
      if (typeof message !== 'string' || !message) return;
      logEvent(message.slice(0, LOG_MAX_MESSAGE));
    }),
  );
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
  // No application menu at all: this also kills the default Ctrl+R (reload)
  // and Ctrl+Shift+I (devtools) accelerators.
  electron.Menu.setApplicationMenu(null);

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    logEvent('second-instance: segunda cópia bloqueada, focando a janela existente');
    showWindow();
  });

  app.whenReady().then(() => {
    loadConfig();
    iconImage = createIconImage();
    registerIpc();
    createWindow();
    createTray();
    watchDisplays();
    registerShortcuts();
    if (state.bootError) {
      setStatus('error', state.bootError);
    } else if (!isConfigured(state.config)) {
      setStatus('idle', 'Não configurado: importe o código de setup ou cole webhook + secret');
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
    if (suspendWatchdog) {
      clearTimeout(suspendWatchdog);
      suspendWatchdog = null;
    }
    electron.globalShortcut.unregisterAll();
    // Destroy the HUD directly: its 'close' guard would otherwise cancel
    // app.quit(), and quitting must not depend on window teardown order.
    if (hud && !hud.isDestroyed()) hud.destroy();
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
  DEFAULT_HOTKEYS,
  PALETTE,
  base64UrlEncode,
  base64UrlDecode,
  encodeCommand,
  signSegment,
  splitCommand,
  normalizeConfig,
  normalizeSlots,
  normalizeHotkeys,
  normalizeHud,
  normalizeScenes,
  sceneFor,
  activeSceneOf,
  syncSceneMirrors,
  cycleScene,
  uniqueSceneId,
  sceneIdFrom,
  MAX_SCENES,
  normalizeAccelerator,
  acceleratorKey,
  validateShortcutSet,
  defaultAccelerator,
  swapSlots: Accelerator.swapSlots,
  findFreeAccelerator: Accelerator.findFreeAccelerator,
  HUD_DEFAULT,
  HUD_POSITIONS,
  parsePairCode,
  applyPairCode,
  resetShortcuts,
  clampName,
  nameKey,
  findDuplicateNames,
  pickColor,
  isHexColor,
  validateWebhookUrl,
  buildNpcCommand,
  hudHeightForSlots,
  hudHeightFor,
  HUD_COMPACT_HEIGHT,
  secretStorageMode,
  prepareConfigForDisk,
  readSecretFromDisk,
  buildIconPng,
  crc32,
};
