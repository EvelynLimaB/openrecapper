/**
 * Control bridge tests.
 *
 * No Discord connection: a fake session resolver, a fake `setMode` recorder and
 * plain-object messages are injected. The real CharacterModeService registry is
 * used for `add` so the dynamic-character path is exercised end to end.
 *
 * Run: npx tsx tests/test-control-bridge.ts
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  ControlBridgeDeps,
  ControlCommandPayload,
  ControlMessageLike,
} from '../src/services/control-bridge';

// Isolated persistence file: `create`/`remove` now write ./data/characters.json
// in production, so the tests must never touch the real file. Set before the
// modules (and Config) load.
const characterDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'ocr-control-bridge-'),
);
process.env.CHARACTERS_FILE = path.join(characterDir, 'characters.json');

process.on('exit', () => {
  try {
    fs.rmSync(characterDir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup.
  }
});

const {
  createControlBridgeHandler,
  decodeCommand,
  encodeCommand,
  parseCommand,
} = require('../src/services/control-bridge');
const { CharacterModeService } = require(
  '../src/services/character-mode-service',
);
const { listStoredCharacters } = require(
  '../src/services/character-store',
);

const SECRET = 'test-control-secret-0123456789abcdef';
const CHANNEL_ID = '111111111111111111';
const OTHER_CHANNEL_ID = '111111111111111199';
const GUILD_ID = '222222222222222222';
const VOICE_CHANNEL_ID = '333333333333333333';
const VOICE_CHANNEL_ID_2 = '333333333333333344';
const DM_USER_ID = '444444444444444444';
const NOW = 1_700_000_000_000;

let passed = 0;

function check(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }

  passed += 1;
  console.log(`  \u2705 ${message}`);
}

interface SetModeCall {
  guildId: string;
  voiceChannelId: string;
  userId: string;
  mode: string;
  characterName: string | null;
  atMs?: number;
}

interface Context {
  handler: (message: ControlMessageLike) => Promise<void>;
  calls: SetModeCall[];
}

function makeContext(
  overrides: Partial<ControlBridgeDeps> = {},
  channelId: string = CHANNEL_ID,
): Context {
  const calls: SetModeCall[] = [];
  const deps: Partial<ControlBridgeDeps> = {
    getActiveSessions: () => [
      { guildId: GUILD_ID, channelId: VOICE_CHANNEL_ID },
    ],
    setMode: (
      guildId,
      voiceChannelId,
      userId,
      mode,
      characterName,
      atMs,
    ) => {
      calls.push({
        guildId,
        voiceChannelId,
        userId,
        mode,
        characterName,
        atMs,
      });
    },
    resolveDm: () => ({ userId: DM_USER_ID, source: 'guild' }),
    // getCharacter / registerDynamicCharacter intentionally left to the real
    // service so `add` followed by `as` tests the actual registry.
    ...overrides,
  };

  const handler = createControlBridgeHandler({
    secret: SECRET,
    channelId,
    deps,
    now: () => NOW,
    logger: () => {
      /* silence expected warnings/errors during the run */
    },
  });

  return { handler, calls };
}

interface FakeMessage {
  message: ControlMessageLike;
  deletions: () => number;
}

function makeMessage(
  content: string,
  overrides: Partial<ControlMessageLike> = {},
): FakeMessage {
  let deletions = 0;
  const message: ControlMessageLike = {
    webhookId: 'webhook-id-1',
    channelId: CHANNEL_ID,
    guildId: GUILD_ID,
    content,
    delete: async () => {
      deletions += 1;
    },
    ...overrides,
  };

  return { message, deletions: () => deletions };
}

let nextId = 0;

function command(
  overrides: Partial<ControlCommandPayload> = {},
): ControlCommandPayload {
  nextId += 1;

  return {
    v: 1,
    cmd: 'as',
    name: 'Kasane',
    at: NOW,
    id: `command-${nextId}`,
    ...overrides,
  };
}

function toBase64Url(value: string): string {
  return Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function run(): Promise<void> {
  // 1. Round-trip encode/decode.
  {
    const payload = command({ cmd: 'add', name: 'Yuki', color: '#123456' });
    const wire = encodeCommand(payload, SECRET);

    check(wire.startsWith('ocr:'), 'encoded command starts with the ocr: prefix');

    const decoded = decodeCommand(wire, SECRET);

    check(decoded.ok === true, 'valid command decodes successfully');

    if (decoded.ok) {
      check(
        JSON.stringify(decoded.payload) === JSON.stringify(payload),
        'decoded payload round-trips every field',
      );
    }
  }

  // 2. Tampered payload -> signature rejected.
  {
    const payload = command();
    const wire = encodeCommand(payload, SECRET);
    const signature = wire.slice(wire.lastIndexOf('.') + 1);
    const tamperedBody = toBase64Url(
      JSON.stringify({ ...payload, name: 'Conrad', at: NOW - 1 }),
    );
    const tampered = `ocr:${tamperedBody}.${signature}`;

    const decoded = decodeCommand(tampered, SECRET);

    check(
      decoded.ok === false,
      'tampered payload is rejected by the HMAC check',
    );
  }

  // 3. Wrong secret -> rejected.
  {
    const wire = encodeCommand(command(), 'a-different-secret');
    const decoded = decodeCommand(wire, SECRET);

    check(
      decoded.ok === false,
      'command signed with another secret is rejected',
    );
  }

  // 4. Non-webhook author -> ignored, message kept.
  {
    const { handler, calls } = makeContext();
    const wire = encodeCommand(command(), SECRET);
    const { message, deletions } = makeMessage(wire, { webhookId: null });

    await handler(message);

    check(calls.length === 0, 'message without webhookId applies nothing');
    check(
      deletions() === 0,
      'message without webhookId is NOT deleted',
    );
  }

  // 5. Wrong channel -> ignored.
  {
    const { handler, calls } = makeContext();
    const wire = encodeCommand(command(), SECRET);
    const { message, deletions } = makeMessage(wire, {
      channelId: OTHER_CHANNEL_ID,
    });

    await handler(message);

    check(calls.length === 0, 'command in another channel applies nothing');
    check(deletions() === 0, 'command in another channel is not deleted');
  }

  // 6. `as Kasane` -> character mode.
  {
    const { handler, calls } = makeContext();
    const { message, deletions } = makeMessage(
      encodeCommand(command({ name: 'Kasane' }), SECRET),
    );

    await handler(message);

    check(calls.length === 1, 'valid `as Kasane` calls setMode once');
    check(
      calls[0]?.mode === 'character' &&
        calls[0]?.characterName === 'Kasane' &&
        calls[0]?.userId === DM_USER_ID &&
        calls[0]?.voiceChannelId === VOICE_CHANNEL_ID,
      '`as Kasane` sets mode=character with the canonical name and resolved DM',
    );
    check(
      calls[0]?.atMs === NOW,
      '`as Kasane` forwards the app `at` to setMode (label timeline instant)',
    );
    check(deletions() === 1, 'handled command message is deleted');
  }

  // 7. `as NPC` -> npc mode.
  {
    const { handler, calls } = makeContext();
    const { message } = makeMessage(
      encodeCommand(command({ name: 'NPC' }), SECRET),
    );

    await handler(message);

    check(
      calls.length === 1 &&
        calls[0]?.mode === 'npc' &&
        calls[0]?.characterName === 'NPC',
      '`as NPC` sets mode=npc',
    );
  }

  // 8. `as DM` and `as Narrador` -> dm mode.
  {
    const { handler, calls } = makeContext();

    await handler(
      makeMessage(encodeCommand(command({ name: 'DM' }), SECRET)).message,
    );
    await handler(
      makeMessage(
        encodeCommand(command({ name: 'narrador' }), SECRET),
      ).message,
    );

    check(
      calls.length === 2 &&
        calls.every((call) => call.mode === 'dm') &&
        calls.every((call) => call.characterName === null),
      '`as DM` and `as Narrador` both set mode=dm with no character name',
    );
  }

  // 9. Unknown character -> ignored.
  {
    const { handler, calls } = makeContext();
    const { message, deletions } = makeMessage(
      encodeCommand(command({ name: 'Nobody' }), SECRET),
    );

    await handler(message);

    check(
      calls.length === 0,
      '`as <unknown character>` does not call setMode',
    );
    check(
      deletions() === 1,
      'rejected command message is still deleted',
    );
  }

  // 10. Same id twice -> applied once.
  {
    const { handler, calls } = makeContext();
    const payload = command({ name: 'Kasane' });
    const wire = encodeCommand(payload, SECRET);

    const first = makeMessage(wire);
    const second = makeMessage(wire);

    await handler(first.message);
    await handler(second.message);

    check(
      calls.length === 1,
      'duplicate command id is applied only once',
    );
    check(
      first.deletions() === 1 && second.deletions() === 1,
      'both duplicate messages are deleted',
    );
  }

  // 11. `add` registers a character and a later `as` targets it.
  {
    const { handler, calls } = makeContext();

    await handler(
      makeMessage(
        encodeCommand(
          command({ cmd: 'add', name: 'Brigitte', color: '#aabbcc' }),
          SECRET,
        ),
      ).message,
    );

    const registered = CharacterModeService.getCharacter('brigitte');

    check(
      registered?.name === 'Brigitte' &&
        registered?.color === '#AABBCC',
      '`add Brigitte` registers a dynamic character with the given colour',
    );

    await handler(
      makeMessage(
        encodeCommand(command({ name: 'brigitte' }), SECRET),
      ).message,
    );

    check(
      calls.length === 1 &&
        calls[0]?.mode === 'character' &&
        calls[0]?.characterName === 'Brigitte',
      '`as brigitte` after `add` resolves the dynamic character (case-insensitive)',
    );
  }

  // 12. No active session -> nothing applied, no exception.
  {
    const { handler, calls } = makeContext({
      getActiveSessions: () => [],
    });
    const { message, deletions } = makeMessage(
      encodeCommand(command(), SECRET),
    );

    let threw = false;

    try {
      await handler(message);
    } catch {
      threw = true;
    }

    check(!threw, 'command with no active session does not throw');
    check(calls.length === 0, 'command with no active session applies nothing');
    check(deletions() === 1, 'command with no active session is still deleted');
  }

  // 13. Two sessions in the same guild -> ambiguous, nothing applied.
  {
    const { handler, calls } = makeContext({
      getActiveSessions: () => [
        { guildId: GUILD_ID, channelId: VOICE_CHANNEL_ID },
        { guildId: GUILD_ID, channelId: VOICE_CHANNEL_ID_2 },
      ],
    });
    const { message } = makeMessage(
      encodeCommand(command({ name: 'Kasane' }), SECRET),
    );

    let threw = false;

    try {
      await handler(message);
    } catch {
      threw = true;
    }

    check(!threw, 'ambiguous session command does not throw');
    check(
      calls.length === 0,
      'two active sessions in the guild apply nothing (phase 1)',
    );
  }

  // 14. Clock skew > 5s still applies.
  {
    const { handler, calls } = makeContext();
    const { message } = makeMessage(
      encodeCommand(command({ name: 'Kasane', at: NOW - 60_000 }), SECRET),
    );

    await handler(message);

    check(
      calls.length === 1 && calls[0]?.mode === 'character',
      'command with 60s clock skew is still applied (warn only)',
    );
    check(
      calls[0]?.atMs === undefined,
      'command with 60s clock skew uses the bot clock, not the skewed `at`',
    );
  }

  // 15. A rejected command is not remembered: the same id can be retried.
  {
    const { handler, calls } = makeContext();
    const retryId = 'retry-after-rejection';

    await handler(
      makeMessage(
        encodeCommand(command({ id: retryId, name: 'Nobody' }), SECRET),
      ).message,
    );

    check(
      calls.length === 0,
      'rejected command (unknown character) applies nothing',
    );

    await handler(
      makeMessage(
        encodeCommand(command({ id: retryId, name: 'Kasane' }), SECRET),
      ).message,
    );

    check(
      calls.length === 1 && calls[0]?.characterName === 'Kasane',
      'the same command id applies after a rejection',
    );

    await handler(
      makeMessage(
        encodeCommand(command({ id: retryId, name: 'Kasane' }), SECRET),
      ).message,
    );

    check(
      calls.length === 1,
      'an applied command id is ignored on a later replay',
    );
  }

  // 16. `create` registers the character and applies the mode in one pass.
  {
    const { handler, calls } = makeContext();
    const createId = 'create-mireille-1';
    const { message } = makeMessage(
      encodeCommand(
        command({
          id: createId,
          cmd: 'create',
          name: 'Mireille',
          color: '#112233',
        }),
        SECRET,
      ),
    );

    await handler(message);

    const registered = CharacterModeService.getCharacter('Mireille');

    check(
      registered?.name === 'Mireille' && registered?.color === '#112233',
      '`create Mireille` registers the dynamic character with its colour',
    );
    check(
      listStoredCharacters().some(
        (character: { name: string; color: string }) =>
          character.name === 'Mireille' && character.color === '#112233',
      ),
      '`create` persists the character in data/characters.json',
    );
    check(
      calls.length === 1 &&
        calls[0]?.mode === 'character' &&
        calls[0]?.characterName === 'Mireille' &&
        calls[0]?.userId === DM_USER_ID,
      '`create Mireille` applies the mode in the same command',
    );
    check(
      calls[0]?.atMs === NOW,
      '`create` uses the same `at` for the label timeline',
    );

    // A replayed create with the same id applies nothing new.
    await handler(
      makeMessage(
        encodeCommand(
          command({
            id: createId,
            cmd: 'create',
            name: 'Mireille',
            color: '#112233',
          }),
          SECRET,
        ),
      ).message,
    );

    check(calls.length === 1, '`create` is de-duplicated once applied');
  }

  // 17. `create` outside a session neither registers nor applies.
  {
    const { handler, calls } = makeContext({
      getActiveSessions: () => [],
    });
    const { message } = makeMessage(
      encodeCommand(command({ cmd: 'create', name: 'Ghostie' }), SECRET),
    );

    await handler(message);

    check(
      calls.length === 0,
      '`create` without an active session applies nothing',
    );
    check(
      CharacterModeService.getCharacter('Ghostie') === null,
      '`create` without an active session does not pollute the registry',
    );
  }

  // 18. `remove` deletes a stored runtime character without switching mode.
  {
    const { handler, calls } = makeContext();

    await handler(
      makeMessage(
        encodeCommand(
          command({
            cmd: 'create',
            name: 'Temporary',
            color: '#010203',
          }),
          SECRET,
        ),
      ).message,
    );

    const callsAfterCreate = calls.length;

    await handler(
      makeMessage(
        encodeCommand(
          command({ cmd: 'remove', name: 'temporary' }),
          SECRET,
        ),
      ).message,
    );

    check(
      CharacterModeService.getCharacter('Temporary') === null,
      '`remove` drops the runtime character from the registry (case-insensitive)',
    );
    check(
      !listStoredCharacters().some(
        (character: { name: string }) =>
          character.name === 'Temporary',
      ),
      '`remove` deletes the character from the persistent store',
    );
    check(
      calls.length === callsAfterCreate,
      '`remove` does not change the DM mode on its own',
    );
  }

  // 19. `remove` refuses a name that only exists in CHARACTER_DEFINITIONS.
  {
    const { handler, calls } = makeContext();
    const callsBefore = calls.length;

    await handler(
      makeMessage(
        encodeCommand(
          command({ cmd: 'remove', name: 'Kasane' }),
          SECRET,
        ),
      ).message,
    );

    check(
      CharacterModeService.getCharacter('Kasane') !== null,
      '`remove` refuses an env-defined character (it stays available)',
    );
    check(
      !listStoredCharacters().some(
        (character: { name: string }) =>
          character.name.toLowerCase() === 'kasane',
      ),
      '`remove` of an env-only name writes nothing to the store',
    );
    check(
      calls.length === callsBefore,
      'a refused `remove` applies no mode change',
    );
  }

  // 20. `remove` is de-duplicated by id like every other command.
  {
    let removals = 0;
    const { handler } = makeContext({
      removeDynamicCharacter: () => {
        removals += 1;
        return true;
      },
    });
    const payload = command({
      id: 'remove-dedupe-1',
      cmd: 'remove',
      name: 'Ghost',
    });
    const wire = encodeCommand(payload, SECRET);

    await handler(makeMessage(wire).message);
    await handler(makeMessage(wire).message);

    check(removals === 1, 'a replayed `remove` id is applied only once');
  }

  // Extra guard: malformed payload validation.
  {
    check(
      parseCommand({ v: 1, cmd: 'as', name: 'Kasane', at: NOW }) === null,
      'parseCommand rejects a payload without an id',
    );
    check(
      decodeCommand('ocr:not-a-command', SECRET).ok === false,
      'decodeCommand rejects a malformed wire string',
    );
  }

  console.log(`\n${passed} control-bridge assertions passed.`);
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
