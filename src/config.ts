import { config } from 'dotenv';
import path from 'path';

// Load .env from project root (ignored in production if not present)
config({ path: path.join(__dirname, '..', '.env') });

// Comma-separated bot tokens. tokens[0] is the "primary" (slash commands,
// delivery, member resolution — and it can record too). Additional tokens are
// voice-only recorder identities. Number of tokens = max concurrent
// recordings per server. Falls back to the legacy single DISCORD_TOKEN.
const tokens = (process.env.DISCORD_TOKENS || process.env.DISCORD_TOKEN || '')
  .split(',')
  .map((t) => t.trim())
  .filter(Boolean);

const recordMeetingNames = (process.env.RECORD_MEETING_NAMES || 'UNNAMED-MEETING')
  .split(',')
  .map((t) => t.trim())
  .filter(Boolean);
if (recordMeetingNames.length === 0) recordMeetingNames.push('UNNAMED-MEETING');

const characterDmUserIds = (process.env.CHARACTER_DM_USER_IDS || '')
  .split(',')
  .map((t) => t.trim())
  .filter(Boolean);

const characterDefinitionsRaw =
  process.env.CHARACTER_DEFINITIONS ||
  'Kasane:E74C3C,Shiki:F1C40F,Conrad:000000,Guava:E67E22,Arsene:3498DB,Mello:795548,NPC:2ECC71';

const characterDefinitions = characterDefinitionsRaw
  .split(',')
  .map((entry) => {
    const [nameRaw, colorRaw] = entry.split(':', 2);
    const name = nameRaw?.trim() || '';
    const color = colorRaw?.trim().replace(/^#/, '') || '';

    if (!name || !/^[0-9A-Fa-f]{6}$/.test(color)) {
      return null;
    }

    return {
      name,
      color: `#${color.toUpperCase()}`,
    };
  })
  .filter(
    (entry): entry is { name: string; color: string } =>
      entry !== null,
  );

export const Config = {
  DISCORD_TOKENS: tokens,
  // Primary token — kept so existing single-token call sites
  // (register-commands.ts, index.ts) stay unchanged.
  DISCORD_TOKEN: tokens[0] ?? '',
  DISCORD_CLIENT_ID: process.env.DISCORD_CLIENT_ID!,
  DEEPGRAM_API_KEY: process.env.DEEPGRAM_API_KEY!,
  // Display name used in health-check alerts and email subjects.
  BOT_NAME: process.env.BOT_NAME || 'OpenRecapper',
  // Meeting names offered by /record's name option. Date is appended automatically.
  RECORD_MEETING_NAMES: recordMeetingNames,
  RECORDINGS_DIR: process.env.RECORDINGS_DIR || path.join(__dirname, '..', 'recordings'),
  R2_ACCOUNT_ID: process.env.R2_ACCOUNT_ID || '',
  R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID || '',
  R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY || '',
  R2_BUCKET: process.env.R2_BUCKET || '',
  R2_ENDPOINT: process.env.R2_ENDPOINT || '',
  R2_PUBLIC_URL: process.env.R2_PUBLIC_URL || '',
  // User to DM when a startup health check fails (optional).
  ALERT_DISCORD_USER_ID: process.env.ALERT_DISCORD_USER_ID || '',
  // AI summary + email are routed through a small companion "relay" HTTP
  // service that bridges to an LLM provider (for summaries) and an email
  // gateway. Summarization/email are skipped gracefully if RELAY_TOKEN is unset,
  // so the bot still records and transcribes without a relay configured.
  // See README “AI summaries & email (optional)” for the expected relay API.
  RELAY_URL: process.env.RELAY_URL || 'http://127.0.0.1:8787',
  RELAY_TOKEN: process.env.RELAY_TOKEN || '',
  // Gateway model used for summaries (cost-optimal default). Empty => relay default.
  SUMMARY_MODEL: process.env.SUMMARY_MODEL || '',
  // What the group reads/discusses — tunes the summary template wording.
  SUMMARY_GROUP_NAME: process.env.SUMMARY_GROUP_NAME || 'study group',
  // Where to email the summary + transcript links after each call (optional).
  SUMMARY_EMAIL_TO: process.env.SUMMARY_EMAIL_TO || '',
  // Number of days to keep raw audio files (.pcm, .wav) before auto-cleanup.
  // Set to 0 (default) to disable deletion entirely. Use a positive value only
  // after configuring and verifying an independent backup/archive policy.
  RECORDING_RETENTION_DAYS: parseInt(process.env.RECORDING_RETENTION_DAYS || '0', 10),
  // Minutes of silence (no opus packets from any user) before the bot
  // auto-leaves the voice channel. Generous default (20 min) to accommodate
  // study-group silent reading periods. Set to 0 to disable.
  SILENCE_TIMEOUT_MINUTES: parseInt(process.env.SILENCE_TIMEOUT_MINUTES || '20', 10),
  // Optional override for where standing-call schedules are persisted.
  // Defaults to ./data/schedules.json (managed via the /schedule command).
  SCHEDULES_FILE: process.env.SCHEDULES_FILE || '',
  // Optional override for where per-guild /record grants are persisted.
  // Defaults to ./data/record-permissions.json (managed via /record-access).
  RECORD_PERMISSIONS_FILE: process.env.RECORD_PERMISSIONS_FILE || '',
  SUMMARY_CHANNELS_FILE: process.env.SUMMARY_CHANNELS_FILE || '',
  // Optional override for where per-guild DM/Narrator settings are persisted.
  // Defaults to ./data/dm-settings.json (managed via /dm).
  DM_SETTINGS_FILE: process.env.DM_SETTINGS_FILE || '',
  // Optional override for where each player's default character is persisted.
  // Defaults to ./data/player-characters.json. This is a preference (picked
  // from the live panel); the per-session pick still wins while recording.
  PLAYER_CHARACTERS_FILE: process.env.PLAYER_CHARACTERS_FILE || '',
  // Optional override for where characters created at runtime (control bridge
  // `add`/`create`) are persisted. Defaults to ./data/characters.json.
  // Global to the process, not per guild: one bot instance, one campaign.
  CHARACTERS_FILE: process.env.CHARACTERS_FILE || '',
  // GitHub issue filing via the /openrecapper-issue command (optional). The
  // command self-disables when token/owner/repo are unset. Use a fine-grained
  // PAT scoped to "Issues: Read & Write" on the single target repo.
  GITHUB_TOKEN: process.env.GITHUB_TOKEN || '',
  GITHUB_OWNER: process.env.GITHUB_OWNER || '',
  GITHUB_REPO: process.env.GITHUB_REPO || '',
  // Comma-separated recipients emailed when an issue is filed. Standalone — if
  // unset, no issue emails are sent (no fallback to SUMMARY_EMAIL_TO). Requires
  // the relay to be configured for delivery.
  ISSUE_EMAIL_TO: process.env.ISSUE_EMAIL_TO || '',
  // Discord user IDs (comma-separated) to cc/@-mention at the end of the public
  // reply when an issue is filed. Empty = no cc line.
  ISSUE_CC_USER_IDS: process.env.ISSUE_CC_USER_IDS || '',
  // Live RPG character presentation. Empty = feature disabled.
  CHARACTER_DM_USER_IDS: characterDmUserIds,
  // Control bridge: a trusted local app posts HMAC-signed commands to a private
  // channel so the GM can switch labels with a hotkey without Discord latency.
  // Both must be set for the feature to start; empty = disabled.
  CONTROL_CHANNEL_ID: process.env.CONTROL_CHANNEL_ID || '',
  CONTROL_SECRET: process.env.CONTROL_SECRET || '',
  // Discord text channels used by live RPG presentation. Names are configurable.
  LIVE_CAPTIONS_CHANNEL_NAME: process.env.LIVE_CAPTIONS_CHANNEL_NAME || 'legendas',
  TRANSCRIPT_CHANNEL_NAME: process.env.TRANSCRIPT_CHANNEL_NAME || 'transcrição',
  CHARACTER_DEFINITIONS:
    characterDefinitions.length > 0
      ? characterDefinitions
      : [
          { name: 'Kasane', color: '#E74C3C' },
          { name: 'Shiki', color: '#F1C40F' },
          { name: 'Conrad', color: '#000000' },
          { name: 'Guava', color: '#E67E22' },
          { name: 'Arsene', color: '#3498DB' },
          { name: 'Mello', color: '#795548' },
          { name: 'NPC', color: '#2ECC71' },
        ],
};

export function validateConfig() {
  const missing: string[] = [];
  if (Config.DISCORD_TOKENS.length === 0) missing.push('DISCORD_TOKENS (or DISCORD_TOKEN)');
  if (!Config.DISCORD_CLIENT_ID) missing.push('DISCORD_CLIENT_ID');
  if (!Config.DEEPGRAM_API_KEY) missing.push('DEEPGRAM_API_KEY');
  if (missing.length > 0) {
    throw new Error(`Missing required env vars: ${missing.join(', ')}`);
  }
}
