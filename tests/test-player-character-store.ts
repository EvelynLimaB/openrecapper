import fs from 'fs';
import os from 'os';
import path from 'path';

// Isolated store file: never touch ./data during tests.
const dir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'ocr-player-characters-'),
);
const storeFile = path.join(dir, 'player-characters.json');

process.env.PLAYER_CHARACTERS_FILE = storeFile;
process.env.CHARACTER_DM_USER_IDS = 'dm-test';
process.env.CHARACTER_DEFINITIONS =
  'Kasane:E74C3C,Shiki:F1C40F,Conrad:000000,NPC:2ECC71';

const {
  getPersistedPlayerCharacter,
  setPersistedPlayerCharacter,
  resetPlayerCharacterCache,
  loadPlayerCharacters,
} = require('../src/services/player-character-store');

const { CharacterModeService } =
  require('../src/services/character-mode-service');

process.on('exit', () => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Temp dir cleanup is best-effort; never fail the run for it.
  }
});

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

// 1. Round-trip: write, read back from memory and from disk.
setPersistedPlayerCharacter('guild-a', 'user-one', 'Kasane');

assert(
  getPersistedPlayerCharacter('guild-a', 'user-one') === 'Kasane',
  'Persisted character was not returned from the cache.',
);

resetPlayerCharacterCache();

assert(
  getPersistedPlayerCharacter('guild-a', 'user-one') === 'Kasane',
  'Persisted character did not survive a cache reset (disk round-trip).',
);

const onDisk = JSON.parse(fs.readFileSync(storeFile, 'utf8'));

assert(
  Array.isArray(onDisk.assignments) && onDisk.assignments.length === 1,
  'On-disk file has an unexpected shape.',
);

assert(
  onDisk.assignments[0].guildId === 'guild-a' &&
    onDisk.assignments[0].userId === 'user-one' &&
    onDisk.assignments[0].characterName === 'Kasane' &&
    typeof onDisk.assignments[0].updatedAt === 'string',
  'On-disk assignment is missing required fields.',
);

// 2. null removes the assignment.
setPersistedPlayerCharacter('guild-a', 'user-one', null);

assert(
  getPersistedPlayerCharacter('guild-a', 'user-one') === null,
  'Setting null did not remove the assignment.',
);

const afterRemoval = JSON.parse(fs.readFileSync(storeFile, 'utf8'));

assert(
  afterRemoval.assignments.length === 0,
  'Removed assignment is still present on disk.',
);

// 3. Isolation between guilds and between users.
setPersistedPlayerCharacter('guild-a', 'user-one', 'Kasane');
setPersistedPlayerCharacter('guild-b', 'user-one', 'Shiki');
setPersistedPlayerCharacter('guild-a', 'user-two', 'Conrad');

assert(
  getPersistedPlayerCharacter('guild-a', 'user-one') === 'Kasane',
  'Guild-a/user-one assignment leaked.',
);

assert(
  getPersistedPlayerCharacter('guild-b', 'user-one') === 'Shiki',
  'Guild-b/user-one assignment leaked.',
);

assert(
  getPersistedPlayerCharacter('guild-a', 'user-two') === 'Conrad',
  'Guild-a/user-two assignment leaked.',
);

assert(
  getPersistedPlayerCharacter('guild-b', 'user-two') === null,
  'Unknown guild/user pair should be unset.',
);

// 4. Corrupt file: logged, treated as empty, no exception.
fs.writeFileSync(storeFile, '{ this is not json', 'utf8');
resetPlayerCharacterCache();

const loaded = loadPlayerCharacters();

assert(
  Array.isArray(loaded) && loaded.length === 0,
  'Corrupt file should load as an empty list.',
);

assert(
  getPersistedPlayerCharacter('guild-a', 'user-one') === null,
  'Corrupt file should leave lookups unset.',
);

// 5. Atomic writes leave no .tmp file behind.
for (let i = 0; i < 3; i += 1) {
  setPersistedPlayerCharacter('guild-a', 'user-one', 'Kasane');
  setPersistedPlayerCharacter('guild-a', 'user-one', null);
}

const leftovers = fs
  .readdirSync(dir)
  .filter((name) => name.endsWith('.tmp'));

assert(
  leftovers.length === 0,
  `Atomic write left temp file(s) behind: ${leftovers.join(', ')}`,
);

// 6. getPlayerCharacter falls back to the persisted value when the session
//    has no explicit pick.
setPersistedPlayerCharacter('guild-fallback', 'user-one', 'Shiki');

const fallback = CharacterModeService.getPlayerCharacter(
  'guild-fallback',
  'channel-one',
  'user-one',
);

assert(
  fallback && fallback.name === 'Shiki',
  'getPlayerCharacter did not fall back to the persisted assignment.',
);

// 7. A session pick wins over the persisted default.
const sessionPick = CharacterModeService.assignPlayerCharacter(
  'guild-fallback',
  'channel-one',
  'user-one',
  'Kasane',
);

assert(sessionPick.ok === true, 'Session assignment failed.');

// Change the stored default underneath the session; the session must win.
setPersistedPlayerCharacter('guild-fallback', 'user-one', 'Conrad');

const sessionValue = CharacterModeService.getPlayerCharacter(
  'guild-fallback',
  'channel-one',
  'user-one',
);

assert(
  sessionValue && sessionValue.name === 'Kasane',
  'Session pick did not take precedence over the persisted value.',
);

assert(
  getPersistedPlayerCharacter('guild-fallback', 'user-one') === 'Conrad',
  'Persisted default was unexpectedly modified by the lookup.',
);

// 8. assignPlayerCharacter(null) clears session and persisted state.
const cleared = CharacterModeService.assignPlayerCharacter(
  'guild-clear',
  'channel-clear',
  'user-clear',
  'Kasane',
);

assert(cleared.ok === true, 'Assignment before clearing failed.');

assert(
  getPersistedPlayerCharacter('guild-clear', 'user-clear') === 'Kasane',
  'Assignment did not persist.',
);

const clearedResult = CharacterModeService.assignPlayerCharacter(
  'guild-clear',
  'channel-clear',
  'user-clear',
  null,
);

assert(clearedResult.ok === true, 'Clearing failed.');

assert(
  CharacterModeService.getPlayerCharacter(
    'guild-clear',
    'channel-clear',
    'user-clear',
  ) === null,
  'Session assignment survived clearing.',
);

assert(
  getPersistedPlayerCharacter('guild-clear', 'user-clear') === null,
  'Persisted assignment survived clearing.',
);

// 9. Ownership lookup ignores the persisted value: an absent player (with a
//    stored default) must not block the character for someone else.
setPersistedPlayerCharacter('guild-owner', 'absent-user', 'Conrad');

assert(
  CharacterModeService.getPlayerCharacterUserId(
    'guild-owner',
    'channel-owner',
    'Conrad',
  ) === null,
  'Persisted assignment incorrectly reserved a character in this session.',
);

const freePick = CharacterModeService.assignPlayerCharacter(
  'guild-owner',
  'channel-owner',
  'present-user',
  'Conrad',
);

assert(
  freePick.ok === true,
  'A persisted (offline) assignment blocked another player.',
);

resetPlayerCharacterCache();

console.log('All player character store tests passed.');
