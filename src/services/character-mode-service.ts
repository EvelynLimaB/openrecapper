import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
} from 'discord.js';
import { Config } from '../config';
import { getDmUserIdForGuild } from './dm-store';
import {
  getPersistedPlayerCharacter,
  setPersistedPlayerCharacter,
} from './player-character-store';
import {
  addStoredCharacter,
  listStoredCharacters,
  removeStoredCharacter,
} from './character-store';

export type SpeakerMode =
  | 'dm'
  | 'character'
  | 'npc';

export interface CharacterDefinition {
  name: string;
  color: string;
}

export interface SpeakerPresentation {
  label: string;
  color: string;
}

/**
 * One entry of a user's speaking-label timeline.
 *
 * `at` is the absolute wall-clock instant (ms, `Date.now()`-based) at which the
 * label became active. The final transcript uses the last entry whose `at` is
 * not after the utterance start, so a session that switches DM -> NPC -> Kasane
 * gets each utterance labelled with the character active at that instant instead
 * of the single mode left selected when `/stop` ran.
 *
 * `color` follows `SpeakerPresentation.color` (a `#RRGGBB` string); it is kept
 * for parity with the live presentation snapshot and for recovery metadata.
 */
export interface CharacterTimelineEntry {
  at: number;
  label: string;
  color: string;
}

interface SessionMode {
  guildId: string;
  voiceChannelId: string;
  userId: string;
  mode: SpeakerMode;
  characterName: string | null;
}

export type PlayerCharacterAssignmentResult =
  | {
      ok: true;
      character: CharacterDefinition | null;
    }
  | {
      ok: false;
      reason: 'invalid' | 'reserved';
      character: CharacterDefinition | null;
      conflictUserId: string | null;
    };

export type DmResolutionSource = 'guild' | 'env' | 'none';

export interface DmResolution {
  userId: string | null;
  source: DmResolutionSource;
}

const DM_COLOR = '#FFFFFF';
const DEFAULT_COLOR = '#95A5A6';
const NPC_NAME = 'npc';
const PLAYER_NONE_VALUE = 'none';
const MAX_DYNAMIC_NAME_LENGTH = 40;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001F\u007F]/;

// Deterministic fallback colours for characters registered without an explicit
// (or a valid) `#RRGGBB`. Indexing by a name hash keeps the same name the same
// colour across restarts without persisting anything.
const DYNAMIC_COLOR_PALETTE = [
  '#1ABC9C',
  '#9B59B6',
  '#34495E',
  '#16A085',
  '#27AE60',
  '#2980B9',
  '#8E44AD',
  '#2C3E50',
  '#F39C12',
  '#D35400',
  '#C0392B',
  '#BDC3C7',
];

function normalizeCharacterKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function normalizeHexColor(color: string | undefined): string | null {
  if (!color) return null;

  const hex = color.trim().replace(/^#/, '');

  return /^[0-9A-Fa-f]{6}$/.test(hex) ? `#${hex.toUpperCase()}` : null;
}

function defaultDynamicColor(name: string): string {
  let hash = 0;

  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 31 + name.charCodeAt(index)) >>> 0;
  }

  return DYNAMIC_COLOR_PALETTE[hash % DYNAMIC_COLOR_PALETTE.length];
}

const BUTTON_PREFIX = 'ocr:character-mode:';
const MAX_CUSTOM_ID_LENGTH = 100;
const MAX_SELECT_OPTIONS = 25;

export class CharacterModeService {
  private static modes = new Map<string, SessionMode>();
  private static playerCharacters = new Map<string, string>();
  /**
   * Campaign driving the current recording, per (guild, voice channel).
   *
   * The campaign is derived from the call name by the worker at session start
   * (`campaignFromCallName`). Player-character preferences are persisted per
   * campaign, so the same player can use a different character in each one.
   * Absent here means "unknown": lookups then fall back to the legacy ''
   * campaign, which is exactly the pre-campaign behaviour.
   */
  private static sessionCampaigns = new Map<string, string>();
  /**
   * Per (guild, voice channel, user) label history for the current recording
   * session. Kept separate from `modes` so the current-mode snapshot that drives
   * the live panels keeps working unchanged.
   */
  private static timelines = new Map<string, CharacterTimelineEntry[]>();

  /**
   * DM resolution is per-guild: a guild's `/dm set` value wins, otherwise the
   * global CHARACTER_DM_USER_IDS env list is used as the fallback.
   *
   * Every method here that takes an optional `guildId` MUST be called with one
   * whenever the caller knows the guild (live transcription, panel buttons).
   * When `guildId` is omitted the global env-only behaviour is kept, which is
   * the documented fallback for call sites without guild context.
   */
  static resolveDm(guildId?: string): DmResolution {
    if (guildId) {
      const guildDmUserId = getDmUserIdForGuild(guildId);
      if (guildDmUserId) {
        return { userId: guildDmUserId, source: 'guild' };
      }
    }

    const envUserId = Config.CHARACTER_DM_USER_IDS[0] ?? null;
    return envUserId
      ? { userId: envUserId, source: 'env' }
      : { userId: null, source: 'none' };
  }

  static isEnabled(guildId?: string): boolean {
    if (guildId && getDmUserIdForGuild(guildId)) return true;
    return Config.CHARACTER_DM_USER_IDS.length > 0;
  }

  static getDmUserIds(guildId?: string): string[] {
    if (guildId) {
      const guildDmUserId = getDmUserIdForGuild(guildId);
      if (guildDmUserId) return [guildDmUserId];
    }
    // No per-guild DM (or no guild context): keep the historical env list.
    return [...Config.CHARACTER_DM_USER_IDS];
  }

  static getEnvDmUserIds(): string[] {
    return [...Config.CHARACTER_DM_USER_IDS];
  }

  /**
   * Configured characters plus persisted runtime ones, de-duplicated by
   * lower-cased name.
   *
   * A stored character with the same name as a configured one shadows its
   * COLOUR (the most recent explicit action by the GM), while the configured
   * entry keeps its position and display name so panel ordering and labels stay
   * stable. Stored characters absent from the env are appended.
   */
  static getCharacters(): CharacterDefinition[] {
    const characters: CharacterDefinition[] = [];
    const seen = new Set<string>();
    const storedByKey = new Map<string, CharacterDefinition>();

    for (const stored of listStoredCharacters()) {
      storedByKey.set(normalizeCharacterKey(stored.name), {
        name: stored.name,
        color: stored.color,
      });
    }

    for (const configured of Config.CHARACTER_DEFINITIONS) {
      const key = normalizeCharacterKey(configured.name);
      const stored = storedByKey.get(key);

      characters.push({
        name: configured.name,
        color: stored?.color ?? configured.color,
      });
      seen.add(key);
    }

    for (const [key, stored] of storedByKey) {
      if (!seen.has(key)) {
        characters.push({ ...stored });
      }
    }

    return characters;
  }

  static getPlayerCharacters(): CharacterDefinition[] {
    return this.getCharacters().filter(
      (character) =>
        character.name.trim().toLocaleLowerCase() !== NPC_NAME,
    );
  }

  /**
   * Case-insensitive lookup. The env list and the persisted runtime store are
   * both consulted; a stored entry with the same name supplies the colour (same
   * rule as `getCharacters`), while the configured display name is kept.
   *
   * The public signature is unchanged so every existing caller keeps working.
   */
  static getCharacter(name: string): CharacterDefinition | null {
    const normalized = normalizeCharacterKey(name);
    const configured = Config.CHARACTER_DEFINITIONS.find(
      (character) =>
        normalizeCharacterKey(character.name) === normalized,
    );
    const stored = listStoredCharacters().find(
      (character) =>
        normalizeCharacterKey(character.name) === normalized,
    );

    if (configured) {
      return {
        name: configured.name,
        color: stored?.color ?? configured.color,
      };
    }

    return stored ? { name: stored.name, color: stored.color } : null;
  }

  /**
   * Register (or update) a runtime character, used by the control bridge.
   *
   * - name: trimmed, 1..40 characters, no control characters.
   * - color: `#RRGGBB` (the `#` is optional); anything else falls back to the
   *   current stored colour, then the env colour, then a deterministic palette
   *   colour.
   * - idempotent: the same name updates the colour instead of duplicating.
   *
   * The character is written to `data/characters.json` (via `character-store`),
   * so it survives restarts and is NOT dropped by `clearSession`. Returns the
   * stored character, or null when the name is invalid.
   */
  static registerDynamicCharacter(
    name: string,
    color?: string,
  ): CharacterDefinition | null {
    const trimmed = typeof name === 'string' ? name.trim() : '';

    if (
      !trimmed ||
      trimmed.length > MAX_DYNAMIC_NAME_LENGTH ||
      CONTROL_CHARACTER_PATTERN.test(trimmed)
    ) {
      return null;
    }

    const key = normalizeCharacterKey(trimmed);
    const stored = listStoredCharacters().find(
      (character) => normalizeCharacterKey(character.name) === key,
    );
    const configured = Config.CHARACTER_DEFINITIONS.find(
      (character) => normalizeCharacterKey(character.name) === key,
    );
    const resolvedColor =
      normalizeHexColor(color) ??
      stored?.color ??
      configured?.color ??
      defaultDynamicColor(key);

    const persisted = addStoredCharacter(trimmed, resolvedColor);

    return { name: persisted.name, color: persisted.color };
  }

  /**
   * Remove a runtime character from the persistent store.
   *
   * Returns false when the name is unknown OR only exists in
   * CHARACTER_DEFINITIONS: env-defined characters are configuration and are
   * never deleted from disk. Persisted characters are not session state, so
   * this is the only way to drop one.
   */
  static removeDynamicCharacter(name: string): boolean {
    return removeStoredCharacter(name);
  }

  /** Runtime characters currently stored (a copy; safe to mutate). */
  static getDynamicCharacters(): CharacterDefinition[] {
    return listStoredCharacters().map((character) => ({
      name: character.name,
      color: character.color,
    }));
  }

  /**
   * True when `userId` is the DM for `guildId`.
   *
   * Callers that know the guild must pass it; omitting it falls back to the
   * global env list only (no per-guild override can be applied without a guild).
   */
  static isDmUser(userId: string, guildId?: string): boolean {
    if (guildId) {
      const guildDmUserId = getDmUserIdForGuild(guildId);
      if (guildDmUserId) return guildDmUserId === userId;
    }
    return Config.CHARACTER_DM_USER_IDS.includes(userId);
  }

  private static sessionKey(
    guildId: string,
    voiceChannelId: string,
    userId: string,
  ): string {
    return `${guildId}:${voiceChannelId}:${userId}`;
  }

  private static sessionPrefix(
    guildId: string,
    voiceChannelId: string,
  ): string {
    return `${guildId}:${voiceChannelId}:`;
  }

  /** Session-scoped (guild, channel) key used for the campaign map. */
  private static campaignKey(
    guildId: string,
    voiceChannelId: string,
  ): string {
    return `${guildId}:${voiceChannelId}`;
  }

  /**
   * Record the campaign of the recording in progress for a voice channel.
   *
   * Called by the worker once the call name is known. An empty campaign is
   * stored as '' (the legacy bucket) rather than ignored, so a nameless call
   * keeps the historical single-bucket behaviour.
   */
  static setSessionCampaign(
    guildId: string,
    voiceChannelId: string,
    campaign: string,
  ): void {
    const trimmed = typeof campaign === 'string' ? campaign.trim() : '';
    this.sessionCampaigns.set(
      this.campaignKey(guildId, voiceChannelId),
      trimmed,
    );
  }

  /** Campaign of the recording in progress, or null when unknown. */
  static getSessionCampaign(
    guildId: string,
    voiceChannelId: string,
  ): string | null {
    return (
      this.sessionCampaigns.get(
        this.campaignKey(guildId, voiceChannelId),
      ) ?? null
    );
  }

  /** Campaign used for persisted lookups; unknown sessions use the legacy ''. */
  private static persistedCampaign(
    guildId: string,
    voiceChannelId: string,
  ): string {
    return this.getSessionCampaign(guildId, voiceChannelId) ?? '';
  }

  static getMode(
    guildId: string,
    voiceChannelId: string,
    userId: string,
  ): SessionMode {
    return (
      this.modes.get(
        this.sessionKey(guildId, voiceChannelId, userId),
      ) ?? {
        guildId,
        voiceChannelId,
        userId,
        mode: 'dm',
        characterName: null,
      }
    );
  }

  /**
   * Apply a speaker mode and (for the DM) append it to the label timeline.
   *
   * `atMs` is the instant the change happened on the caller's clock. The
   * signed control bridge passes the app's key-press timestamp so network and
   * gateway latency never move the label boundary. Omitted (or invalid) means
   * "now": `appendTimeline` then stamps `Date.now()`.
   */
  static setMode(
    guildId: string,
    voiceChannelId: string,
    userId: string,
    mode: SpeakerMode,
    characterName: string | null,
    atMs?: number,
  ): SessionMode {
    const next: SessionMode = {
      guildId,
      voiceChannelId,
      userId,
      mode,
      characterName: characterName?.trim() || null,
    };

    this.modes.set(
      this.sessionKey(guildId, voiceChannelId, userId),
      next,
    );

    // Record the label timeline used by the final transcript. Only the DM
    // changes meaning through `setMode`: `getPresentation` consults the stored
    // mode exclusively for DM users, so recording a player's button press here
    // would attach a label that the live transcript never showed.
    if (this.isDmUser(userId, guildId)) {
      const presentation = this.presentationForMode(
        next.mode,
        next.characterName,
      ) ?? { label: 'DM / Narrador', color: DM_COLOR };

      this.appendTimeline(
        guildId,
        voiceChannelId,
        userId,
        presentation,
        atMs,
      );
    }

    return { ...next };
  }

  /**
   * Record the label the DM starts a session with.
   *
   * `setMode` only appends when a mode *changes*, so a session that begins in
   * the default `dm` mode had no entry at all and utterances recorded before
   * the first switch fell back to the final transcript label (the mode active
   * when `/stop` ran). Seeding the timeline at the session start fixes that.
   *
   * - Only the DM manages labels; other users are ignored.
   * - Idempotent: an existing timeline for the session key is never touched, so
   *   calling it again (or after the DM already pressed a button) is a no-op.
   * - `at` is used verbatim (the caller passes the recording's `startedAt`) so
   *   the seed and the utterance timestamps share one clock.
   */
  static seedTimeline(
    guildId: string,
    voiceChannelId: string,
    userId: string,
    at: number,
  ): void {
    if (!this.isDmUser(userId, guildId)) {
      return;
    }

    const key = this.sessionKey(
      guildId,
      voiceChannelId,
      userId,
    );

    if ((this.timelines.get(key)?.length ?? 0) > 0) {
      return;
    }

    const mode = this.getMode(guildId, voiceChannelId, userId);
    const presentation = this.presentationForMode(
      mode.mode,
      mode.characterName,
    ) ?? { label: 'DM / Narrador', color: DM_COLOR };

    this.timelines.set(key, [
      { at, label: presentation.label, color: presentation.color },
    ]);
  }

  /**
   * Presentation a mode would produce, without needing a Discord username.
   *
   * Mirrors the DM branch of `getPresentation`. Returns null when the mode
   * points at an unconfigured character; `getPresentation` and `setMode` keep
   * their documented DM fallback in that case.
   */
  private static presentationForMode(
    mode: SpeakerMode,
    characterName: string | null,
  ): SpeakerPresentation | null {
    if (mode === 'character' && characterName) {
      const character = this.getCharacter(characterName);

      if (character) {
        return {
          label: character.name,
          color: character.color,
        };
      }
    }

    if (mode === 'npc') {
      const npc = this.getCharacter('NPC');

      if (npc) {
        return {
          label: npc.name,
          color: npc.color,
        };
      }
    }

    if (mode === 'dm') {
      return {
        label: 'DM / Narrador',
        color: DM_COLOR,
      };
    }

    return null;
  }

  /**
   * Append a timeline entry, skipping consecutive duplicate labels.
   *
   * `atMs` is used verbatim when it is a usable epoch-ms instant; otherwise the
   * bot's clock (`Date.now()`) stamps the entry. A caller whose clock is far
   * from the bot's must pass nothing (see the control bridge's skew check), so
   * a skewed label cannot land at the wrong point of the recording.
   */
  private static appendTimeline(
    guildId: string,
    voiceChannelId: string,
    userId: string,
    presentation: SpeakerPresentation,
    atMs?: number,
  ): void {
    const key = this.sessionKey(
      guildId,
      voiceChannelId,
      userId,
    );
    const entries = this.timelines.get(key) ?? [];
    const last = entries[entries.length - 1];

    // A re-press of the already active mode must not create a redundant entry;
    // it would otherwise grow without bound during a long session.
    if (
      last &&
      last.label === presentation.label &&
      last.color === presentation.color
    ) {
      return;
    }

    entries.push({
      at:
        typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0
          ? atMs
          : Date.now(),
      label: presentation.label,
      color: presentation.color,
    });
    this.timelines.set(key, entries);
  }

  /**
   * Ordered per-user copy of the session's label timeline.
   *
   * Returns a fresh map with fresh entries so callers can hold it across
   * `close()`/`clearSession()` (which drop the live state). Users who never
   * changed mode have no key here; transcription then falls back to the
   * Discord display name.
   */
  static getTimelineSnapshot(
    guildId: string,
    voiceChannelId: string,
  ): Map<string, CharacterTimelineEntry[]> {
    const prefix = this.sessionPrefix(
      guildId,
      voiceChannelId,
    );
    const snapshot = new Map<string, CharacterTimelineEntry[]>();

    for (const [key, entries] of this.timelines) {
      if (!key.startsWith(prefix)) {
        continue;
      }

      snapshot.set(
        key.slice(prefix.length),
        entries
          .map((entry) => ({ ...entry }))
          .sort((a, b) => a.at - b.at),
      );
    }

    return snapshot;
  }

  /**
   * Two layers of player→character assignment, with different semantics:
   *
   *   - persisted (`player-character-store`): the player's default for the
   *     campaign of the recording in progress, remembered across recordings
   *     and voice channels. No ownership semantics.
   *   - session (`this.playerCharacters`, keyed by guild:channel:user): an
   *     explicit pick for the recording in progress. This layer is what
   *     reserves a character, so `getPlayerCharacterUserId` (used to stop two
   *     players speaking as the same character) reads ONLY this map. A player
   *     who is absent — or merely has a stored default — never blocks a
   *     character for someone else.
   *
   * Lookup prefers the session pick and falls back to the stored default of
   * the session's campaign.
   */
  static getPlayerCharacter(
    guildId: string,
    voiceChannelId: string,
    userId: string,
  ): CharacterDefinition | null {
    const assignedName =
      this.playerCharacters.get(
        this.sessionKey(guildId, voiceChannelId, userId),
      ) ??
      getPersistedPlayerCharacter(
        guildId,
        this.persistedCampaign(guildId, voiceChannelId),
        userId,
      );

    if (!assignedName) {
      return null;
    }

    // A stored name that no longer exists in CHARACTER_DEFINITIONS resolves
    // to null here; callers fall back to the Discord display name.
    return this.getCharacter(assignedName);
  }

  /**
   * Session-only ownership lookup. Deliberately ignores the persisted default:
   * a player absent from this recording must not reserve a character.
   */
  static getPlayerCharacterUserId(
    guildId: string,
    voiceChannelId: string,
    characterName: string,
  ): string | null {
    const normalized = characterName.trim().toLocaleLowerCase();
    const prefix = this.sessionPrefix(guildId, voiceChannelId);

    for (const [key, assignedName] of this.playerCharacters) {
      if (!key.startsWith(prefix)) {
        continue;
      }

      if (
        assignedName.trim().toLocaleLowerCase() === normalized
      ) {
        return key.slice(prefix.length);
      }
    }

    return null;
  }

  static getAvailablePlayerCharacters(
    guildId: string,
    voiceChannelId: string,
    userId: string,
  ): CharacterDefinition[] {
    return this.getPlayerCharacters().filter((character) => {
      const owner = this.getPlayerCharacterUserId(
        guildId,
        voiceChannelId,
        character.name,
      );

      return !owner || owner === userId;
    });
  }

  /**
   * Assign (or clear, with `null`) a player's character for the running
   * session AND as their persisted default for the session's campaign. The
   * session value wins while the recording lives; the persisted value is what
   * the player gets back on the next recording of that campaign if they do not
   * pick again.
   */
  static assignPlayerCharacter(
    guildId: string,
    voiceChannelId: string,
    userId: string,
    characterName: string | null,
  ): PlayerCharacterAssignmentResult {
    const key = this.sessionKey(
      guildId,
      voiceChannelId,
      userId,
    );
    const campaign = this.persistedCampaign(
      guildId,
      voiceChannelId,
    );

    const clearBoth = (): PlayerCharacterAssignmentResult => {
      this.playerCharacters.delete(key);
      setPersistedPlayerCharacter(guildId, campaign, userId, null);

      return {
        ok: true,
        character: null,
      };
    };

    if (characterName === null) {
      return clearBoth();
    }

    const trimmed = characterName.trim();

    if (
      !trimmed ||
      trimmed.toLocaleLowerCase() === PLAYER_NONE_VALUE
    ) {
      return clearBoth();
    }

    const character = this.getCharacter(trimmed);

    if (
      !character ||
      character.name.trim().toLocaleLowerCase() === NPC_NAME
    ) {
      return {
        ok: false,
        reason: 'invalid',
        character: null,
        conflictUserId: null,
      };
    }

    const owner = this.getPlayerCharacterUserId(
      guildId,
      voiceChannelId,
      character.name,
    );

    if (owner && owner !== userId) {
      return {
        ok: false,
        reason: 'reserved',
        character,
        conflictUserId: owner,
      };
    }

    this.playerCharacters.set(key, character.name);
    setPersistedPlayerCharacter(
      guildId,
      campaign,
      userId,
      character.name,
    );

    return {
      ok: true,
      character,
    };
  }

  static clearSession(
    guildId: string,
    voiceChannelId: string,
  ): void {
    const prefix = this.sessionPrefix(
      guildId,
      voiceChannelId,
    );

    for (const key of this.modes.keys()) {
      if (key.startsWith(prefix)) {
        this.modes.delete(key);
      }
    }

    for (const key of this.playerCharacters.keys()) {
      if (key.startsWith(prefix)) {
        this.playerCharacters.delete(key);
      }
    }

    // The timeline is session-scoped state, cleared at the same point the
    // modes are dropped (LiveTranscriptionService.close()).
    for (const key of this.timelines.keys()) {
      if (key.startsWith(prefix)) {
        this.timelines.delete(key);
      }
    }

    // The campaign belongs to this recording too: the next /record derives it
    // again, and a session without one must not inherit a stale campaign.
    this.sessionCampaigns.delete(
      this.campaignKey(guildId, voiceChannelId),
    );
  }

  static buildPresentationMap(
    guildId: string,
    voiceChannelId: string,
    users: Map<string, string>,
  ): Map<string, SpeakerPresentation> {
    const presentations = new Map<string, SpeakerPresentation>();

    for (const [userId, username] of users) {
      presentations.set(
        userId,
        this.getPresentation(
          guildId,
          voiceChannelId,
          userId,
          username,
        ),
      );
    }

    return presentations;
  }

  static getPresentation(
    guildId: string,
    voiceChannelId: string,
    userId: string,
    username: string,
  ): SpeakerPresentation {
    if (this.isDmUser(userId, guildId)) {
      const mode = this.getMode(
        guildId,
        voiceChannelId,
        userId,
      );

      return (
        this.presentationForMode(
          mode.mode,
          mode.characterName,
        ) ?? {
          label: 'DM / Narrador',
          color: DM_COLOR,
        }
      );
    }

    const playerCharacter = this.getPlayerCharacter(
      guildId,
      voiceChannelId,
      userId,
    );

    if (playerCharacter) {
      return {
        label: playerCharacter.name,
        color: playerCharacter.color,
      };
    }

    return {
      label: username,
      color: DEFAULT_COLOR,
    };
  }

  static isModeButton(customId: string): boolean {
    return customId.startsWith(BUTTON_PREFIX);
  }

  static isCharacterModeComponent(customId: string): boolean {
    return this.isModeButton(customId);
  }

  private static actionFromComponent(
    customId: string,
  ): string | null {
    if (!this.isModeButton(customId)) {
      return null;
    }

    const parts = customId
      .slice(BUTTON_PREFIX.length)
      .split(':');

    if (parts.length < 3) {
      return null;
    }

    return parts.slice(2).join(':');
  }

  static isChooseCharacterButton(customId: string): boolean {
    return this.actionFromComponent(customId) === 'choose';
  }

  static isCharacterSelectionMenu(customId: string): boolean {
    return (
      this.actionFromComponent(customId) ===
      'select-character'
    );
  }

  static voiceChannelIdFromButton(
    customId: string,
  ): string | null {
    if (!this.isModeButton(customId)) {
      return null;
    }

    const parts = customId
      .slice(BUTTON_PREFIX.length)
      .split(':');

    return parts[0] || null;
  }

  static sessionTokenFromButton(
    customId: string,
  ): string | null {
    if (!this.isModeButton(customId)) {
      return null;
    }

    const parts = customId
      .slice(BUTTON_PREFIX.length)
      .split(':');

    return parts[1] || null;
  }

  static modeFromButton(
    customId: string,
  ): {
    mode: SpeakerMode;
    characterName: string | null;
  } | null {
    if (!this.isModeButton(customId)) {
      return null;
    }

    const action = this.actionFromComponent(customId);

    if (action === 'dm') {
      return {
        mode: 'dm',
        characterName: null,
      };
    }

    if (action === 'npc') {
      return {
        mode: 'npc',
        characterName: 'NPC',
      };
    }

    if (!action?.startsWith('char:')) {
      return null;
    }

    try {
      return {
        mode: 'character',
        characterName: decodeURIComponent(
          action.slice('char:'.length),
        ),
      };
    } catch {
      return null;
    }
  }

  static buildButtonCustomId(
    voiceChannelId: string,
    sessionToken: string,
    action: string,
  ): string {
    const customId =
      `${BUTTON_PREFIX}${voiceChannelId}:${sessionToken}:${action}`;

    if (customId.length > MAX_CUSTOM_ID_LENGTH) {
      throw new Error(
        `Character mode custom ID is too long: ${customId.length}`,
      );
    }

    return customId;
  }

  static buildPanelContent(
    guildId: string,
    voiceChannelId: string,
    userId: string,
  ): string {
    const mode = this.getMode(
      guildId,
      voiceChannelId,
      userId,
    );

    let active = 'DM / Narrador';

    if (
      mode.mode === 'character' &&
      mode.characterName
    ) {
      active =
        this.getCharacter(mode.characterName)?.name ??
        'DM / Narrador';
    } else if (mode.mode === 'npc') {
      active = 'NPC';
    }

    // Always show the DM resolved for this guild (per-guild override > env).
    // `userId` is only used when no DM resolves at all, so the panel never
    // displays a stale DM after `/dm set` or `/dm clear`.
    const dmUserId = this.getDmUserIds(guildId)[0] ?? userId;

    return [
      'Controles da transcrição ao vivo',
      `Modo atual da DM <@${dmUserId}>: **${active}**`,
      'Jogadores podem usar **Escolher meu personagem** para definir seu personagem nesta campanha.',
      'A mudança vale para as próximas falas reconhecidas.',
    ].join('\n');
  }

  /**
   * The panel now exposes a single control to players: "Escolher meu
   * personagem", which opens the per-player select menu.
   *
   * The DM switches character from the signed bridge app, so the old
   * `DM / Narrador`, `NPC` and per-character buttons are no longer emitted.
   * Their parsing helpers (`isModeButton`, `modeFromButton`,
   * `voiceChannelIdFromButton`, `sessionTokenFromButton`) and the
   * `LiveTranscriptionService` mode-button handler are intentionally kept: a
   * panel posted before this change keeps working for the rest of its session.
   */
  static buildPanelComponents(
    voiceChannelId: string,
    sessionToken: string,
  ): ActionRowBuilder<ButtonBuilder>[] {
    return [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(
            this.buildButtonCustomId(
              voiceChannelId,
              sessionToken,
              'choose',
            ),
          )
          .setLabel('Escolher meu personagem')
          .setStyle(ButtonStyle.Secondary),
      ),
    ];
  }

  static buildPlayerSelectionComponents(
    guildId: string,
    voiceChannelId: string,
    sessionToken: string,
    userId: string,
  ): ActionRowBuilder<StringSelectMenuBuilder>[] {
    const current = this.getPlayerCharacter(
      guildId,
      voiceChannelId,
      userId,
    );

    const availableCharacters =
      this.getAvailablePlayerCharacters(
        guildId,
        voiceChannelId,
        userId,
      );

    const orderedCharacters = current
      ? [
          current,
          ...availableCharacters.filter(
            (character) =>
              character.name.toLocaleLowerCase() !==
              current.name.toLocaleLowerCase(),
          ),
        ]
      : availableCharacters;

    const options = orderedCharacters
      .slice(0, MAX_SELECT_OPTIONS - 1)
      .map((character) => ({
        label: character.name.slice(0, 100),
        value: encodeURIComponent(character.name),
        description: 'Selecionar este personagem',
        default:
          current?.name.toLocaleLowerCase() ===
          character.name.toLocaleLowerCase(),
      }));

    options.push({
      label: 'Sem personagem',
      value: PLAYER_NONE_VALUE,
      description: 'Voltar a exibir seu nome do Discord',
      default: !current,
    });

    const menu = new StringSelectMenuBuilder()
      .setCustomId(
        this.buildButtonCustomId(
          voiceChannelId,
          sessionToken,
          'select-character',
        ),
      )
      .setPlaceholder(
        current
          ? `Atual: ${current.name}`
          : 'Selecione seu personagem',
      )
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(options);

    return [
      new ActionRowBuilder<StringSelectMenuBuilder>()
        .addComponents(menu),
    ];
  }
}
