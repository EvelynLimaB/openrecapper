/**
 * Accelerator helpers shared by the Electron main process and the sandboxed
 * renderer. Pure JavaScript: no Node, no DOM, no Electron. Loaded with
 * `require()` in Node and as a classic <script> in the browser, where it
 * defines `window.Accelerator`.
 *
 * Canonical form is what Electron's `globalShortcut` expects:
 * modifiers in the order Control, Alt, Shift, Super, then the key.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Accelerator = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_ACCELERATOR_LENGTH = 64;

  const MODIFIER_ORDER = ['Control', 'Alt', 'Shift', 'Super'];

  const MODIFIER_ALIASES = new Map([
    ['control', 'Control'],
    ['ctrl', 'Control'],
    ['ctl', 'Control'],
    ['alt', 'Alt'],
    ['option', 'Alt'],
    ['opt', 'Alt'],
    ['shift', 'Shift'],
    ['command', 'Super'],
    ['cmd', 'Super'],
    ['super', 'Super'],
    ['meta', 'Super'],
    ['win', 'Super'],
  ]);

  /** `event.key` values that are modifiers only: keep capturing. */
  const MODIFIER_KEYS = new Set([
    'control',
    'alt',
    'shift',
    'meta',
    'os',
    'super',
    'hyper',
    'altgraph',
    'fn',
  ]);

  /** Text token -> canonical key name (case-insensitive). */
  const KEY_ALIASES = new Map([
    ['arrowup', 'Up'],
    ['up', 'Up'],
    ['arrowdown', 'Down'],
    ['down', 'Down'],
    ['arrowleft', 'Left'],
    ['left', 'Left'],
    ['arrowright', 'Right'],
    ['right', 'Right'],
    ['space', 'Space'],
    ['spacebar', 'Space'],
    ['enter', 'Enter'],
    ['return', 'Enter'],
    ['tab', 'Tab'],
    ['home', 'Home'],
    ['end', 'End'],
    ['pageup', 'PageUp'],
    ['pgup', 'PageUp'],
    ['pagedown', 'PageDown'],
    ['pgdn', 'PageDown'],
    ['insert', 'Insert'],
    ['ins', 'Insert'],
    ['delete', 'Delete'],
    ['del', 'Delete'],
    ['backspace', 'Backspace'],
    ['plus', 'Plus'],
  ]);

  /** `event.key` -> canonical key name for keys with a long name. */
  const EVENT_KEY_NAMES = {
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Spacebar: 'Space',
    Enter: 'Enter',
    Tab: 'Tab',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    Insert: 'Insert',
    Delete: 'Delete',
    Backspace: 'Backspace',
    '+': 'Plus',
  };

  /**
   * `event.code` -> canonical key name, used when `key` is ambiguous.
   * Numpad operators use Electron's own names (`numadd`, `numsub`, …) so the
   * same string works in `globalShortcut.register`.
   */
  const CODE_NAMES = {
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Space: 'Space',
    NumpadEnter: 'Enter',
    Tab: 'Tab',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    Insert: 'Insert',
    Delete: 'Delete',
    Backspace: 'Backspace',
    NumpadAdd: 'numadd',
    NumpadSubtract: 'numsub',
    NumpadMultiply: 'nummult',
    NumpadDivide: 'numdiv',
    NumpadDecimal: 'numdec',
    Escape: 'CANCEL',
  };

  /** Written token -> canonical numpad name (`ctrl+numadd`, `NUMDEC`, …). */
  const NUMPAD_KEY_NAMES = new Map([
    ['numdec', 'numdec'],
    ['numadd', 'numadd'],
    ['numsub', 'numsub'],
    ['nummult', 'nummult'],
    ['numdiv', 'numdiv'],
  ]);

  /**
   * Resolve a `Numpad*` `event.code` without consulting `event.key`:
   * with NumLock off the browser reports `End`/`ArrowUp`/`Delete` there, but
   * the user pressing a numpad key still means the numpad. Returns null for a
   * `Numpad*` code we do not model.
   */
  function keyFromNumpadCode(code) {
    const match = /^Numpad([0-9])$/.exec(code);
    if (match) return `num${match[1]}`;
    return CODE_NAMES[code] || null;
  }

  function isFunctionKey(name) {
    return typeof name === 'string' && /^F([1-9]|1[0-9]|2[0-4])$/.test(name);
  }

  /** Canonicalise one key token coming from a written accelerator. */
  function canonicalKeyName(token) {
    const lower = String(token).toLowerCase();
    if (KEY_ALIASES.has(lower)) return KEY_ALIASES.get(lower);
    if (/^[a-z]$/i.test(token)) return token.toUpperCase();
    if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(token)) return token.toUpperCase();
    if (NUMPAD_KEY_NAMES.has(lower)) return NUMPAD_KEY_NAMES.get(lower);
    if (/^num[0-9]$/i.test(token)) return `num${token.slice(3)}`;
    if (/^[0-9]$/.test(token)) return token;
    return token;
  }

  /**
   * Resolve the physical key of a keyboard event. Returns null for dead keys,
   * IME composition and anything we cannot name.
   */
  function keyFromEvent(key, code) {
    const hasKey = typeof key === 'string' && key.length > 0;
    const hasCode = typeof code === 'string' && code.length > 0;

    // The physical numpad wins over `event.key`: with NumLock off the key is
    // End/ArrowUp/Delete, but pressing the numpad must still capture num1/numdec.
    if (hasCode && code.startsWith('Numpad')) {
      const numpadName = keyFromNumpadCode(code);
      if (numpadName) return numpadName;
    }

    if (hasKey) {
      if (key === 'Dead' || key === 'Process' || key === 'Unidentified') return null;
      if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(key)) return key.toUpperCase();
      if (key.length === 1 && /[a-z]/i.test(key)) return key.toUpperCase();
      if (key.length === 1 && /[0-9]/.test(key)) {
        return /^Numpad/.test(code || '') ? `num${key}` : key;
      }
      if (key === ' ') return 'Space';
      if (EVENT_KEY_NAMES[key]) return EVENT_KEY_NAMES[key];
    }

    if (hasCode) {
      let match = /^Key([A-Z])$/.exec(code);
      if (match) return match[1];
      match = /^Digit([0-9])$/.exec(code);
      if (match) return match[1];
      match = /^Numpad([0-9])$/.exec(code);
      if (match) return `num${match[1]}`;
      if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
      if (CODE_NAMES[code]) return CODE_NAMES[code];
    }

    if (hasKey && key.length === 1 && key.trim() !== '') return key;
    return null;
  }

  /**
   * Build the canonical accelerator for a keydown event, game style.
   *
   * @param {{key?: string, code?: string, ctrlKey?: boolean, altKey?: boolean,
   *          shiftKey?: boolean, metaKey?: boolean}} event
   * @returns {string|null} `null` = keep capturing (modifier, invalid or dead
   *   key), `'CANCEL'` = Escape, `''` = disable the shortcut, otherwise the
   *   accelerator.
   */
  function acceleratorFromEvent(event) {
    if (!event || typeof event !== 'object') return null;

    const key = event.key;
    const code = event.code;

    if (typeof key === 'string') {
      if (MODIFIER_KEYS.has(key.toLowerCase())) return null;
      if (key === 'Escape' || key === 'Esc') return 'CANCEL';
      // With NumLock off the numpad reports Delete/Backspace/Insert as `key`;
      // those still mean the numpad key, so the "disable" rule must not apply.
      const onNumpad = typeof code === 'string' && code.startsWith('Numpad');
      if (!onNumpad && (key === 'Backspace' || key === 'Delete' || key === 'Del')) return '';
    }

    const name = keyFromEvent(key, code);
    if (!name) return null;

    const modifiers = [];
    if (event.ctrlKey) modifiers.push('Control');
    if (event.altKey) modifiers.push('Alt');
    if (event.shiftKey) modifiers.push('Shift');
    if (event.metaKey) modifiers.push('Super');

    // A lone key is only a shortcut for F1..F24; everything else keeps
    // capturing until the user presses a real combination.
    if (modifiers.length === 0 && !isFunctionKey(name)) return null;

    return [...modifiers, name].join('+');
  }

  /**
   * Parse a written accelerator into its canonical form.
   * @param {unknown} value
   * @returns {{ok: true, accelerator: string} | {ok: false, message: string}}
   */
  function parseAccelerator(value) {
    if (typeof value !== 'string') return { ok: false, message: 'atalho vazio' };
    const trimmed = value.trim();
    if (!trimmed) return { ok: false, message: 'atalho vazio' };
    if (trimmed.length > MAX_ACCELERATOR_LENGTH) {
      return { ok: false, message: 'atalho longo demais' };
    }

    const parts = trimmed.split('+');
    if (parts.some((part) => part.trim() === '')) {
      return { ok: false, message: 'atalho inválido (ex.: Control+Alt+1)' };
    }

    const keyToken = parts[parts.length - 1].trim();
    const modifiers = [];
    for (const part of parts.slice(0, -1)) {
      const canonical = MODIFIER_ALIASES.get(part.trim().toLowerCase());
      if (!canonical) return { ok: false, message: `modificador desconhecido: ${part.trim()}` };
      if (!modifiers.includes(canonical)) modifiers.push(canonical);
    }

    if (MODIFIER_ALIASES.has(keyToken.toLowerCase())) {
      return { ok: false, message: 'falta a tecla final do atalho' };
    }

    const name = canonicalKeyName(keyToken);
    if (modifiers.length === 0 && !isFunctionKey(name)) {
      return {
        ok: false,
        message: 'precisa de ao menos um modificador (Control, Alt, Shift ou Command)',
      };
    }

    modifiers.sort((a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b));
    return { ok: true, accelerator: [...modifiers, name].join('+') };
  }

  /** Canonical accelerator, or the trimmed original when it cannot be parsed. */
  function normalizeAccelerator(value) {
    const parsed = parseAccelerator(value);
    if (parsed.ok) return parsed.accelerator;
    return String(value == null ? '' : value).trim();
  }

  /** True for a non-empty accelerator with a modifier or a lone F1..F24. */
  function isValidAccelerator(value) {
    return parseAccelerator(value).ok;
  }

  /** True for a canonical key name that belongs to the numeric keypad. */
  function isNumpadKey(name) {
    if (typeof name !== 'string') return false;
    return /^num([0-9]|dec|add|sub|mult|div)$/i.test(name);
  }

  /** True when the final key of a written accelerator is on the numpad. */
  function isNumpadAccelerator(value) {
    if (typeof value !== 'string') return false;
    const parts = value.trim().split('+');
    return isNumpadKey(parts[parts.length - 1]);
  }

  /**
   * Canonical accelerator the GM app uses for numbered roster slots.
   * @param {number} slotNumber
   */
  function slotAccelerator(slotNumber) {
    return `Control+Alt+${slotNumber}`;
  }

  /** Case-insensitive comparison key for a written accelerator. */
  function shortcutKey(value) {
    return normalizeAccelerator(value).toLowerCase();
  }

  /**
   * Copy `slots` with the character at `slotA` exchanged with the character at
   * `slotB`. Only `name` and `color` move: the slot number and its accelerator
   * stay with the position, so each character adopts the shortcut of the slot
   * it lands on. Unknown or equal slots return an unchanged copy.
   *
   * @param {Array<{slot:number,name:string,color:string,accelerator?:string}>} slots
   * @param {number} slotA
   * @param {number} slotB
   */
  function swapSlots(slots, slotA, slotB) {
    const copy = Array.isArray(slots) ? slots.map((slot) => ({ ...slot })) : [];
    const first = copy.find((slot) => slot.slot === Number(slotA));
    const second = copy.find((slot) => slot.slot === Number(slotB));
    if (!first || !second || first === second) return copy;
    const name = first.name;
    const color = first.color;
    first.name = second.name;
    first.color = second.color;
    second.name = name;
    second.color = color;
    return copy;
  }

  /**
   * First free `Control+Alt+<n>` for a new slot: `preferredSlot` when that is
   * free, otherwise the first free number in 1..9. Returns `''` (shortcut
   * disabled) when every number is taken. `Control+Alt+0` is never returned:
   * it belongs to the DM hotkey.
   *
   * @param {Array<{accelerator?:string}>} slots
   * @param {object} hotkeys
   * @param {number} preferredSlot
   */
  function findFreeAccelerator(slots, hotkeys, preferredSlot) {
    const used = new Set();
    for (const slot of Array.isArray(slots) ? slots : []) {
      if (slot && slot.accelerator) used.add(shortcutKey(slot.accelerator));
    }
    const named = hotkeys && typeof hotkeys === 'object' ? Object.values(hotkeys) : [];
    for (const value of named) {
      if (typeof value === 'string' && value) used.add(shortcutKey(value));
    }

    const preferred = Number(preferredSlot);
    const order = [];
    if (Number.isInteger(preferred) && preferred >= 1 && preferred <= 9) order.push(preferred);
    for (let n = 1; n <= 9; n += 1) {
      if (!order.includes(n)) order.push(n);
    }
    for (const n of order) {
      const candidate = slotAccelerator(n);
      if (!used.has(shortcutKey(candidate))) return candidate;
    }
    return '';
  }

  /**
   * Capture state machine for the renderer's "Alterar" control. Pure: no
   * Electron, no DOM. The caller feeds keyboard events and acts on the
   * returned `{ action: 'keep' | 'commit' | 'cancel', accelerator? }` events.
   *
   * `handle()` does not deactivate on `commit`: the renderer still has to
   * check the value for duplicates and may keep capturing, so it calls
   * `finish(value)` only once it accepts the value.
   */
  function createCaptureState() {
    let active = false;
    let emitted = false; // finish() emits at most one commit per session

    return {
      begin() {
        // Also re-arms an active session without accumulating state.
        active = true;
        emitted = false;
      },
      handle(event) {
        if (!active) return { action: 'keep' };
        const result = acceleratorFromEvent(event);
        if (result === null) return { action: 'keep' };
        if (result === 'CANCEL') return { action: 'cancel' };
        return { action: 'commit', accelerator: result };
      },
      cancel() {
        active = false;
        return { action: 'cancel' };
      },
      isActive() {
        return active;
      },
      finish(value) {
        if (!active || emitted) return { action: 'keep' };
        emitted = true;
        active = false;
        return {
          action: 'commit',
          accelerator: typeof value === 'string' ? value : '',
        };
      },
    };
  }

  return {
    acceleratorFromEvent,
    createCaptureState,
    parseAccelerator,
    normalizeAccelerator,
    isValidAccelerator,
    canonicalKeyName,
    isFunctionKey,
    isNumpadKey,
    isNumpadAccelerator,
    slotAccelerator,
    swapSlots,
    findFreeAccelerator,
    MODIFIER_ORDER,
  };
});
