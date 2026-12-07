'use strict';

/**
 * HUD preload — the only bridge between the HUD renderer and main.
 * Deliberately tiny: the HUD reads state and reports NPC intent; every
 * privileged action (webhook, config, signing) stays in the main process.
 */

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('hud', {
  /** Full HUD state: label, colour, status, slots and mode. */
  onState: (callback) => subscribe('hud:state', callback),
  /** Create an NPC (`add` + `as`); main clamps and validates the name. */
  submitNpc: (name) => ipcRenderer.send('hud:npc-submit', String(name == null ? '' : name)),
  cancelNpc: () => ipcRenderer.send('hud:npc-cancel'),
  /** Click on the card: main flips `hud.compact` and resizes the window. */
  toggleCompact: () => ipcRenderer.send('hud:toggle-compact'),
  hide: () => ipcRenderer.send('hud:close'),
});
