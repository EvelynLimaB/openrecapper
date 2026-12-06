import { REST, Routes } from 'discord.js';
import { Config, validateConfig } from './config';
import { recordCommand } from './commands/record';
import { stopCommand } from './commands/stop';
import { statusCommand } from './commands/status';
import { testScheduleCommand } from './commands/test-schedule';
import { grapevineCommand } from './commands/grapevine';
import { scheduleCommand } from './commands/schedule';
import { recordAccessCommand } from './commands/record-access';
import { setSummaryChannelCommand } from './commands/set-summary-channel';
import { dmCommand } from './commands/dm';
import { openrecapperIssueCommand } from './commands/openrecapper-issue';
import { pairCommand } from './commands/pair';

/**
 * Slash command registration.
 *
 * Extracted from a top-level script so two entry points can share it:
 *
 *  - `node dist/index.js --register` (inside the container, no Node on the host)
 *  - `npm run register` (local development, `tsx src/register-commands.ts`)
 *
 * Importing this module must have no side effects: `validateConfig()` runs
 * inside `registerCommands()`, never at module load.
 */

export const slashCommands = [
  recordCommand.data.toJSON(),
  stopCommand.data.toJSON(),
  statusCommand.data.toJSON(),
  testScheduleCommand.data.toJSON(),
  grapevineCommand.data.toJSON(),
  scheduleCommand.data.toJSON(),
  recordAccessCommand.data.toJSON(),
  setSummaryChannelCommand.data.toJSON(),
  dmCommand.data.toJSON(),
  openrecapperIssueCommand.data.toJSON(),
  pairCommand.data.toJSON(),
];

export interface RegisterCommandsResult {
  count: number;
  /** Guild whose stale per-guild commands were cleared, when configured. */
  clearedGuildId: string | null;
}

/**
 * Optional: a guild id whose stale per-guild commands should be cleared.
 *
 * Per-guild commands are shown ADDITIVELY with global ones in Discord, which
 * causes every overlapping command to appear duplicated. We only ever register
 * globally, so make sure no leftover guild-scoped copies linger.
 */
export function getClearGuildId(): string {
  return process.env.CLEAR_GUILD_COMMANDS_ID || process.env.SCHEDULED_GUILD_ID || '';
}

/**
 * Register the slash commands globally. Throws on a configuration or API
 * failure so callers can decide the exit code.
 */
export async function registerCommands(
  options: { clearGuildId?: string } = {},
): Promise<RegisterCommandsResult> {
  validateConfig();

  const clearGuildId = options.clearGuildId ?? getClearGuildId();
  const rest = new REST({ version: '10' }).setToken(Config.DISCORD_TOKEN);

  console.log(`Registering ${slashCommands.length} slash commands...`);
  await rest.put(
    Routes.applicationCommands(Config.DISCORD_CLIENT_ID),
    { body: slashCommands },
  );
  console.log('✔ Slash commands registered globally.');

  if (clearGuildId) {
    await rest.put(
      Routes.applicationGuildCommands(Config.DISCORD_CLIENT_ID, clearGuildId),
      { body: [] },
    );
    console.log(`✔ Cleared stale guild-scoped commands for guild ${clearGuildId}.`);
  }

  return {
    count: slashCommands.length,
    clearedGuildId: clearGuildId || null,
  };
}

/**
 * CLI entry: `npm run register` / `npx tsx src/register-commands.ts`.
 *
 * `require.main === module` keeps the import used by `src/index.ts` side-effect
 * free, so `--register` there does not run the registration twice.
 */
if (require.main === module) {
  registerCommands()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('Failed to register commands:', error);
      process.exit(1);
    });
}
