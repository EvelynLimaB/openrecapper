import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  Client,
  PermissionFlagsBits,
  MessageFlags,
  Channel,
  ChannelType,
  Guild,
  TextChannel,
} from 'discord.js';
import { Config } from '../config';
import { CharacterModeService } from '../services/character-mode-service';
import { resolveControlSecret } from '../services/control-secret-store';
import {
  getControlChannelForGuild,
  setControlChannel,
} from '../services/control-channel-store';

/**
 * `/pair` — emit a single setup code the GM desktop app can import.
 *
 * Wire format (the app depends on it, keep it stable):
 *
 *   ocrpair:<base64url(JSON)>
 *
 * where the JSON is:
 *
 *   {
 *     "v": 1,
 *     "webhookUrl": string | null,
 *     "secret": string,
 *     "channelId": string,
 *     "guildId": string,
 *     "dmUserId": string | null,
 *     "slots": [{ "slot": 1, "name": "...", "color": "#RRGGBB" }, ...]
 *   }
 *
 * base64url is unpadded UTF-8 (no `+`, `/` or `=`), so the whole thing is one
 * copy-pasteable token.
 */

export const PAIR_CODE_PREFIX = 'ocrpair:';
export const PAIR_CODE_VERSION = 1;
export const MAX_PAIR_SLOTS = 9;
export const PAIR_WEBHOOK_NAME = 'OpenRecapper GM App';
/** Name of the private channel `/pair` creates when none is configured. */
export const CONTROL_CHANNEL_NAME = 'openrecapper-control';

export interface PairSlot {
  slot: number;
  name: string;
  color: string;
}

export interface PairPayload {
  v: typeof PAIR_CODE_VERSION;
  webhookUrl: string | null;
  secret: string;
  channelId: string;
  guildId: string;
  dmUserId: string | null;
  slots: PairSlot[];
}

export interface BuildPairInput {
  webhookUrl: string | null;
  secret: string;
  channelId: string;
  guildId: string;
  dmUserId: string | null;
  characters: Array<{ name: string; color: string }>;
}

/**
 * Build the JSON payload from already-resolved values. Pure: no Discord access,
 * so it can be tested directly and reused by future export paths.
 *
 * Slots follow `CharacterModeService.getCharacters()` order, are capped at
 * `MAX_PAIR_SLOTS` (9) and numbered from 1.
 */
export function buildPairPayload(input: BuildPairInput): PairPayload {
  const slots: PairSlot[] = input.characters
    .slice(0, MAX_PAIR_SLOTS)
    .map((character, index) => ({
      slot: index + 1,
      name: character.name,
      color: character.color,
    }));

  return {
    v: PAIR_CODE_VERSION,
    webhookUrl: input.webhookUrl,
    secret: input.secret,
    channelId: input.channelId,
    guildId: input.guildId,
    dmUserId: input.dmUserId,
    slots,
  };
}

/** `ocrpair:` + unpadded base64url of the UTF-8 JSON. */
export function buildPairCode(input: BuildPairInput | PairPayload): string {
  const payload =
    'slots' in input && 'v' in input
      ? (input as PairPayload)
      : buildPairPayload(input as BuildPairInput);

  return PAIR_CODE_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

/**
 * Inverse of `buildPairCode`, used by tests (and a reference for the app's
 * decoder). Throws on a malformed code or a version mismatch.
 */
export function decodePairCode(code: string): PairPayload {
  if (!code.startsWith(PAIR_CODE_PREFIX)) {
    throw new Error(`Not a pair code: expected the "${PAIR_CODE_PREFIX}" prefix.`);
  }

  const encoded = code.slice(PAIR_CODE_PREFIX.length);
  const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as PairPayload;

  if (payload.v !== PAIR_CODE_VERSION) {
    throw new Error(`Unsupported pair code version: ${String(payload.v)}`);
  }

  return payload;
}

/**
 * Guidance shown when `/pair` cannot provision the private control channel by
 * itself. Kept explicit: the operator's fallback is always "create it and set
 * CONTROL_CHANNEL_ID", which works exactly like it did before 1.3.0.
 */
function describeProvisionFailure(
  reason: 'manage-channels' | 'unknown',
): string {
  if (reason === 'manage-channels') {
    return [
      'I could not create the private control channel because I lack the **Manage Channels** permission in this server.',
      '',
      'Either grant the bot **Manage Channels** and run `/pair` again, or create a private text channel yourself and set `CONTROL_CHANNEL_ID=<channel id>` in the bot `.env` (then restart the bot).',
    ].join('\n');
  }

  return [
    'I could not create the private control channel (Discord rejected the request).',
    '',
    'Create a private text channel yourself and set `CONTROL_CHANNEL_ID=<channel id>` in the bot `.env`, then restart the bot and run `/pair` again.',
  ].join('\n');
}

type ProvisionResult =
  | { ok: true; channel: TextChannel }
  | { ok: false; reason: 'manage-channels' | 'unknown' };

async function resolveGuild(
  interaction: ChatInputCommandInteraction,
  guildId: string,
): Promise<Guild | null> {
  if (interaction.guild) {
    return interaction.guild;
  }

  try {
    return await interaction.client.guilds.fetch(guildId);
  } catch (err) {
    console.error('[PAIR] Could not fetch the guild:', err);
    return null;
  }
}

/**
 * Create `#openrecapper-control`: private to @everyone, readable by the bot
 * (which also needs Manage Webhooks for the setup webhook) and by whoever ran
 * `/pair`.
 */
async function provisionControlChannel(
  interaction: ChatInputCommandInteraction,
  guildId: string,
): Promise<ProvisionResult> {
  const guild = await resolveGuild(interaction, guildId);
  const botUser = interaction.client.user;

  if (!guild || !botUser) {
    return { ok: false, reason: 'unknown' };
  }

  let botMember = guild.members.me;

  if (!botMember) {
    try {
      botMember = await guild.members.fetch(botUser.id);
    } catch (err) {
      console.error('[PAIR] Could not resolve the bot member:', err);
      return { ok: false, reason: 'unknown' };
    }
  }

  if (!botMember.permissions.has(PermissionFlagsBits.ManageChannels)) {
    return { ok: false, reason: 'manage-channels' };
  }

  try {
    const channel = await guild.channels.create({
      name: CONTROL_CHANNEL_NAME,
      type: ChannelType.GuildText,
      topic: 'OpenRecapper control bridge. Keep this channel private.',
      reason:
        'OpenRecapper /pair: private control channel for the GM desktop app',
      permissionOverwrites: [
        {
          id: guild.roles.everyone.id,
          deny: [PermissionFlagsBits.ViewChannel],
        },
        {
          id: botUser.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
            PermissionFlagsBits.ManageWebhooks,
          ],
        },
        {
          id: interaction.user.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
          ],
        },
      ],
    });

    if (!channel.isTextBased() || !('fetchWebhooks' in channel)) {
      return { ok: false, reason: 'unknown' };
    }

    return { ok: true, channel: channel as TextChannel };
  } catch (err) {
    console.error('[PAIR] Could not create the control channel:', err);
    return { ok: false, reason: 'unknown' };
  }
}

async function fetchControlChannel(
  client: Client,
  channelId: string,
): Promise<Channel | null> {
  try {
    return await client.channels.fetch(channelId);
  } catch (err) {
    // Deleted channel, wrong id, or the bot lost access: treat as "not there".
    console.error('[PAIR] Could not fetch the control channel:', err);
    return null;
  }
}

function resolveChannelGuildId(channel: Channel): string | null {
  if ('guildId' in channel && typeof channel.guildId === 'string') {
    return channel.guildId;
  }
  return null;
}

/**
 * Find (or create) a webhook on the control channel that the bot owns.
 * Returns null when neither finds nor creates one, so `/pair` can still emit a
 * code the GM completes by pasting the webhook URL manually.
 */
async function resolveWebhookUrl(
  channel: TextChannel,
): Promise<{ url: string | null; created: boolean }> {
  const clientUserId = channel.client.user?.id;

  try {
    const webhooks = await channel.fetchWebhooks();
    const existing = webhooks.find(
      (webhook) =>
        (clientUserId && webhook.owner?.id === clientUserId) ||
        webhook.name === PAIR_WEBHOOK_NAME,
    );

    if (existing?.url) {
      return { url: existing.url, created: false };
    }
  } catch (err) {
    console.error('[PAIR] Could not list channel webhooks:', err);
  }

  try {
    const created = await channel.createWebhook({ name: PAIR_WEBHOOK_NAME });
    return { url: created.url ?? null, created: true };
  } catch (err) {
    console.error('[PAIR] Could not create the setup webhook:', err);
    return { url: null, created: false };
  }
}

export const pairCommand = {
  data: new SlashCommandBuilder()
    .setName('pair')
    .setDescription('Generate a one-time setup code for the GM desktop app')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

  async execute(interaction: ChatInputCommandInteraction) {
    if (!interaction.guildId) {
      await interaction.reply({
        content: 'This command only works in servers.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({
        content: 'You need Manage Server permission to generate a setup code.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const guildId = interaction.guildId;
    // Environment value wins; otherwise the channel `/pair` provisioned on an
    // earlier run; otherwise we create one now. No manual channel setup needed.
    const configuredChannelId = Config.CONTROL_CHANNEL_ID;
    const secret = resolveControlSecret();

    let channelId =
      configuredChannelId || getControlChannelForGuild(guildId) || '';
    let channel: Channel | null = channelId
      ? await fetchControlChannel(interaction.client, channelId)
      : null;
    const notes: string[] = [];

    if (!channel && configuredChannelId) {
      // An explicit id that no longer exists is a configuration error, not an
      // invitation to create a second channel the app does not know about.
      await interaction.reply({
        content: `Could not find the control channel \`${configuredChannelId}\` from \`CONTROL_CHANNEL_ID\`. Make sure the bot is a member of that server and that the id is correct, or remove \`CONTROL_CHANNEL_ID\` from the bot \`.env\` (then restart) and run \`/pair\` again to let the bot create one.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!channel) {
      const result = await provisionControlChannel(interaction, guildId);

      if (!result.ok) {
        await interaction.reply({
          content: describeProvisionFailure(result.reason),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      channel = result.channel;
      channelId = result.channel.id;

      try {
        setControlChannel(guildId, channelId);
      } catch (err) {
        console.error('[PAIR] Could not persist the control channel:', err);
        await interaction.reply({
          content: [
            `I created <#${channelId}> but could not save it to \`data/control-channel.json\`, so the control bridge will not listen to it.`,
            `Check that the bot can write its \`data/\` directory, or set \`CONTROL_CHANNEL_ID=${channelId}\` in the bot \`.env\` and restart the bot.`,
          ].join('\n'),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      notes.push(
        `Created the private channel <#${channelId}> for the control bridge: @everyone cannot see it, the bot and you can. Nothing else to configure.`,
        '',
      );
    }

    if (resolveChannelGuildId(channel) !== guildId) {
      await interaction.reply({
        content: `The control channel \`${channelId}\` does not belong to this server, so a code generated here would not work. Run \`/pair\` in the server that owns the control channel.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!channel.isTextBased() || !('fetchWebhooks' in channel)) {
      await interaction.reply({
        content: `The control channel \`${channelId}\` is not a text channel. Set \`CONTROL_CHANNEL_ID\` to a text channel the bot can post in, or let the bot create one by removing it.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const textChannel = channel as TextChannel;
    const { url: webhookUrl, created } = await resolveWebhookUrl(textChannel);

    if (!Config.CONTROL_SECRET) {
      notes.push(
        '`CONTROL_SECRET` was not set, so the bot generated one and saved it to `data/control-secret`. The code below already carries it; keep that file.',
        '',
      );
    }

    const payload = buildPairPayload({
      webhookUrl,
      secret,
      channelId,
      guildId,
      dmUserId: CharacterModeService.resolveDm(guildId).userId,
      characters: CharacterModeService.getCharacters(),
    });
    const code = buildPairCode(payload);

    const lines: string[] = [
      '**OpenRecapper GM app setup code**',
      '',
      ...notes,
      '1. Open the desktop app and choose **Import**.',
      '2. Paste the code below (it is one single line).',
      '',
      '```',
      code,
      '```',
    ];

    if (!webhookUrl) {
      lines.push(
        'The bot could not create a webhook on the control channel (it needs the **Manage Webhooks** permission there, or webhooks may be unavailable).',
        'The code above has `webhookUrl: null`: in the control channel open **Channel Settings -> Integrations -> Webhooks**, create one named `' +
          PAIR_WEBHOOK_NAME +
          '`, copy its URL and paste it into the app\'s webhook field.',
        '',
      );
    } else if (created) {
      lines.push(
        `Created a new webhook \`${PAIR_WEBHOOK_NAME}\` on the control channel for the app.`,
        '',
      );
    }

    lines.push(
      Config.CONTROL_SECRET
        ? 'This code contains the control secret and a webhook URL, so it works like a password: do not share it or post it in public channels. If it leaks, rotate `CONTROL_SECRET` and run `/pair` again.'
        : 'This code contains the control secret and a webhook URL, so it works like a password: do not share it or post it in public channels. If it leaks, delete `data/control-secret`, restart the bot and run `/pair` again.',
    );

    await interaction.reply({
      content: lines.join('\n'),
      flags: MessageFlags.Ephemeral,
    });
  },
};
