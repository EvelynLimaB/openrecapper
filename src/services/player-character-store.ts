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
 * The store is keyed by (guildId, userId) only — deliberately not by channel,
 * because the preference follows the player across voice channels.
 *
 * A persisted name that no longer exists in CHARACTER_DEFINITIONS is kept on
 * disk and simply resolves to nothing at lookup time (`getCharacter` returns
 * null), so renaming or removing a character never corrupts the file and the
 * player can pick again.
 */
export interface PlayerCharacterAssignment {
  guildId: string;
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
      ? parsed.assignments.filter(
          (entry) =>
            entry &&
            typeof entry.guildId === 'string' &&
            typeof entry.userId === 'string' &&
            typeof entry.characterName === 'string',
        )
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

/** Return the persisted character name for a player, or null if unset. */
export function getPersistedPlayerCharacter(
  guildId: string,
  userId: string,
): string | null {
  const found = getAll().find(
    (entry) => entry.guildId === guildId && entry.userId === userId,
  );
  return found ? found.characterName : null;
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
 * Set (or clear, when `characterName` is null) a player's persisted
 * character. Idempotent: re-setting the same name only refreshes `updatedAt`
 * if nothing else changed.
 */
export function setPersistedPlayerCharacter(
  guildId: string,
  userId: string,
  characterName: string | null,
): void {
  if (!guildId || !userId) {
    throw new Error(
      'setPersistedPlayerCharacter requires a guild id and a user id',
    );
  }

  withStoreLock(() => {
    const list = getAll();
    const idx = list.findIndex(
      (entry) => entry.guildId === guildId && entry.userId === userId,
    );

    if (characterName === null) {
      if (idx === -1) return;
      list.splice(idx, 1);
      persist();
      return;
    }

    const trimmed = characterName.trim();
    if (!trimmed) {
      if (idx === -1) return;
      list.splice(idx, 1);
      persist();
      return;
    }

    if (idx !== -1) {
      if (list[idx].characterName === trimmed) return;
      list[idx].characterName = trimmed;
      list[idx].updatedAt = new Date().toISOString();
      persist();
      return;
    }

    list.push({
      guildId,
      userId,
      characterName: trimmed,
      updatedAt: new Date().toISOString(),
    });
    persist();
  });
}
