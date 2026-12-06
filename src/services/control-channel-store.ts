import fs from 'fs';
import path from 'path';

/**
 * Per-guild control channel, provisioned by `/pair`.
 *
 * Installing used to require the operator to create a private channel by hand
 * and copy its id into `CONTROL_CHANNEL_ID`. Now `/pair` creates the channel,
 * stores its id here, and the control bridge picks it up on the NEXT message
 * (no restart). `CONTROL_CHANNEL_ID` in `.env` still wins when set.
 *
 * Persistence mirrors `dm-store`: a JSON file under `data/`, atomic writes
 * (tmp + rename) and a single-writer guard, so two concurrent `/pair` runs
 * cannot interleave.
 */

export interface ControlChannelSetting {
  guildId: string;
  channelId: string;
  createdAt: string;
}

interface ControlChannelFile {
  channels: ControlChannelSetting[];
}

const SNOWFLAKE_PATTERN = /^\d{17,20}$/;

let settings: ControlChannelSetting[] | null = null;
let storeLocked = false;

export function getControlChannelFilePath(): string {
  return (
    process.env.CONTROL_CHANNEL_FILE ||
    path.join(__dirname, '..', '..', 'data', 'control-channel.json')
  );
}

export function loadControlChannels(): ControlChannelSetting[] {
  const filePath = getControlChannelFilePath();

  if (!fs.existsSync(filePath)) {
    settings = [];
    return settings;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as ControlChannelFile;
    settings = Array.isArray(parsed.channels) ? parsed.channels : [];
  } catch (err) {
    // A corrupt file must not take the bot down: fall back to "no stored
    // channel" so `/pair` can recreate it.
    console.error(
      '[ControlChannelStore] Failed to read the channel file, treating as empty:',
      err,
    );
    settings = [];
  }

  return settings;
}

export function getControlChannels(): ControlChannelSetting[] {
  if (settings === null) loadControlChannels();
  return settings!;
}

export function getControlChannelForGuild(guildId: string): string | null {
  const found = getControlChannels().find((s) => s.guildId === guildId);
  return found ? found.channelId : null;
}

/** Every stored channel id; the bridge accepts messages from any of them. */
export function getControlChannelIds(): string[] {
  return getControlChannels().map((s) => s.channelId);
}

/** Test helper: drop the in-memory cache so the next read hits disk. */
export function resetControlChannelCache(): void {
  settings = null;
}

function withStoreLock<T>(fn: () => T): T {
  if (storeLocked) {
    throw new Error('Control channel store is already mutating; retry in a moment');
  }
  storeLocked = true;
  try {
    return fn();
  } finally {
    storeLocked = false;
  }
}

function persist(): void {
  const filePath = getControlChannelFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body: ControlChannelFile = { channels: getControlChannels() };
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(body, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Store (or replace) the control channel for a guild.
 *
 * Idempotent: storing the same channel again reports `created: false,
 * changed: false` and does not rewrite the file.
 */
export function setControlChannel(
  guildId: string,
  channelId: string,
): { setting: ControlChannelSetting; created: boolean; changed: boolean } {
  if (!SNOWFLAKE_PATTERN.test(guildId)) {
    throw new Error(`Invalid Discord guild id: ${guildId}`);
  }
  if (!SNOWFLAKE_PATTERN.test(channelId)) {
    throw new Error(`Invalid Discord channel id: ${channelId}`);
  }

  return withStoreLock(() => {
    const list = getControlChannels();
    const existing = list.find((s) => s.guildId === guildId);

    if (existing) {
      if (existing.channelId === channelId) {
        return { setting: existing, created: false, changed: false };
      }

      existing.channelId = channelId;
      existing.createdAt = new Date().toISOString();
      persist();
      return { setting: existing, created: false, changed: true };
    }

    const setting: ControlChannelSetting = {
      guildId,
      channelId,
      createdAt: new Date().toISOString(),
    };
    list.push(setting);
    persist();
    return { setting, created: true, changed: true };
  });
}

/** Remove the stored channel for a guild. Returns true when one existed. */
export function clearControlChannel(guildId: string): boolean {
  return withStoreLock(() => {
    const list = getControlChannels();
    const index = list.findIndex((s) => s.guildId === guildId);

    if (index === -1) return false;

    list.splice(index, 1);
    persist();
    return true;
  });
}
