import fs from 'fs';
import path from 'path';
import { Config } from '../config';

/**
 * Persisted player → character preference, independent of any single
 * recording session.
 *
 * Why: `CharacterModeService.playerCharacters` is session state keyed by
 * `guild:channel:user` and is dropped by `clearSession()`. Without this store
 * every player had to re-pick their character at the start of each recording.
 *
 * Semantics (see CharacterModeService for the full picture):
 *   - persisted assignment = the player's default / usual character
 *   - session assignment   = an explicit pick for THIS recording, and it is
 *                            the value that reserves ownership so two players
 *                            cannot speak as the same character at once
 *
 * The store is keyed by (guildId, campaign, userId) — deliberately not by
 * channel, because the preference follows the player across voice channels,
 * while still letting the same player play a different character per campaign
 * (e.g. "Rosas" vs "CADS").
 *
 * Migration: entries written before campaigns existed have no `campaign`
 * field; they are read as `campaign: ''`, and any campaign lookup that finds
 * no entry of its own falls back to that legacy entry. Writes always carry a
 * campaign and only replace the matching (guildId, campaign, userId) entry, so
 * a write in a real campaign never erases the legacy one.
 *
 * A persisted name that no longer exists in CHARACTER_DEFINITIONS is kept on
 * disk and simply resolves to nothing at lookup time (`getCharacter` returns
 * null), so renaming or removing a character never corrupts the file and the
 * player can pick again.
 */
export interface PlayerCharacterAssignment {
  guildId: string;
  /** Campaign the preference belongs to; '' for legacy (pre-campaign) entries. */
  campaign: string;
  userId: string;
  characterName: string;
  updatedAt: string;
}

interface PlayerCharactersFile {
  assignments: PlayerCharacterAssignment[];
}

let assignments: PlayerCharacterAssignment[] | null = null;
let storeLocked = false;

export function getPlayerCharactersPath(): string {
  return (
    Config.PLAYER_CHARACTERS_FILE ||
    path.join(
      __dirname,
      '..',
      '..',
      'data',
      'player-characters.json',
    )
  );
}

export function loadPlayerCharacters(): PlayerCharacterAssignment[] {
  const filePath = getPlayerCharactersPath();
  if (!fs.existsSync(filePath)) {
    assignments = [];
    return assignments;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as PlayerCharactersFile;
    assignments = Array.isArray(parsed.assignments)
      ? parsed.assignments
          .filter(
            (entry) =>
              entry &&
              typeof entry.guildId === 'string' &&
              typeof entry.userId === 'string' &&
              typeof entry.characterName === 'string',
          )
          .map((entry) => ({
            ...entry,
            // Legacy entries have no campaign: they belong to the '' campaign.
            campaign:
              typeof entry.campaign === 'string' ? entry.campaign : '',
          }))
      : [];
  } catch (err) {
    // A corrupt file must not take the bot down: fall back to "no persisted
    // preferences" and let players pick again. Logged, never swallowed.
    console.error(
      '[PlayerCharacterStore] Failed to read assignments file, treating as empty:',
      err,
    );
    assignments = [];
  }
  return assignments;
}

function getAll(): PlayerCharacterAssignment[] {
  if (assignments === null) loadPlayerCharacters();
  return assignments!;
}

/** Test helper: drop the in-memory cache so the next read hits disk. */
export function resetPlayerCharacterCache(): void {
  assignments = null;
}

/**
 * Return the persisted character name for a player in a campaign, or null.
 *
 * Looks for the exact (guildId, campaign, userId) entry first and, when that
 * is missing, falls back to the legacy `campaign: ''` entry written before
 * campaigns existed. A campaign other than '' therefore inherits the player's
 * old default until they pick a character in that campaign.
 *
 * An entry with `characterName: ''` is a TOMBSTONE: the player explicitly chose
 * "no character" for that campaign. It resolves to null and — unlike a missing
 * entry — does NOT fall back to the legacy `campaign: ''` entry, otherwise the
 * cleared character would resurrect on the next lookup.
 */
export function getPersistedPlayerCharacter(
  guildId: string,
  campaign: string,
  userId: string,
): string | null {
  const campaignName = typeof campaign === 'string' ? campaign : '';
  const list = getAll();

  const exact = list.find(
    (entry) =>
      entry.guildId === guildId &&
      (entry.campaign ?? '') === campaignName &&
      entry.userId === userId,
  );

  if (exact) {
    return exact.characterName === '' ? null : exact.characterName;
  }

  if (campaignName !== '') {
    const legacy = list.find(
      (entry) =>
        entry.guildId === guildId &&
        (entry.campaign ?? '') === '' &&
        entry.userId === userId,
    );

    if (legacy) {
      return legacy.characterName === '' ? null : legacy.characterName;
    }
  }

  return null;
}

function withStoreLock<T>(fn: () => T): T {
  if (storeLocked) {
    throw new Error(
      'Player character store is already mutating; retry in a moment',
    );
  }
  storeLocked = true;
  try {
    return fn();
  } finally {
    storeLocked = false;
  }
}

function persist(): void {
  const filePath = getPlayerCharactersPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body: PlayerCharactersFile = {
    assignments: getAll(),
  };
  // Write to a sibling temp file and rename over the target: rename is atomic
  // on the same filesystem, so a crash never leaves a half-written JSON file.
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(body, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Set (or clear, when `characterName` is null or blank) a player's persisted
 * character for a campaign.
 *
 * Clearing writes a TOMBSTONE (`characterName: ''`) instead of removing the
 * entry: removing it would make `getPersistedPlayerCharacter` fall back to the
 * legacy `campaign: ''` entry and resurrect the character the player just
 * cleared. Setting a real name overwrites the tombstone in place.
 *
 * Idempotent: re-setting the same value leaves `updatedAt` untouched.
 *
 * Only the (guildId, campaign, userId) entry is touched: a write in a real
 * campaign never rewrites or removes the legacy `campaign: ''` entry, and
 * vice versa.
 */
export function setPersistedPlayerCharacter(
  guildId: string,
  campaign: string,
  userId: string,
  characterName: string | null,
): void {
  if (!guildId || !userId) {
    throw new Error(
      'setPersistedPlayerCharacter requires a guild id and a user id',
    );
  }

  const campaignName = typeof campaign === 'string' ? campaign : '';
  const trimmed =
    typeof characterName === 'string' ? characterName.trim() : '';
  const storedName = trimmed;

  withStoreLock(() => {
    const list = getAll();
    const idx = list.findIndex(
      (entry) =>
        entry.guildId === guildId &&
        (entry.campaign ?? '') === campaignName &&
        entry.userId === userId,
    );

    if (idx !== -1) {
      if (list[idx].characterName === storedName) return;
      list[idx].characterName = storedName;
      list[idx].updatedAt = new Date().toISOString();
      persist();
      return;
    }

    list.push({
      guildId,
      campaign: campaignName,
      userId,
      characterName: storedName,
      updatedAt: new Date().toISOString(),
    });
    persist();
  });
}
