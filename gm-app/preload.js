'use strict';

/**
 * Preload — the only bridge between the sandboxed renderer and the main
 * process. No Node, no `ipcRenderer` object, just a hand-written surface.
 */

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('gm', {
  /** Full public state: config (secret never leaves main), status, labels. */
  getState: () => ipcRenderer.invoke('config:get'),

  /**
   * Persist a draft. Only the fields present are applied:
   * { webhookUrl?, secret?, clearSecret?, slots?, activeSlot?, alwaysOnTop?, hotkeys? }
   */
  saveConfig: (draft) => ipcRenderer.invoke('config:save', draft),

  /**
   * Import an `ocrpair:<base64url>` setup code. Decoding + secret handling
   * stay in the main process; the renderer only forwards the opaque string.
   */
  importPairCode: (code) => ipcRenderer.invoke('pair:import', code),

  activateSlot: (slotNumber) => ipcRenderer.invoke('slot:activate', slotNumber),

  /**
   * Scenes: one page of slots each. `renameScene` names the *active* scene,
   * which is the contract main implements (`scene:rename` takes only a name).
   */
  switchScene: (id) => ipcRenderer.invoke('scene:switch', id),
  createScene: (name) => ipcRenderer.invoke('scene:create', name),
  renameScene: (name) => ipcRenderer.invoke('scene:rename', name),
  cycleScene: (delta) => ipcRenderer.invoke('scene:cycle', delta),

  /** One atomic `create` (bot registers + applies) with an auto colour. */
  createNpc: (name) => ipcRenderer.invoke('npc:create', name),

  /** Resend the last command with the same `at`/`id`. */
  resend: () => ipcRenderer.invoke('command:resend'),

  /**
   * Global accelerators consume the key before the window sees it, so a
   * capture has to release them first and restore them when it ends.
   */
  suspendHotkeys: () => ipcRenderer.invoke('hotkeys:suspend'),
  resumeHotkeys: () => ipcRenderer.invoke('hotkeys:resume'),

  /** Renderer-side diagnostics; main sanitises and caps it before writing. */
  logEvent: (message) => ipcRenderer.send('log:event', message),

  hide: () => ipcRenderer.invoke('window:hide'),

  onState: (callback) => subscribe('state', callback),

  onNpcPrompt: (callback) => subscribe('npc-prompt', callback),
});
