import {
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  PermissionFlagsBits,
  MessageFlags,
  Channel,
  TextChannel,
} from 'discord.js';
import { Config } from '../config';
import { CharacterModeService } from '../services/character-mode-service';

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

function describeMissingEnv(variable: string, howTo: string): string {
  return [
    `Missing **${variable}** on the bot.`,
    howTo,
    'Add it to the bot `.env`, restart the bot, then run `/pair` again.',
  ].join('\n');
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

    if (!Config.CONTROL_CHANNEL_ID) {
      await interaction.reply({
        content: describeMissingEnv(
          'CONTROL_CHANNEL_ID',
          'It must be the id of the private channel the GM desktop app posts to. Copy the channel id (Discord: right-click the channel > Copy Channel ID) and set `CONTROL_CHANNEL_ID=<id>`.',
        ),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!Config.CONTROL_SECRET) {
      await interaction.reply({
        content: describeMissingEnv(
          'CONTROL_SECRET',
          'It must be a long random string shared by the bot and the app, e.g. `openssl rand -hex 32`. Set `CONTROL_SECRET=<value>` (never commit the real value).',
        ),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    let channel: Channel | null = null;
    try {
      channel = await interaction.client.channels.fetch(Config.CONTROL_CHANNEL_ID);
    } catch (err) {
      console.error('[PAIR] Could not fetch the control channel:', err);
    }

    if (!channel) {
      await interaction.reply({
        content: `Could not find the control channel \`${Config.CONTROL_CHANNEL_ID}\`. Make sure the bot is a member of that server and that \`CONTROL_CHANNEL_ID\` is correct, then try again.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (resolveChannelGuildId(channel) !== guildId) {
      await interaction.reply({
        content: `The control channel \`${Config.CONTROL_CHANNEL_ID}\` does not belong to this server, so a code generated here would not work. Run \`/pair\` in the server that owns the control channel.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!channel.isTextBased() || !('fetchWebhooks' in channel)) {
      await interaction.reply({
        content: `The control channel \`${Config.CONTROL_CHANNEL_ID}\` is not a text channel. Set \`CONTROL_CHANNEL_ID\` to a text channel the bot can post in.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const textChannel = channel as TextChannel;
    const { url: webhookUrl, created } = await resolveWebhookUrl(textChannel);

    const payload = buildPairPayload({
      webhookUrl,
      secret: Config.CONTROL_SECRET,
      channelId: Config.CONTROL_CHANNEL_ID,
      guildId,
      dmUserId: CharacterModeService.resolveDm(guildId).userId,
      characters: CharacterModeService.getCharacters(),
    });
    const code = buildPairCode(payload);

    const lines: string[] = [
      '**OpenRecapper GM app setup code**',
      '',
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
      'This code contains the control secret and a webhook URL, so it works like a password: do not share it or post it in public channels. If it leaks, rotate `CONTROL_SECRET` and run `/pair` again.',
    );

    await interaction.reply({
      content: lines.join('\n'),
      flags: MessageFlags.Ephemeral,
    });
  },
};
