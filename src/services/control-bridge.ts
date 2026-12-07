import { Client, Events } from 'discord.js';
import { createHmac, timingSafeEqual } from 'crypto';
import { Config } from '../config';
import {
  CharacterDefinition,
  CharacterModeService,
  SpeakerMode,
} from './character-mode-service';
import { WorkerManager } from './worker-manager';
import { resolveControlSecret } from './control-secret-store';
import { getControlChannelIds } from './control-channel-store';

/**
 * Control bridge (phase 1).
 *
 * A trust boundary problem: the GM's desktop app needs to switch the live
 * speaker label with a hotkey, but going through Discord's gateway + bot latency
 * adds hundreds of milliseconds — enough to mislabel the first words after the
 * key press. Instead the app POSTs a webhook message into a PRIVATE channel. The
 * payload carries `at`: the epoch-ms timestamp of the key press on the app's
 * clock. The label timeline is keyed by that instant, so network delay moves the
 * message, never the label.
 *
 * Wire format:
 *
 *   ocr:<b64url(json)>.<b64url(hmac_sha256(b64url(json), CONTROL_SECRET))>
 *
 *   json = { "v": 1, "cmd": "as" | "add" | "create" | "remove",
 *            "name": string, "at": number, "id": string,
 *            "color"?: "#RRGGBB" }
 *
 * `create` registers a dynamic character and switches to it in one pass, with
 * the same `at`: the app no longer needs `add` followed by `as` (two webhook
 * posts whose ordering is not guaranteed — a reordered `as` used to be dropped
 * because the character did not exist yet).
 *
 * Security notes:
 * - Only messages carrying `webhookId` are accepted: a normal user (or a bot
 *   using its own identity) cannot drive the bridge even in the private channel.
 * - The signature is checked against the base64url segment, before any JSON is
 *   parsed, with a constant-time comparison.
 * - Commands are de-duplicated by `id` once they apply, because Discord webhook
 *   posts can be retried by the app. A rejected command is NOT remembered, so
 *   a corrected retry with the same id still goes through.
 * - The channel must be private; the secret must never be committed.
 */

const COMMAND_PREFIX = 'ocr:';
const MAX_SEEN_COMMANDS = 500;
/** Commands older/newer than this are applied anyway, with a warning. */
const MAX_CLOCK_SKEW_MS = 5_000;
const MAX_COMMAND_NAME_LENGTH = 80;
const MAX_COMMAND_ID_LENGTH = 200;

const DM_ALIASES = new Set(['dm', 'narrador', 'narrator']);

export interface ControlCommandPayload {
  v: 1;
  cmd: 'as' | 'add' | 'create' | 'remove';
  name: string;
  at: number;
  id: string;
  color?: string;
}

export type DecodeResult =
  | { ok: true; payload: ControlCommandPayload }
  | { ok: false; reason: string };

/** Minimal message shape so tests can inject plain objects. */
export interface ControlMessageLike {
  webhookId?: string | null;
  channelId?: string | null;
  guildId?: string | null;
  content?: string | null;
  delete?: () => Promise<unknown>;
}

export interface ControlSessionLike {
  guildId: string;
  channelId: string;
}

/**
 * Injected dependencies. Every field has a production default; tests override
 * the session resolver (and usually `setMode`) to run without Discord.
 */
export interface ControlBridgeDeps {
  getActiveSessions(): ControlSessionLike[];
  /**
   * `atMs` is the instant the switch happened on the app's clock, already
   * validated against the bot's clock by the bridge. Omitted means "now".
   */
  setMode(
    guildId: string,
    voiceChannelId: string,
    userId: string,
    mode: SpeakerMode,
    characterName: string | null,
    atMs?: number,
  ): unknown;
  resolveDm(guildId: string): { userId: string | null; source: string };
  getCharacter(name: string): CharacterDefinition | null;
  registerDynamicCharacter(
    name: string,
    color?: string,
  ): CharacterDefinition | null;
  /**
   * Remove a runtime character from the persistent store. Returns false for an
   * unknown name or a name that only exists in CHARACTER_DEFINITIONS (env
   * characters are configuration and cannot be removed at runtime).
   */
  removeDynamicCharacter(name: string): boolean;
}

export type ControlBridgeLogger = (message: string) => void;

export interface ControlBridgeHandlerOptions {
  secret: string;
  /**
   * Channel id from `CONTROL_CHANNEL_ID`. Optional: `/pair` can provision a
   * channel at runtime, which arrives through `getChannelIds`.
   */
  channelId?: string;
  /**
   * Evaluated on every message (not once at boot) so a channel created by
   * `/pair` is accepted immediately, without restarting the bot.
   */
  getChannelIds?: () => readonly string[];
  deps?: Partial<ControlBridgeDeps>;
  now?: () => number;
  logger?: ControlBridgeLogger;
}

/**
 * Channel ids the bridge accepts. Empty means "not provisioned yet": the
 * listener stays registered but ignores everything until `/pair` runs.
 */
export function resolveAllowedChannelIds(
  configuredChannelId: string | null | undefined,
  dynamicChannelIds: readonly string[] = [],
): Set<string> {
  const ids = new Set<string>();

  if (configuredChannelId) {
    ids.add(configuredChannelId);
  }

  for (const id of dynamicChannelIds) {
    if (id) {
      ids.add(id);
    }
  }

  return ids;
}

type CommandTarget =
  | { mode: 'dm'; characterName: null }
  | { mode: 'npc' | 'character'; characterName: string };

function base64UrlEncode(buffer: Buffer): string {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlDecode(value: string): Buffer | null {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }

  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Build a command string. Throws when `secret` is empty: signing with an empty
 * key would produce a command that can never verify and hides misconfiguration.
 */
export function encodeCommand(
  payload: ControlCommandPayload,
  secret: string,
): string {
  if (!secret) {
    throw new Error('CONTROL_SECRET is required to sign control commands');
  }

  const encoded = base64UrlEncode(
    Buffer.from(JSON.stringify(payload), 'utf8'),
  );
  const signature = base64UrlEncode(
    createHmac('sha256', secret).update(encoded).digest(),
  );

  return `${COMMAND_PREFIX}${encoded}.${signature}`;
}

/**
 * Constant-time HMAC check over the encoded payload segment.
 * Returns false for an unset secret, a malformed signature, or a length
 * mismatch (timingSafeEqual would otherwise throw).
 */
export function verifySignature(
  encodedPayload: string,
  signature: string,
  secret: string,
): boolean {
  if (!secret) {
    return false;
  }

  const expected = createHmac('sha256', secret)
    .update(encodedPayload)
    .digest();
  const provided = base64UrlDecode(signature);

  if (!provided || provided.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(expected, provided);
}

/**
 * Validate the decoded JSON. Returns the normalized payload or null.
 * `name` is trimmed here; `at` must be a finite epoch-ms number.
 */
export function parseCommand(value: unknown): ControlCommandPayload | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const cmd = record.cmd;

  if (record.v !== 1) {
    return null;
  }

  if (
    cmd !== 'as' &&
    cmd !== 'add' &&
    cmd !== 'create' &&
    cmd !== 'remove'
  ) {
    return null;
  }

  const name = typeof record.name === 'string' ? record.name.trim() : '';

  if (
    !name ||
    name.length > MAX_COMMAND_NAME_LENGTH ||
    /[\u0000-\u001F\u007F]/.test(name)
  ) {
    return null;
  }

  if (typeof record.at !== 'number' || !Number.isFinite(record.at)) {
    return null;
  }

  const id = typeof record.id === 'string' ? record.id.trim() : '';

  if (!id || id.length > MAX_COMMAND_ID_LENGTH) {
    return null;
  }

  const payload: ControlCommandPayload = {
    v: 1,
    cmd,
    name,
    at: record.at,
    id,
  };

  if (record.color !== undefined) {
    if (typeof record.color !== 'string') {
      return null;
    }

    payload.color = record.color.trim();
  }

  return payload;
}

/**
 * Verify and decode a command string. Signature verification happens before
 * JSON parsing, so unauthenticated input is never interpreted.
 */
export function decodeCommand(raw: string, secret: string): DecodeResult {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const body = trimmed.startsWith(COMMAND_PREFIX)
    ? trimmed.slice(COMMAND_PREFIX.length)
    : trimmed;
  const parts = body.split('.');

  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return {
      ok: false,
      reason: 'malformed command (expected <payload>.<signature>)',
    };
  }

  const [encoded, signature] = parts;

  if (!verifySignature(encoded, signature, secret)) {
    return { ok: false, reason: 'invalid signature' };
  }

  const json = base64UrlDecode(encoded);

  if (!json) {
    return { ok: false, reason: 'payload is not valid base64url' };
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(json.toString('utf8'));
  } catch {
    return { ok: false, reason: 'payload is not valid JSON' };
  }

  const payload = parseCommand(parsed);

  if (!payload) {
    return { ok: false, reason: 'payload failed validation' };
  }

  return { ok: true, payload };
}

/** Lower-cased `id` LRU: re-sent commands must not be applied twice. */
function rememberCommand(seen: Map<string, true>, id: string): void {
  seen.delete(id);
  seen.set(id, true);

  if (seen.size > MAX_SEEN_COMMANDS) {
    const oldest = seen.keys().next().value;

    if (oldest !== undefined) {
      seen.delete(oldest);
    }
  }
}

function resolveAsTarget(
  name: string,
  deps: ControlBridgeDeps,
): CommandTarget | null {
  const normalized = name.trim().toLocaleLowerCase();

  if (DM_ALIASES.has(normalized)) {
    return { mode: 'dm', characterName: null };
  }

  const character = deps.getCharacter(name);

  if (!character) {
    return null;
  }

  if (character.name.trim().toLocaleLowerCase() === 'npc') {
    return { mode: 'npc', characterName: character.name };
  }

  return { mode: 'character', characterName: character.name };
}

/**
 * Build the message handler. The returned function never throws: every failure
 * is logged and swallowed, because a control error must never take the bot down
 * mid-session.
 */
export function createControlBridgeHandler(
  options: ControlBridgeHandlerOptions,
): (message: ControlMessageLike) => Promise<void> {
  const seen = new Map<string, true>();
  const now = options.now ?? (() => Date.now());
  const log: ControlBridgeLogger =
    options.logger ??
    ((message) => console.log(`[ControlBridge] ${message}`));

  const deps: ControlBridgeDeps = {
    getActiveSessions: () =>
      WorkerManager.getInstance().getActiveSessions(),
    setMode: (guildId, voiceChannelId, userId, mode, characterName, atMs) =>
      CharacterModeService.setMode(
        guildId,
        voiceChannelId,
        userId,
        mode,
        characterName,
        atMs,
      ),
    resolveDm: (guildId) => CharacterModeService.resolveDm(guildId),
    getCharacter: (name) => CharacterModeService.getCharacter(name),
    registerDynamicCharacter: (name, color) =>
      CharacterModeService.registerDynamicCharacter(name, color),
    removeDynamicCharacter: (name) =>
      CharacterModeService.removeDynamicCharacter(name),
    ...options.deps,
  };

  const deleteQuietly = async (
    message: ControlMessageLike,
  ): Promise<void> => {
    if (typeof message.delete !== 'function') {
      return;
    }

    try {
      await message.delete();
    } catch (error) {
      log(`failed to delete command message: ${describeError(error)}`);
    }
  };

  const applyCommand = async (
    payload: ControlCommandPayload,
    message: ControlMessageLike,
  ): Promise<boolean> => {
    const guildId = message.guildId ?? null;

    if (!guildId) {
      log(`command ${payload.id} ignored: message carries no guild id`);
      return false;
    }

    const sessions = deps
      .getActiveSessions()
      .filter((session) => session.guildId === guildId);

    if (sessions.length === 0) {
      log(
        `command ${payload.id} ignored: no active recording session in guild ${guildId}`,
      );
      return false;
    }

    if (sessions.length > 1) {
      // Phase 1 has no per-command `target`. Phase 2 should add one
      // (e.g. { "target": "<voiceChannelId>" }) so the app can address a
      // specific concurrent session instead of being ignored.
      log(
        `command ${payload.id} ignored: ${sessions.length} active sessions in guild ${guildId}; phase 1 cannot disambiguate`,
      );
      return false;
    }

    const session = sessions[0];
    const skew = now() - payload.at;

    if (Math.abs(skew) > MAX_CLOCK_SKEW_MS) {
      // Do NOT reject: a silently dropped switch would leave the GM labelled as
      // the wrong character for the rest of the scene. Applying a stale `at`
      // only affects the label boundary, which is the lesser evil. Both
      // machines are expected to run NTP; this warning is the operator signal.
      log(
        `warning: command ${payload.id} clock skew ${skew}ms exceeds ${MAX_CLOCK_SKEW_MS}ms; applying anyway (check NTP on both machines)`,
      );
    }

    // Only trust the app's instant while both clocks agree. A label stamped
    // with a skewed `at` would land at the wrong point of the recording, so
    // the bot's own clock is used instead (undefined -> Date.now()).
    const atMs =
      Math.abs(skew) <= MAX_CLOCK_SKEW_MS ? payload.at : undefined;

    if (payload.cmd === 'add') {
      const character = deps.registerDynamicCharacter(
        payload.name,
        payload.color,
      );

      if (!character) {
        log(`add ignored: invalid character name "${payload.name}"`);
        return false;
      }

      log(
        `registered character "${character.name}" (${character.color}); persisted in data/characters.json`,
      );
      return true;
    }

    // `remove` deletes a runtime-created character from the persistent store.
    // Deliberately handled before DM resolution: removing a character is a
    // registry operation, not a speaker switch, so it does not need a DM.
    // It never touches the live label: if the removed character is the one the
    // DM is using, the current label stays until the next switch.
    if (payload.cmd === 'remove') {
      if (DM_ALIASES.has(payload.name.trim().toLocaleLowerCase())) {
        log(
          `remove ignored: "${payload.name}" is a reserved mode, not a character`,
        );
        return false;
      }

      if (!deps.removeDynamicCharacter(payload.name)) {
        log(
          `remove ignored: "${payload.name}" is not a stored runtime character ` +
            '(unknown name, or defined in CHARACTER_DEFINITIONS and therefore not removable)',
        );
        return false;
      }

      log(
        `applied ${payload.id}: removed runtime character "${payload.name}" ` +
          '(the current DM label is unchanged until the next switch)',
      );
      return true;
    }

    const dm = deps.resolveDm(guildId);

    if (!dm.userId) {
      log(
        `command ${payload.id} ignored: no DM configured for guild ${guildId}`,
      );
      return false;
    }

    // `create` is the atomic replacement for `add` + `as`: one webhook post
    // registers the character and switches to it with the same `at`, so a
    // reordered pair can no longer drop the switch. Outside a session it does
    // nothing at all — not even registering — so a stray command cannot pollute
    // the character registry.
    if (payload.cmd === 'create') {
      if (DM_ALIASES.has(payload.name.trim().toLocaleLowerCase())) {
        log(
          `create ignored: "${payload.name}" is a reserved mode; use "as" to switch to it`,
        );
        return false;
      }

      const registered = deps.registerDynamicCharacter(
        payload.name,
        payload.color,
      );

      if (!registered) {
        log(`create ignored: invalid character name "${payload.name}"`);
        return false;
      }

      const created = resolveAsTarget(registered.name, deps);

      if (!created) {
        log(`create ignored: character "${registered.name}" is not available`);
        return false;
      }

      deps.setMode(
        guildId,
        session.channelId,
        dm.userId,
        created.mode,
        created.characterName,
        atMs,
      );

      log(
        `applied ${payload.id}: created "${registered.name}" (${registered.color}) and set DM ${dm.userId} -> ${created.mode}` +
          ` in <#${session.channelId}> (skew ${skew}ms)`,
      );

      return true;
    }

    const target = resolveAsTarget(payload.name, deps);

    if (!target) {
      log(`command ${payload.id} ignored: character "${payload.name}" is not configured`);
      return false;
    }

    deps.setMode(
      guildId,
      session.channelId,
      dm.userId,
      target.mode,
      target.characterName,
      atMs,
    );

    log(
      `applied ${payload.id}: DM ${dm.userId} -> ${target.mode}` +
        (target.characterName ? ` (${target.characterName})` : '') +
        ` in <#${session.channelId}> (skew ${skew}ms)`,
    );

    return true;
  };

  return async (message) => {
    let shouldDelete = false;

    try {
      // Webhooks only: a human (or the bot itself) can never drive the bridge,
      // even if it can write in the private channel.
      if (!message?.webhookId) {
        return;
      }

      if (!message.channelId) {
        return;
      }

      // Resolved per message: `/pair` can provision the channel while the bot
      // is running, and an operator can edit the store file by hand.
      const allowedChannelIds = resolveAllowedChannelIds(
        options.channelId,
        options.getChannelIds?.() ?? [],
      );

      // No channel yet: the listener is registered but dormant. `/pair`
      // creates one and the very next message is accepted.
      if (allowedChannelIds.size === 0 || !allowedChannelIds.has(message.channelId)) {
        return;
      }

      const content = (message.content ?? '').trim();

      // Anything that is not a command payload is left alone: this channel may
      // also carry human chatter that should not be deleted.
      if (!content.startsWith(COMMAND_PREFIX)) {
        return;
      }

      // Past this point the message is a bridge command attempt; clean it up
      // whatever the outcome so the channel never accumulates payloads.
      shouldDelete = true;

      const decoded = decodeCommand(content, options.secret);

      if (!decoded.ok) {
        log(`rejected command: ${decoded.reason}`);
        return;
      }

      const payload = decoded.payload;

      if (seen.has(payload.id)) {
        log(`duplicate command ${payload.id} ignored`);
        return;
      }

      // Remember the id only once the command actually applied. A rejected
      // command (no DM, unknown character, ambiguous session) must remain
      // replayable: the app's retry is the user's only recovery path.
      const applied = await applyCommand(payload, message);

      if (applied) {
        rememberCommand(seen, payload.id);
      }
    } catch (error) {
      log(`unhandled error while processing command: ${describeError(error)}`);
    } finally {
      if (shouldDelete) {
        await deleteQuietly(message);
      }
    }
  };
}

/**
 * Register the bridge on the live client.
 *
 * The listener is ALWAYS registered; whether a message is accepted is decided
 * per message from `CONTROL_CHANNEL_ID` plus the channels `/pair` provisioned
 * in `data/control-channel.json`. That is what makes `/pair` work without a
 * restart. The secret is resolved once here (environment value, else the
 * generated one persisted under `data/`), shared with `/pair`.
 */
export function startControlBridge(client: Client): void {
  const configuredChannelId = Config.CONTROL_CHANNEL_ID;
  const secret = resolveControlSecret();
  const getChannelIds = () => getControlChannelIds();

  const handler = createControlBridgeHandler({
    channelId: configuredChannelId,
    getChannelIds,
    secret,
  });

  client.on(Events.MessageCreate, (message) => {
    // The handler swallows its own errors; the catch is a last-resort guard so a
    // synchronous throw can never surface as an unhandled rejection.
    void handler(message).catch((error) => {
      console.error('[ControlBridge] Unexpected handler failure:', error);
    });
  });

  if (configuredChannelId) {
    console.log(`[ControlBridge] Listening on channel ${configuredChannelId}`);
    return;
  }

  const provisioned = getChannelIds();

  if (provisioned.length > 0) {
    console.log(
      `[ControlBridge] Listening on the /pair channel ${provisioned.join(', ')}`,
    );
    return;
  }

  console.log(
    '[ControlBridge] Listening; no control channel yet (run /pair to create one).',
  );
}
