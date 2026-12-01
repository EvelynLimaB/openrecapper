import fs from 'fs';
import path from 'path';
import { Config } from '../config';

/**
 * Per-guild DM/Narrator override, managed via `/dm set|show|clear`.
 *
 * Resolution order (see CharacterModeService.resolveDm):
 *   1. the guild's stored DM (this file), if any
 *   2. the global CHARACTER_DM_USER_IDS env fallback
 *
 * The env list is never modified by this store; it stays the fallback so
 * existing installations keep working without editing `.env`.
 *
 * Membership policy: the stored user id is NOT validated against the guild
 * roster. If the configured user leaves the server we keep the id and the
 * panel renders the raw `<@id>` mention (Discord shows it unresolvable).
 * This is deliberate — it makes an accidental kick/rejoin non-destructive and
 * keeps `/dm show` truthful about what is configured.
 */
export interface GuildDmSetting {
  guildId: string;
  userId: string;
  setBy: string;
  setAt: string;
}

interface GuildDmFile {
  settings: GuildDmSetting[];
}

/** Discord snowflakes are 17-20 numeric digits today; reject obvious garbage. */
const SNOWFLAKE_PATTERN = /^\d{17,20}$/;

let settings: GuildDmSetting[] | null = null;
let storeLocked = false;

export function getDmSettingsPath(): string {
  return (
    Config.DM_SETTINGS_FILE ||
    path.join(__dirname, '..', '..', 'data', 'dm-settings.json')
  );
}

export function loadDmSettings(): GuildDmSetting[] {
  const filePath = getDmSettingsPath();
  if (!fs.existsSync(filePath)) {
    settings = [];
    return settings;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as GuildDmFile;
    settings = Array.isArray(parsed.settings) ? parsed.settings : [];
  } catch (err) {
    // A corrupt file must not take the bot down: fall back to "no per-guild
    // DM" and keep the env fallback in play. The error is logged, never
    // silently swallowed.
    console.error('[DmStore] Failed to read settings file, treating as empty:', err);
    settings = [];
  }
  return settings;
}

export function getDmSettings(): GuildDmSetting[] {
  if (settings === null) loadDmSettings();
  return settings!;
}

/** Return the configured DM user id for a guild, or null if unset. */
export function getDmUserIdForGuild(guildId: string): string | null {
  const found = getDmSettings().find((s) => s.guildId === guildId);
  return found ? found.userId : null;
}

/** Return the full stored setting for a guild, or null if unset. */
export function getDmSettingForGuild(guildId: string): GuildDmSetting | null {
  return getDmSettings().find((s) => s.guildId === guildId) ?? null;
}

/** Test helper: drop the in-memory cache so the next read hits disk. */
export function resetDmSettingsCache(): void {
  settings = null;
}

function withStoreLock<T>(fn: () => T): T {
  if (storeLocked) {
    throw new Error('DM store is already mutating; retry the command in a moment');
  }
  storeLocked = true;
  try {
    return fn();
  } finally {
    storeLocked = false;
  }
}

function persist(): void {
  const filePath = getDmSettingsPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body: GuildDmFile = { settings: getDmSettings() };
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(body, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Set (or update) the DM for a guild.
 *
 * Idempotent: setting the same user again does not duplicate the entry and
 * reports `created: false, changed: false`.
 */
export function setGuildDm(
  guildId: string,
  userId: string,
  setBy: string,
): { setting: GuildDmSetting; created: boolean; changed: boolean } {
  if (!guildId) {
    throw new Error('setGuildDm requires a guild id');
  }
  if (!SNOWFLAKE_PATTERN.test(userId)) {
    throw new Error(`Invalid Discord user id: ${userId}`);
  }

  return withStoreLock(() => {
    const list = getDmSettings();
    const existing = list.find((s) => s.guildId === guildId);
    if (existing) {
      if (existing.userId === userId) {
        return { setting: existing, created: false, changed: false };
      }
      existing.userId = userId;
      existing.setBy = setBy;
      existing.setAt = new Date().toISOString();
      persist();
      // We only get here when the previous user id differed (equal ids returned
      // above), so this always replaced a different DM.
      return { setting: existing, created: false, changed: true };
    }
    const setting: GuildDmSetting = {
      guildId,
      userId,
      setBy,
      setAt: new Date().toISOString(),
    };
    list.push(setting);
    persist();
    return { setting, created: true, changed: true };
  });
}

/** Clear the per-guild DM override for a guild. Returns true if one existed. */
export function clearGuildDm(guildId: string): boolean {
  return withStoreLock(() => {
    const list = getDmSettings();
    const idx = list.findIndex((s) => s.guildId === guildId);
    if (idx === -1) return false;
    list.splice(idx, 1);
    persist();
    return true;
  });
}
