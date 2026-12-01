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
   * { webhookUrl?, secret?, clearSecret?, slots?, activeSlot?, alwaysOnTop? }
   */
  saveConfig: (draft) => ipcRenderer.invoke('config:save', draft),

  activateSlot: (slotNumber) => ipcRenderer.invoke('slot:activate', slotNumber),

  /** `add` + `as` with an auto colour; same `at` for both. */
  createNpc: (name) => ipcRenderer.invoke('npc:create', name),

  /** Resend the last command with the same `at`/`id`. */
  resend: () => ipcRenderer.invoke('command:resend'),

  hide: () => ipcRenderer.invoke('window:hide'),

  onState: (callback) => subscribe('state', callback),

  onNpcPrompt: (callback) => subscribe('npc-prompt', callback),
});
