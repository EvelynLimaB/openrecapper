import fs from 'fs';
import path from 'path';
import { Config } from '../config';

/**
 * Persistent registry of characters created at runtime by the control bridge
 * (`add` / `create`).
 *
 * Why: `CharacterModeService` used to keep runtime characters in a process-local
 * `Map`, so every bot restart forgot the impromptu NPCs the GM had added during
 * a session. This store makes them survive restarts.
 *
 * Scope: GLOBAL TO THE PROCESS, not per guild. One bot instance is assumed to
 * serve one campaign (one Discord server), exactly like CHARACTER_DEFINITIONS
 * in `.env`. If the same bot ever runs several unrelated campaigns, characters
 * created in one will be offered in the others — a known limitation, documented
 * rather than half-solved here.
 *
 * Precedence versus the env: a stored entry with the same (case-insensitive)
 * name shadows the `CHARACTER_DEFINITIONS` entry for its colour, because the
 * stored value is the most recent explicit action by the GM. `getCharacters`
 * keeps the env entry's position and name so panel ordering and labels stay
 * stable.
 *
 * File format (`data/characters.json`, override with `CHARACTERS_FILE`):
 *
 *   { "characters": [ { "name": string, "color": "#RRGGBB",
 *                       "createdAt": string } ] }
 *
 * A corrupt file never takes the bot down: it is logged and treated as empty,
 * matching `dm-store` / `player-character-store`.
 */
export interface StoredCharacter {
  name: string;
  color: string;
  createdAt: string;
}

interface CharactersFile {
  characters: StoredCharacter[];
}

const DEFAULT_COLOR = '#95A5A6';

let characters: StoredCharacter[] | null = null;
let storeLocked = false;

export function getCharactersPath(): string {
  return (
    Config.CHARACTERS_FILE ||
    path.join(__dirname, '..', '..', 'data', 'characters.json')
  );
}

function normalizeKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

/** `#RRGGBB` upper-case; anything else falls back to the neutral colour. */
function normalizeColor(color: unknown): string {
  if (typeof color !== 'string') return DEFAULT_COLOR;

  const trimmed = color.trim();
  const withHash = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;

  return /^#[0-9A-Fa-f]{6}$/.test(withHash)
    ? withHash.toUpperCase()
    : DEFAULT_COLOR;
}

function loadCharacters(): StoredCharacter[] {
  const filePath = getCharactersPath();

  if (!fs.existsSync(filePath)) {
    characters = [];
    return characters;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as CharactersFile;
    const entries = Array.isArray(parsed.characters) ? parsed.characters : [];

    // Drop malformed rows and collapse duplicates (a hand-edited file may
    // contain the same name twice); the last row wins, like an update.
    const byKey = new Map<string, StoredCharacter>();

    for (const entry of entries) {
      if (!entry || typeof entry.name !== 'string') continue;

      const name = entry.name.trim();
      if (!name) continue;

      byKey.set(normalizeKey(name), {
        name,
        color: normalizeColor(entry.color),
        createdAt:
          typeof entry.createdAt === 'string' ? entry.createdAt : '',
      });
    }

    characters = Array.from(byKey.values());
  } catch (err) {
    // A corrupt file must not take the bot down: fall back to "no stored
    // characters" and keep the env definitions in play. Logged, never
    // silently swallowed.
    console.error(
      '[CharacterStore] Failed to read characters file, treating as empty:',
      err,
    );
    characters = [];
  }

  return characters;
}

function getAll(): StoredCharacter[] {
  if (characters === null) loadCharacters();
  return characters!;
}

/** Test helper: drop the in-memory cache so the next read hits disk. */
export function resetCharacterCache(): void {
  characters = null;
}

/** A copy of every stored character (safe for callers to mutate). */
export function listStoredCharacters(): StoredCharacter[] {
  return getAll().map((character) => ({ ...character }));
}

function withStoreLock<T>(fn: () => T): T {
  if (storeLocked) {
    throw new Error(
      'Character store is already mutating; retry in a moment',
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
  const filePath = getCharactersPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body: CharactersFile = { characters: getAll() };
  // Write to a sibling temp file and rename over the target: rename is atomic
  // on the same filesystem, so a crash never leaves a half-written JSON file.
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(body, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Add a character, or update the colour of an existing one.
 *
 * Idempotent by case-insensitive name: re-adding the same name never
 * duplicates it, and the original `createdAt` / display casing are kept.
 * Re-adding with the same colour is a no-op (no disk write).
 */
export function addStoredCharacter(
  name: string,
  color: string,
): StoredCharacter {
  const trimmed = typeof name === 'string' ? name.trim() : '';

  if (!trimmed) {
    throw new Error('addStoredCharacter requires a non-empty name');
  }

  const nextColor = normalizeColor(color);

  return withStoreLock(() => {
    const list = getAll();
    const key = normalizeKey(trimmed);
    const existing = list.find(
      (character) => normalizeKey(character.name) === key,
    );

    if (existing) {
      if (existing.color !== nextColor) {
        existing.color = nextColor;
        persist();
      }
      return { ...existing };
    }

    const character: StoredCharacter = {
      name: trimmed,
      color: nextColor,
      createdAt: new Date().toISOString(),
    };

    list.push(character);
    persist();

    return { ...character };
  });
}

/** Remove a stored character by case-insensitive name. True if one existed. */
export function removeStoredCharacter(name: string): boolean {
  const key = normalizeKey(typeof name === 'string' ? name : '');

  if (!key) return false;

  return withStoreLock(() => {
    const list = getAll();
    const idx = list.findIndex(
      (character) => normalizeKey(character.name) === key,
    );

    if (idx === -1) return false;

    list.splice(idx, 1);
    persist();
    return true;
  });
}
