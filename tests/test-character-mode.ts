import fs from 'fs';
import os from 'os';
import path from 'path';

// Isolated persistence files: the panel tests must never write ./data.
const playerCharactersFile = path.join(
  os.tmpdir(),
  `ocr-player-characters-test-${process.pid}.json`,
);
process.env.PLAYER_CHARACTERS_FILE = playerCharactersFile;

const charactersFile = path.join(
  os.tmpdir(),
  `ocr-characters-test-${process.pid}.json`,
);
process.env.CHARACTERS_FILE = charactersFile;

process.on('exit', () => {
  try {
    fs.rmSync(playerCharactersFile, { force: true });
    fs.rmSync(charactersFile, { force: true });
  } catch {
    // Best-effort temp cleanup.
  }
});

process.env.CHARACTER_DM_USER_IDS = 'dm-test';
process.env.CHARACTER_DEFINITIONS =
  'Kasane:E74C3C,Shiki:F1C40F,Conrad:000000,Guava:E67E22,Arsene:3498DB,Mello:795548,NPC:2ECC71';

const { CharacterModeService } =
  require('../src/services/character-mode-service');
const { listStoredCharacters } = require(
  '../src/services/character-store',
);

const guildId = 'guild-test';
const voiceChannelId = 'voice-test';
const dmUserId = 'dm-test';
const playerOne = 'player-one';
const playerTwo = 'player-two';

const dm =
  CharacterModeService.getPresentation(
    guildId,
    voiceChannelId,
    dmUserId,
    'DungeonMaster',
  );

if (dm.label !== 'DM / Narrador' || dm.color !== '#FFFFFF') {
  throw new Error('Invalid DM default presentation.');
}

const player =
  CharacterModeService.getPresentation(
    guildId,
    voiceChannelId,
    playerOne,
    'Player One',
  );

if (
  player.label !== 'Player One' ||
  player.color !== '#95A5A6'
) {
  throw new Error('Invalid unassigned player presentation.');
}

const assignment =
  CharacterModeService.assignPlayerCharacter(
    guildId,
    voiceChannelId,
    playerOne,
    'Kasane',
  );

if (
  !assignment.ok ||
  assignment.character?.name !== 'Kasane'
) {
  throw new Error('Player character assignment failed.');
}

const kasane =
  CharacterModeService.getPresentation(
    guildId,
    voiceChannelId,
    playerOne,
    'Player One',
  );

if (
  kasane.label !== 'Kasane' ||
  kasane.color !== '#E74C3C'
) {
  throw new Error('Player character presentation failed.');
}

const presentationMap =
  CharacterModeService.buildPresentationMap(
    guildId,
    voiceChannelId,
    new Map([
      [playerOne, 'Player One'],
      [dmUserId, 'DungeonMaster'],
    ]),
  );

CharacterModeService.clearSession(
  guildId,
  voiceChannelId,
);

if (
  presentationMap.get(playerOne)?.label !== 'Kasane' ||
  presentationMap.get(playerOne)?.color !== '#E74C3C'
) {
  throw new Error('Presentation snapshot did not retain pre-clear state.');
}

const restoredAssignment =
  CharacterModeService.assignPlayerCharacter(
    guildId,
    voiceChannelId,
    playerOne,
    'Kasane',
  );

if (!restoredAssignment.ok) {
  throw new Error('Failed to restore test assignment after snapshot check.');
}

if (
  presentationMap.get(playerOne)?.label !== 'Kasane' ||
  presentationMap.get(playerOne)?.color !== '#E74C3C' ||
  presentationMap.get(dmUserId)?.label !== 'DM / Narrador' ||
  presentationMap.get(dmUserId)?.color !== '#FFFFFF'
) {
  throw new Error('Presentation map failed.');
}

CharacterModeService.setMode(
  guildId,
  voiceChannelId,
  dmUserId,
  'character',
  'Arsene',
);

const dmArsene =
  CharacterModeService.getPresentation(
    guildId,
    voiceChannelId,
    dmUserId,
    'DungeonMaster',
  );

if (
  dmArsene.label !== 'Arsene' ||
  dmArsene.color !== '#3498DB'
) {
  throw new Error('DM character presentation failed.');
}

CharacterModeService.setMode(
  guildId,
  voiceChannelId,
  dmUserId,
  'npc',
  'NPC',
);

const dmNpc =
  CharacterModeService.getPresentation(
    guildId,
    voiceChannelId,
    dmUserId,
    'DungeonMaster',
  );

if (
  dmNpc.label !== 'NPC' ||
  dmNpc.color !== '#2ECC71'
) {
  throw new Error('DM NPC presentation failed.');
}

CharacterModeService.setMode(
  guildId,
  voiceChannelId,
  dmUserId,
  'dm',
  null,
);

const duplicate =
  CharacterModeService.assignPlayerCharacter(
    guildId,
    voiceChannelId,
    playerTwo,
    'Kasane',
  );

if (
  duplicate.ok ||
  duplicate.reason !== 'reserved' ||
  duplicate.conflictUserId !== playerOne
) {
  throw new Error('Duplicate character protection failed.');
}

const otherSession =
  CharacterModeService.assignPlayerCharacter(
    guildId,
    'voice-other',
    playerTwo,
    'Kasane',
  );

if (
  !otherSession.ok ||
  otherSession.character?.name !== 'Kasane'
) {
  throw new Error('Character reservation leaked across sessions.');
}

const availableForTwo =
  CharacterModeService.getAvailablePlayerCharacters(
    guildId,
    voiceChannelId,
    playerTwo,
  );

if (
  availableForTwo.some(
    (character) => character.name === 'Kasane',
  )
) {
  throw new Error('Reserved character was exposed as available.');
}

const availableForOne =
  CharacterModeService.getAvailablePlayerCharacters(
    guildId,
    voiceChannelId,
    playerOne,
  );

if (
  !availableForOne.some(
    (character) => character.name === 'Kasane',
  )
) {
  throw new Error('Current character was not kept selectable.');
}

const npcPlayer =
  CharacterModeService.assignPlayerCharacter(
    guildId,
    voiceChannelId,
    playerTwo,
    'NPC',
  );

if (
  npcPlayer.ok ||
  npcPlayer.reason !== 'invalid'
) {
  throw new Error('NPC must remain DM-only.');
}

const id =
  CharacterModeService.buildButtonCustomId(
    voiceChannelId,
    'session123',
    'char:Kasane',
  );

const parsed =
  CharacterModeService.modeFromButton(id);

if (
  CharacterModeService.voiceChannelIdFromButton(id) !==
    voiceChannelId ||
  CharacterModeService.sessionTokenFromButton(id) !==
    'session123' ||
  !parsed ||
  parsed.mode !== 'character' ||
  parsed.characterName !== 'Kasane'
) {
  throw new Error('Invalid character button parsing.');
}

const chooseId =
  CharacterModeService.buildButtonCustomId(
    voiceChannelId,
    'session123',
    'choose',
  );

if (
  !CharacterModeService.isChooseCharacterButton(
    chooseId,
  )
) {
  throw new Error('Player character button parsing failed.');
}

const selectId =
  CharacterModeService.buildButtonCustomId(
    voiceChannelId,
    'session123',
    'select-character',
  );

if (
  !CharacterModeService.isCharacterSelectionMenu(
    selectId,
  )
) {
  throw new Error('Player character select parsing failed.');
}

const rows =
  CharacterModeService.buildPanelComponents(
    voiceChannelId,
    'session123',
  );

if (rows.length !== 1 || rows[0].components.length !== 1) {
  throw new Error(
    `Panel must have exactly one row with one button (got ${rows.length} rows).`,
  );
}

const panelButton = rows[0].components[0].toJSON() as Record<
  string,
  unknown
>;

const panelCustomId =
  (panelButton.custom_id as string | undefined) ??
  (panelButton.customId as string | undefined);

if (panelCustomId !== chooseId) {
  throw new Error(
    `Panel must expose only the choose-character button (got ${String(panelCustomId)}, want ${chooseId}).`,
  );
}

const playerMenuRows =
  CharacterModeService.buildPlayerSelectionComponents(
    guildId,
    voiceChannelId,
    'session123',
    playerTwo,
  );

if (
  playerMenuRows.length !== 1 ||
  playerMenuRows[0].components.length !== 1
) {
  throw new Error('Invalid player selection component.');
}

const playerSelect =
  playerMenuRows[0].components[0].toJSON();

if (
  !('options' in playerSelect) ||
  !Array.isArray(playerSelect.options) ||
  playerSelect.options.length > 25
) {
  throw new Error('Player selection exceeded Discord option limit.');
}

const none =
  CharacterModeService.assignPlayerCharacter(
    guildId,
    voiceChannelId,
    playerOne,
    null,
  );

if (!none.ok || none.character !== null) {
  throw new Error('Failed to clear player character.');
}

const fallback =
  CharacterModeService.getPresentation(
    guildId,
    voiceChannelId,
    playerOne,
    'Player One',
  );

if (
  fallback.label !== 'Player One' ||
  fallback.color !== '#95A5A6'
) {
  throw new Error('Player fallback presentation failed.');
}

CharacterModeService.clearSession(
  guildId,
  'voice-other',
);
CharacterModeService.clearSession(
  guildId,
  voiceChannelId,
);

const cleared =
  CharacterModeService.getPresentation(
    guildId,
    voiceChannelId,
    playerOne,
    'Player One',
  );

if (
  cleared.label !== 'Player One' ||
  cleared.color !== '#95A5A6'
) {
  throw new Error('Session assignment was not cleared.');
}

// Persisted runtime characters: included in getCharacters, stored colour wins
// on a name collision without duplicating, and clearSession does not drop them.
const yumi = CharacterModeService.registerDynamicCharacter(
  'Yumi',
  '#123456',
);

if (
  !yumi ||
  yumi.name !== 'Yumi' ||
  yumi.color !== '#123456'
) {
  throw new Error('registerDynamicCharacter did not return the stored character.');
}

if (
  !CharacterModeService.getCharacters().some(
    (character) => character.name === 'Yumi',
  )
) {
  throw new Error('getCharacters did not include a persisted runtime character.');
}

if (
  !listStoredCharacters().some(
    (character) => character.name === 'Yumi',
  )
) {
  throw new Error('registerDynamicCharacter did not write to the store.');
}

// Name collision with an env definition: the stored colour wins, the entry is
// not duplicated, and it keeps the env position (Kasane is first).
const kasaneOverride =
  CharacterModeService.registerDynamicCharacter('Kasane', '#123456');

if (!kasaneOverride || kasaneOverride.color !== '#123456') {
  throw new Error('Stored colour override was not applied.');
}

const withCollision = CharacterModeService.getCharacters();
const kasaneEntries = withCollision.filter(
  (character) =>
    character.name.toLocaleLowerCase() === 'kasane',
);

if (kasaneEntries.length !== 1) {
  throw new Error(
    `Name collision duplicated the character (${kasaneEntries.length} entries).`,
  );
}

if (
  withCollision[0].name !== 'Kasane' ||
  withCollision[0].color !== '#123456'
) {
  throw new Error(
    'Collision must use the stored colour and keep the env position.',
  );
}

if (CharacterModeService.getCharacter('Kasane')?.color !== '#123456') {
  throw new Error('getCharacter did not resolve the stored colour override.');
}

CharacterModeService.clearSession(guildId, voiceChannelId);

if (!CharacterModeService.getCharacter('Yumi')) {
  throw new Error('clearSession dropped a persisted runtime character.');
}

if (!CharacterModeService.removeDynamicCharacter('yumi')) {
  throw new Error('removeDynamicCharacter did not remove a stored character.');
}

if (CharacterModeService.getCharacter('Yumi') !== null) {
  throw new Error('Removed character still resolves.');
}

if (!CharacterModeService.removeDynamicCharacter('Kasane')) {
  throw new Error('removeDynamicCharacter did not remove the stored override.');
}

const restoredKasane = CharacterModeService.getCharacters().find(
  (character) => character.name.toLocaleLowerCase() === 'kasane',
);

if (!restoredKasane || restoredKasane.color !== '#E74C3C') {
  throw new Error('Removing the override did not restore the env colour.');
}

if (CharacterModeService.removeDynamicCharacter('Kasane')) {
  throw new Error('removeDynamicCharacter must not remove an env-only character.');
}

console.log(
  'Character mode + player selection tests passed.',
);
