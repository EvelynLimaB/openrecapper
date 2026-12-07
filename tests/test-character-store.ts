/**
 * Character store tests (persisted runtime characters).
 *
 * Runs against a throwaway file so ./data is never touched. The chain is
 * intentional: every check builds on the state left by the previous one.
 *
 * Run: npx tsx tests/test-character-store.ts
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-character-store-'));
const charactersFile = path.join(storeDir, 'characters.json');

// Must be set before the module (and Config) load.
process.env.CHARACTERS_FILE = charactersFile;

process.on('exit', () => {
  try {
    fs.rmSync(storeDir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup.
  }
});

const {
  addStoredCharacter,
  getCharactersPath,
  listStoredCharacters,
  removeStoredCharacter,
  resetCharacterCache,
} = require('../src/services/character-store');

let passed = 0;

function check(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }

  passed += 1;
  console.log(`  \u2705 ${message}`);
}

function readFile(): { characters: Array<Record<string, unknown>> } {
  return JSON.parse(fs.readFileSync(charactersFile, 'utf8'));
}

// 1. Path override + empty state.
{
  check(
    getCharactersPath() === charactersFile,
    'CHARACTERS_FILE overrides the default data/characters.json path',
  );
  check(
    listStoredCharacters().length === 0,
    'a missing file yields an empty list',
  );
}

// 2. Round-trip: add writes through the cache to disk.
{
  const added = addStoredCharacter('Brigitte', 'aabbcc');

  check(
    added.name === 'Brigitte' && added.color === '#AABBCC',
    'addStoredCharacter normalizes the colour to #RRGGBB',
  );
  check(
    /^\d{4}-\d{2}-\d{2}T/.test(added.createdAt),
    'addStoredCharacter stamps an ISO createdAt',
  );
  check(
    listStoredCharacters().length === 1,
    'the added character is visible in the cache',
  );

  const onDisk = readFile();

  check(
    onDisk.characters.length === 1 &&
      onDisk.characters[0].name === 'Brigitte' &&
      onDisk.characters[0].color === '#AABBCC',
    'the file uses the { characters: [...] } format',
  );

  resetCharacterCache();

  const reloaded = listStoredCharacters();

  check(
    reloaded.length === 1 && reloaded[0].name === 'Brigitte',
    'the character survives a cache reset (read back from disk)',
  );
}

// 3. Idempotent by case-insensitive name; colour updates in place.
{
  const createdAt = listStoredCharacters()[0].createdAt;
  const updated = addStoredCharacter('brigitte', '#112233');
  const all = listStoredCharacters();

  check(
    all.length === 1,
    're-adding with a different case does not duplicate the character',
  );
  check(
    updated.name === 'Brigitte' && updated.color === '#112233',
    're-adding updates the colour and keeps the original display name',
  );
  check(
    updated.createdAt === createdAt,
    'updating the colour preserves createdAt',
  );
}

// 4. A second character is appended, not merged.
{
  addStoredCharacter('Yuki', '#445566');

  const names = listStoredCharacters().map((character) => character.name);

  check(
    names.length === 2 && names[0] === 'Brigitte' && names[1] === 'Yuki',
    'new characters are appended in insertion order',
  );
}

// 5. Removal is case-insensitive and reports whether it existed.
{
  check(
    removeStoredCharacter('BRIGITTE') === true,
    'removeStoredCharacter returns true when the character existed',
  );
  check(
    listStoredCharacters().length === 1 &&
      listStoredCharacters()[0].name === 'Yuki',
    'removal drops only the named character',
  );
  check(
    removeStoredCharacter('Brigitte') === false,
    'removing an absent character returns false',
  );
}

// 6. Corrupt file: logged, treated as empty, never fatal.
{
  fs.writeFileSync(charactersFile, '{ this is not json', 'utf8');
  resetCharacterCache();

  const originalError = console.error;

  console.error = () => {
    /* silence the expected corruption log */
  };

  let list: unknown[] = [];

  try {
    list = listStoredCharacters();
  } finally {
    console.error = originalError;
  }

  check(
    Array.isArray(list) && list.length === 0,
    'a corrupt file yields an empty list instead of throwing',
  );

  // A later add repairs the file.
  addStoredCharacter('Final', '#000000');
  check(
    listStoredCharacters().length === 1 &&
      listStoredCharacters()[0].name === 'Final',
    'adding after corruption rewrites a valid file',
  );
}

// 7. Atomic writes leave no temporary file behind.
{
  const files = fs.readdirSync(storeDir);

  check(
    files.filter((file) => file.endsWith('.tmp')).length === 0,
    'no .tmp file remains after atomic writes',
  );
  check(
    files.includes('characters.json'),
    'the store file exists after writes',
  );
}

console.log(`\n${passed} character store assertions passed.`);
