import fs from 'fs';
import os from 'os';
import path from 'path';

// Must be set before the modules (and their Config snapshot) load.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openrecapper-dm-'));
const settingsFile = path.join(tmpDir, 'dm-settings.json');
const envDmUserId = '200000000000000099';
process.env.DM_SETTINGS_FILE = settingsFile;
process.env.CHARACTER_DM_USER_IDS = envDmUserId;

const { Config } = require('../src/config');
const {
  setGuildDm,
  clearGuildDm,
  getDmUserIdForGuild,
  getDmSettings,
} = require('../src/services/dm-store');
const { CharacterModeService } = require('../src/services/character-mode-service');
const { dmCommand } = require('../src/commands/dm');

const GUILD_A = '900000000000000001';
const GUILD_B = '900000000000000002';
const GUILD_C = '900000000000000003';
const GUILD_D = '900000000000000004';
const GUILD_E = '900000000000000005';

const DM_A = '200000000000000001';
const DM_B = '200000000000000002';
const DM_ENV = '200000000000000099';
const NON_DM = '200000000000000003';
const ADMIN = '300000000000000001';

interface FakeInteractionOptions {
  guildId: string | null;
  userId: string;
  canManage: boolean;
  sub: string;
  targetUser?: { id: string; bot: boolean };
}

function makeInteraction(opts: FakeInteractionOptions): any {
  const replies: Array<{ content?: string }> = [];
  const interaction = {
    guildId: opts.guildId,
    user: { id: opts.userId },
    memberPermissions: { has: () => opts.canManage },
    options: {
      getSubcommand: () => opts.sub,
      getUser: () => opts.targetUser ?? null,
      resolved: { users: new Map() },
    },
    reply: async (payload: { content?: string }) => {
      replies.push(payload);
      return payload;
    },
    __replies: replies,
  };
  return interaction;
}

async function run(opts: FakeInteractionOptions): Promise<string> {
  const interaction = makeInteraction(opts);
  await dmCommand.execute(interaction);
  if (interaction.__replies.length !== 1) {
    throw new Error(
      `Expected exactly one reply for /dm ${opts.sub}, got ${interaction.__replies.length}`,
    );
  }
  return interaction.__replies[0].content ?? '';
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function storedGuildEntries(guildId: string): number {
  return getDmSettings().filter(
    (setting: { guildId: string }) => setting.guildId === guildId,
  ).length;
}

async function main(): Promise<void> {
  // 1. `set` persists and `show` reflects it.
  const setReply = await run({
    guildId: GUILD_A,
    userId: ADMIN,
    canManage: true,
    sub: 'set',
    targetUser: { id: DM_A, bot: false },
  });
  assert(setReply.includes(`<@${DM_A}>`), '`/dm set` reply did not name the new DM.');
  assert(
    getDmUserIdForGuild(GUILD_A) === DM_A,
    '`/dm set` did not persist the guild DM in memory.',
  );

  const onDisk = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert(
    Array.isArray(onDisk.settings) &&
      onDisk.settings.some(
        (setting: { guildId: string; userId: string }) =>
          setting.guildId === GUILD_A && setting.userId === DM_A,
      ),
    '`/dm set` did not persist the guild DM to disk.',
  );

  const showAfterSet = await run({
    guildId: GUILD_A,
    userId: ADMIN,
    canManage: true,
    sub: 'show',
  });
  assert(
    showAfterSet.includes(`<@${DM_A}>`),
    '`/dm show` did not show the guild DM after `set`.',
  );
  assert(
    showAfterSet.includes('Source: **server**'),
    '`/dm show` did not report the server as the DM source.',
  );

  // 2. `clear` returns to the env fallback.
  const clearReply = await run({
    guildId: GUILD_A,
    userId: ADMIN,
    canManage: true,
    sub: 'clear',
  });
  assert(
    clearReply.includes(`<@${envDmUserId}>`),
    '`/dm clear` reply did not mention the env fallback.',
  );
  assert(
    getDmUserIdForGuild(GUILD_A) === null,
    '`/dm clear` did not remove the stored guild DM.',
  );

  const resolutionA = CharacterModeService.resolveDm(GUILD_A);
  assert(
    resolutionA.source === 'env' && resolutionA.userId === envDmUserId,
    'After `clear`, resolution did not fall back to CHARACTER_DM_USER_IDS.',
  );

  // 3. Guilds are isolated from each other.
  await run({
    guildId: GUILD_A,
    userId: ADMIN,
    canManage: true,
    sub: 'set',
    targetUser: { id: DM_A, bot: false },
  });
  await run({
    guildId: GUILD_B,
    userId: ADMIN,
    canManage: true,
    sub: 'set',
    targetUser: { id: DM_B, bot: false },
  });

  assert(
    CharacterModeService.isDmUser(DM_A, GUILD_A),
    'Guild A DM was not recognised in guild A.',
  );
  assert(
    !CharacterModeService.isDmUser(DM_A, GUILD_B),
    'Guild A DM leaked into guild B (and env does not list them).',
  );
  assert(
    CharacterModeService.isDmUser(DM_B, GUILD_B),
    'Guild B DM was not recognised in guild B.',
  );
  assert(
    !CharacterModeService.isDmUser(DM_B, GUILD_A),
    'Guild B DM leaked into guild A.',
  );
  assert(
    !CharacterModeService.isDmUser(DM_ENV, GUILD_A),
    'Env fallback DM was still accepted after a guild DM was set (guild must win).',
  );
  assert(
    CharacterModeService.isDmUser(DM_ENV, GUILD_C),
    'Env fallback DM was not accepted in a guild without an override.',
  );

  // 4. No guild DM and no env => nobody is DM.
  const savedEnvDmIds = Config.CHARACTER_DM_USER_IDS;
  Config.CHARACTER_DM_USER_IDS = [];
  try {
    assert(
      !CharacterModeService.isDmUser(NON_DM, GUILD_C),
      'A random user was treated as DM with no guild DM and no env.',
    );
    assert(
      !CharacterModeService.isDmUser(DM_A, GUILD_C),
      'Another guild\'s DM was treated as DM where none is configured.',
    );
    assert(
      CharacterModeService.resolveDm(GUILD_C).source === 'none',
      'Resolution source should be "none" without guild DM and env.',
    );
    assert(
      !CharacterModeService.isEnabled(GUILD_C),
      'Character mode should be disabled without guild DM and env.',
    );
  } finally {
    Config.CHARACTER_DM_USER_IDS = savedEnvDmIds;
  }

  // 5. The env fallback keeps working on its own.
  Config.CHARACTER_DM_USER_IDS = [DM_ENV];
  try {
    assert(
      CharacterModeService.isDmUser(DM_ENV, GUILD_C),
      'Env fallback stopped working.',
    );
    assert(
      CharacterModeService.getDmUserIds(GUILD_C).includes(DM_ENV),
      'getDmUserIds did not return the env fallback for a guild without an override.',
    );
    assert(
      CharacterModeService.isEnabled(GUILD_C),
      'Character mode should stay enabled via the env fallback.',
    );
  } finally {
    Config.CHARACTER_DM_USER_IDS = savedEnvDmIds;
  }

  // 6. Permission denied for users who cannot manage the server.
  const deniedReply = await run({
    guildId: GUILD_D,
    userId: ADMIN,
    canManage: false,
    sub: 'set',
    targetUser: { id: DM_A, bot: false },
  });
  assert(
    deniedReply.includes('Manage Server'),
    'Permission denial did not explain the missing Manage Server permission.',
  );
  assert(
    getDmUserIdForGuild(GUILD_D) === null,
    'A denied `/dm set` still persisted a DM.',
  );

  // 7. Repeating `set` with the same user is idempotent.
  const firstReply = await run({
    guildId: GUILD_E,
    userId: ADMIN,
    canManage: true,
    sub: 'set',
    targetUser: { id: DM_A, bot: false },
  });
  const secondReply = await run({
    guildId: GUILD_E,
    userId: ADMIN,
    canManage: true,
    sub: 'set',
    targetUser: { id: DM_A, bot: false },
  });
  assert(firstReply.includes(`<@${DM_A}>`), 'First idempotent `set` reply was wrong.');
  assert(
    secondReply.includes('already set'),
    'Repeating `set` with the same user did not report a no-op.',
  );
  assert(
    storedGuildEntries(GUILD_E) === 1,
    `Repeating \`set\` duplicated the guild entry (${storedGuildEntries(GUILD_E)} rows).`,
  );

  // Bonus robustness: a corrupt settings file must not crash and must fall back.
  fs.writeFileSync(settingsFile, '{ not json', 'utf8');
  require('../src/services/dm-store').resetDmSettingsCache();
  assert(
    getDmUserIdForGuild(GUILD_A) === null,
    'Corrupt settings file was not treated as empty.',
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('Per-guild DM command tests passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
