import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  PermissionFlagsBits,
  MessageFlags,
  User,
} from 'discord.js';
import {
  setGuildDm,
  clearGuildDm,
  getDmSettingForGuild,
  getDmUserIdForGuild,
} from '../services/dm-store';
import { CharacterModeService } from '../services/character-mode-service';

/**
 * `/dm` — choose the DM/Narrator for THIS server.
 *
 * The per-guild value always wins over the global CHARACTER_DM_USER_IDS env
 * fallback (which stays untouched so existing installs keep working).
 */
export const dmCommand = {
  data: new SlashCommandBuilder()
    .setName('dm')
    .setDescription('Choose which user is the DM/Narrator for this server')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((sc) =>
      sc
        .setName('set')
        .setDescription('Set the DM/Narrator for this server')
        .addUserOption((option) =>
          option
            .setName('user')
            .setDescription('User who narrates this server')
            .setRequired(true),
        ),
    )
    .addSubcommand((sc) =>
      sc.setName('show').setDescription('Show the DM currently used in this server'),
    )
    .addSubcommand((sc) =>
      sc
        .setName('clear')
        .setDescription('Remove the server DM and fall back to CHARACTER_DM_USER_IDS'),
    ),

  async execute(interaction: ChatInputCommandInteraction) {
    if (!interaction.guildId) {
      await interaction.reply({
        content: '❌ This command only works in servers.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({
        content: '❌ You need Manage Server permission to change the DM for this server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const guildId = interaction.guildId;
    const sub = interaction.options.getSubcommand();

    if (sub === 'set') {
      const user = interaction.options.getUser('user', true);

      if (user.bot) {
        await interaction.reply({
          content: '❌ A bot cannot be the DM/Narrator.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      let result: ReturnType<typeof setGuildDm>;
      try {
        result = setGuildDm(guildId, user.id, interaction.user.id);
      } catch (err) {
        console.error('[DM] Failed to persist the guild DM:', err);
        await interaction.reply({
          content: '❌ Could not save the DM for this server. Check the bot logs and try again.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const { created, changed } = result;
      const note = created
        ? ''
        : changed
          ? ' (replaced the previous DM)'
          : ' (already set — no change)';

      await interaction.reply({
        content: `✅ ${formatUser(user)} is now the DM/Narrator for this server${note}.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === 'clear') {
      const removed = clearGuildDm(guildId);
      const resolution = CharacterModeService.resolveDm(guildId);

      const fallback =
        resolution.source === 'env'
          ? ` Falling back to CHARACTER_DM_USER_IDS: <@${resolution.userId}>.`
          : resolution.source === 'none'
            ? ' No CHARACTER_DM_USER_IDS fallback is configured, so character mode is now disabled in this server.'
            : '';

      await interaction.reply({
        content: removed
          ? `✅ Cleared the server DM.${fallback}`
          : `ℹ️ No server DM was set; nothing to clear.${fallback}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === 'show') {
      const setting = getDmSettingForGuild(guildId);
      const storedUserId = getDmUserIdForGuild(guildId);
      const resolution = CharacterModeService.resolveDm(guildId);
      const envIds = CharacterModeService.getEnvDmUserIds();

      const lines: string[] = [];

      if (setting && storedUserId) {
        lines.push(
          `**DM for this server:** <@${storedUserId}> (set by <@${setting.setBy}> <t:${Math.floor(
            Date.parse(setting.setAt) / 1000,
          )}:R>)`,
        );
        lines.push(
          'Source: **server** (`/dm set`). The server value takes priority over `CHARACTER_DM_USER_IDS`.',
        );
        lines.push(
          'If that user leaves the server, the id stays stored and the mention renders unresolved until you run `/dm set` or `/dm clear`.',
        );
      } else if (envIds.length > 0) {
        lines.push(`**Current DM:** <@${envIds[0]}>`);
        lines.push(
          `Source: **env fallback** (\`CHARACTER_DM_USER_IDS\`, ${envIds.length} id(s) configured). No DM is set for this server.`,
        );
      } else {
        lines.push('**Current DM:** none.');
        lines.push(
          'Source: **none** — no DM is set for this server and `CHARACTER_DM_USER_IDS` is empty. Character mode is disabled in this server.',
        );
      }

      await interaction.reply({
        content: lines.join('\n'),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.reply({
      content: '❌ Unknown subcommand.',
      flags: MessageFlags.Ephemeral,
    });
  },
};

function formatUser(user: User): string {
  return `<@${user.id}>`;
}
