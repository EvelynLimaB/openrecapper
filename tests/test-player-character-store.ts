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

const {
  campaignFromCallName,
  meetingFolderFromCallName,
} = require('../src/services/call-naming');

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

// 0. Campaign derivation from the call name (see /record -> adHocCallName).
assert(
  campaignFromCallName('Rosas 2026-12-01') === 'Rosas',
  'campaignFromCallName did not strip the trailing ISO date.',
);

assert(
  campaignFromCallName('Rosas') === 'Rosas',
  'campaignFromCallName changed a name without a date.',
);

assert(
  campaignFromCallName('') === '',
  'campaignFromCallName should return an empty string for empty input.',
);

assert(
  campaignFromCallName('  CADS 2026-12-01 ') === 'CADS',
  'campaignFromCallName did not trim surrounding whitespace.',
);

// A bare date has no `\s+` before the suffix, so it is left untouched (same
// rule as meetingFolderFromCallName).
assert(
  campaignFromCallName('2026-12-01') === '2026-12-01',
  'campaignFromCallName changed a date-only name.',
);

// The refactor must not change the slug produced for meeting folders.
assert(
  meetingFolderFromCallName('Rosas 2026-12-01') === 'Rosas',
  'meetingFolderFromCallName changed its output after the refactor.',
);

// 1. Round-trip: write, read back from memory and from disk.
setPersistedPlayerCharacter('guild-a', '', 'user-one', 'Kasane');

assert(
  getPersistedPlayerCharacter('guild-a', '', 'user-one') === 'Kasane',
  'Persisted character was not returned from the cache.',
);

resetPlayerCharacterCache();

assert(
  getPersistedPlayerCharacter('guild-a', '', 'user-one') === 'Kasane',
  'Persisted character did not survive a cache reset (disk round-trip).',
);

const onDisk = JSON.parse(fs.readFileSync(storeFile, 'utf8'));

assert(
  Array.isArray(onDisk.assignments) && onDisk.assignments.length === 1,
  'On-disk file has an unexpected shape.',
);

assert(
  onDisk.assignments[0].guildId === 'guild-a' &&
    onDisk.assignments[0].campaign === '' &&
    onDisk.assignments[0].userId === 'user-one' &&
    onDisk.assignments[0].characterName === 'Kasane' &&
    typeof onDisk.assignments[0].updatedAt === 'string',
  'On-disk assignment is missing required fields.',
);

// 2. null writes a tombstone: "explicitly no character" for this bucket.
setPersistedPlayerCharacter('guild-a', '', 'user-one', null);

assert(
  getPersistedPlayerCharacter('guild-a', '', 'user-one') === null,
  'Setting null did not clear the assignment.',
);

const afterRemoval = JSON.parse(fs.readFileSync(storeFile, 'utf8'));

assert(
  afterRemoval.assignments.length === 1,
  'Clearing must keep a tombstone entry instead of removing the assignment.',
);

assert(
  afterRemoval.assignments[0].characterName === '' &&
    typeof afterRemoval.assignments[0].updatedAt === 'string',
  'Cleared assignment is stored as a tombstone with an updatedAt stamp.',
);

// 3. Isolation between guilds and between users.
setPersistedPlayerCharacter('guild-a', '', 'user-one', 'Kasane');
setPersistedPlayerCharacter('guild-b', '', 'user-one', 'Shiki');
setPersistedPlayerCharacter('guild-a', '', 'user-two', 'Conrad');

assert(
  getPersistedPlayerCharacter('guild-a', '', 'user-one') === 'Kasane',
  'Guild-a/user-one assignment leaked.',
);

assert(
  getPersistedPlayerCharacter('guild-b', '', 'user-one') === 'Shiki',
  'Guild-b/user-one assignment leaked.',
);

assert(
  getPersistedPlayerCharacter('guild-a', '', 'user-two') === 'Conrad',
  'Guild-a/user-two assignment leaked.',
);

assert(
  getPersistedPlayerCharacter('guild-b', '', 'user-two') === null,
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
  getPersistedPlayerCharacter('guild-a', '', 'user-one') === null,
  'Corrupt file should leave lookups unset.',
);

// 5. Atomic writes leave no .tmp file behind.
for (let i = 0; i < 3; i += 1) {
  setPersistedPlayerCharacter('guild-a', '', 'user-one', 'Kasane');
  setPersistedPlayerCharacter('guild-a', '', 'user-one', null);
}

const leftovers = fs
  .readdirSync(dir)
  .filter((name) => name.endsWith('.tmp'));

assert(
  leftovers.length === 0,
  `Atomic write left temp file(s) behind: ${leftovers.join(', ')}`,
);

// 6. Same user, two campaigns: each keeps its own character (A=Kasane,
//    B=Shiki), and switching back to A still returns Kasane.
setPersistedPlayerCharacter('guild-campaigns', 'Rosas', 'user-one', 'Kasane');
setPersistedPlayerCharacter('guild-campaigns', 'CADS', 'user-one', 'Shiki');

assert(
  getPersistedPlayerCharacter('guild-campaigns', 'Rosas', 'user-one') ===
    'Kasane',
  'Campaign A did not keep its own character.',
);

assert(
  getPersistedPlayerCharacter('guild-campaigns', 'CADS', 'user-one') ===
    'Shiki',
  'Campaign B did not keep its own character.',
);

assert(
  getPersistedPlayerCharacter('guild-campaigns', 'Rosas', 'user-one') ===
    'Kasane',
  'Switching back to campaign A did not return its character.',
);

// 7. Writing one campaign does not affect another.
setPersistedPlayerCharacter('guild-campaigns', 'Rosas', 'user-one', 'Conrad');

assert(
  getPersistedPlayerCharacter('guild-campaigns', 'CADS', 'user-one') ===
    'Shiki',
  'setPersistedPlayerCharacter in campaign A changed campaign B.',
);

assert(
  getPersistedPlayerCharacter('guild-campaigns', 'Rosas', 'user-one') ===
    'Conrad',
  'Campaign A did not accept its own update.',
);

// 8. Migration: a legacy file with no `campaign` field is read as ''; a write
//    in a real campaign neither rewrites nor removes the legacy entry.
fs.writeFileSync(
  storeFile,
  JSON.stringify({
    assignments: [
      {
        guildId: 'guild-legacy',
        userId: 'user-legacy',
        characterName: 'Kasane',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  }),
  'utf8',
);
resetPlayerCharacterCache();

assert(
  getPersistedPlayerCharacter('guild-legacy', '', 'user-legacy') === 'Kasane',
  'Legacy entry without a campaign was not loaded as the "" campaign.',
);

assert(
  getPersistedPlayerCharacter('guild-legacy', 'Rosas', 'user-legacy') ===
    'Kasane',
  'A campaign with no entry of its own did not fall back to the legacy entry.',
);

setPersistedPlayerCharacter('guild-legacy', 'Rosas', 'user-legacy', 'Shiki');

assert(
  getPersistedPlayerCharacter('guild-legacy', 'Rosas', 'user-legacy') ===
    'Shiki',
  'Campaign write was not stored.',
);

assert(
  getPersistedPlayerCharacter('guild-legacy', '', 'user-legacy') === 'Kasane',
  'A campaign write rewrote the legacy entry.',
);

const migrated = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
const legacyEntries = migrated.assignments.filter(
  (entry: { guildId: string; campaign?: string }) =>
    entry.guildId === 'guild-legacy' && (entry.campaign ?? '') === '',
);

assert(
  legacyEntries.length === 1 &&
    legacyEntries[0].characterName === 'Kasane',
  'The legacy entry was removed or overwritten on disk.',
);

// 8b. A tombstone in a real campaign suppresses the legacy fallback: the
//     player who cleared their character must stay cleared. Setting a real
//     name again overwrites the tombstone.
setPersistedPlayerCharacter('guild-tombstone', '', 'user-one', 'Kasane');
setPersistedPlayerCharacter('guild-tombstone', 'Rosas', 'user-one', null);

assert(
  getPersistedPlayerCharacter('guild-tombstone', 'Rosas', 'user-one') === null,
  'A tombstone did not suppress the legacy fallback and resurrected the character.',
);

assert(
  getPersistedPlayerCharacter('guild-tombstone', '', 'user-one') === 'Kasane',
  'Writing a tombstone in a campaign changed the legacy entry.',
);

setPersistedPlayerCharacter('guild-tombstone', 'Rosas', 'user-one', 'Shiki');

assert(
  getPersistedPlayerCharacter('guild-tombstone', 'Rosas', 'user-one') === 'Shiki',
  'A real character name did not overwrite the tombstone.',
);

// 9. getPlayerCharacter falls back to the persisted value when the session
//    (with no campaign) has no explicit pick.
setPersistedPlayerCharacter('guild-fallback', '', 'user-one', 'Shiki');

const fallback = CharacterModeService.getPlayerCharacter(
  'guild-fallback',
  'channel-one',
  'user-one',
);

assert(
  fallback && fallback.name === 'Shiki',
  'getPlayerCharacter did not fall back to the persisted assignment.',
);

// 10. A session pick wins over the persisted default.
const sessionPick = CharacterModeService.assignPlayerCharacter(
  'guild-fallback',
  'channel-one',
  'user-one',
  'Kasane',
);

assert(sessionPick.ok === true, 'Session assignment failed.');

// Change the stored default underneath the session; the session must win.
setPersistedPlayerCharacter('guild-fallback', '', 'user-one', 'Conrad');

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
  getPersistedPlayerCharacter('guild-fallback', '', 'user-one') === 'Conrad',
  'Persisted default was unexpectedly modified by the lookup.',
);

// 11. assignPlayerCharacter persists into the session's campaign only.
CharacterModeService.setSessionCampaign(
  'guild-assign',
  'channel-a',
  'Rosas',
);

assert(
  CharacterModeService.getSessionCampaign('guild-assign', 'channel-a') ===
    'Rosas',
  'setSessionCampaign did not record the campaign.',
);

setPersistedPlayerCharacter('guild-assign', 'CADS', 'user-one', 'Shiki');

const assignA = CharacterModeService.assignPlayerCharacter(
  'guild-assign',
  'channel-a',
  'user-one',
  'Kasane',
);

assert(assignA.ok === true, 'Campaign assignment failed.');

assert(
  getPersistedPlayerCharacter('guild-assign', 'Rosas', 'user-one') ===
    'Kasane',
  'Assignment was not persisted in the session campaign.',
);

assert(
  getPersistedPlayerCharacter('guild-assign', 'CADS', 'user-one') === 'Shiki',
  'Assignment in one campaign changed another campaign.',
);

assert(
  getPersistedPlayerCharacter('guild-assign', '', 'user-one') === null,
  'Legacy ("" campaign) bucket was written by a real-campaign assignment.',
);

// 12. assignPlayerCharacter(null) clears session and the session's campaign,
//     leaving other campaigns untouched.
const clearedResult = CharacterModeService.assignPlayerCharacter(
  'guild-assign',
  'channel-a',
  'user-one',
  null,
);

assert(clearedResult.ok === true, 'Clearing failed.');

assert(
  getPersistedPlayerCharacter('guild-assign', 'Rosas', 'user-one') === null,
  'Clearing did not remove the campaign assignment.',
);

assert(
  getPersistedPlayerCharacter('guild-assign', 'CADS', 'user-one') === 'Shiki',
  'Clearing one campaign removed another.',
);

// 13. clearSession drops the session campaign and the session pick; the next
//     lookup reads the persisted value again once the campaign is re-derivable.
setPersistedPlayerCharacter('guild-clear', 'Rosas', 'user-one', 'Kasane');

CharacterModeService.setSessionCampaign('guild-clear', 'channel-clear', 'Rosas');
CharacterModeService.assignPlayerCharacter(
  'guild-clear',
  'channel-clear',
  'user-one',
  'Kasane',
);

// Change the stored default underneath the running session.
setPersistedPlayerCharacter('guild-clear', 'Rosas', 'user-one', 'Shiki');

const duringSession = CharacterModeService.getPlayerCharacter(
  'guild-clear',
  'channel-clear',
  'user-one',
);

assert(
  duringSession && duringSession.name === 'Kasane',
  'Session pick did not win over the persisted value during the session.',
);

CharacterModeService.clearSession('guild-clear', 'channel-clear');

assert(
  CharacterModeService.getSessionCampaign('guild-clear', 'channel-clear') ===
    null,
  'clearSession did not drop the session campaign.',
);

assert(
  CharacterModeService.getPlayerCharacter(
    'guild-clear',
    'channel-clear',
    'user-one',
  ) === null,
  'Session pick survived clearSession.',
);

// The next recording derives the campaign again and sees the persisted value.
CharacterModeService.setSessionCampaign('guild-clear', 'channel-clear', 'Rosas');

const afterClear = CharacterModeService.getPlayerCharacter(
  'guild-clear',
  'channel-clear',
  'user-one',
);

assert(
  afterClear && afterClear.name === 'Shiki',
  'After clearSession the lookup did not return the persisted campaign value.',
);

// 14. Ownership lookup ignores the persisted value: an absent player (with a
//     stored default) must not block the character for someone else.
setPersistedPlayerCharacter('guild-owner', '', 'absent-user', 'Conrad');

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

// 15. Session state for one campaign does not leak into a session of another
//     campaign on the same channel (a new recording overwrites the campaign).
CharacterModeService.setSessionCampaign('guild-switch', 'channel-x', 'Rosas');
CharacterModeService.assignPlayerCharacter(
  'guild-switch',
  'channel-x',
  'user-one',
  'Kasane',
);

CharacterModeService.clearSession('guild-switch', 'channel-x');
CharacterModeService.setSessionCampaign('guild-switch', 'channel-x', 'CADS');

const otherCampaign = CharacterModeService.getPlayerCharacter(
  'guild-switch',
  'channel-x',
  'user-one',
);

assert(
  otherCampaign === null,
  'A character picked in another campaign leaked into this one.',
);

resetPlayerCharacterCache();

console.log('All player character store tests passed.');
