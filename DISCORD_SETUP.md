# Discord Bot Setup Guide

## 1. Create a Discord Application

1. Go to [Discord Developer Portal](https://discord.com/developers/applications)
2. Click **"New Application"** → name it (e.g., "OpenRecapper") → **Create**
3. Note the **Application ID** — the number at the top of the page. This is your
   `DISCORD_CLIENT_ID`.

## 2. Create the Bot User

1. In your application, go to **Bot** (left sidebar)
2. Click **"Reset Token"** → copy the token → this is your `DISCORD_TOKEN`
3. Under **Privileged Gateway Intents**, enable:
   - ✅ **Message Content Intent** — **required.** The bot requests this
     privileged intent on startup, so it must be enabled or login fails with a
     "disallowed intents" error. (It's used to forward message text for the
     optional Grapevine feature, but is requested unconditionally.)
   - ⬜ **Server Members Intent** — not required. Display names are resolved by
     fetching individual members over REST, which doesn't need this intent.
     Leave it off unless you add a feature that needs the full member list.

> ⚠️ **Never share or commit your bot token.** If leaked, immediately reset it in the Developer Portal.

## 3. Configure OAuth2 Permissions

The bot needs these permissions:

| Permission | Why |
|---|---|
| View Channel | See the text/voice channels it operates in |
| Connect | Join voice channels |
| Speak | Required for the voice connection (the bot stays muted) |
| Send Messages | Post transcripts/summaries to text channels |
| Attach Files | Upload transcript & audio files |
| Embed Links | Render R2 download links posted in results |
| Read Message History | Context for the transcript channel |
| Manage Channels | `/pair` creates the private `#openrecapper-control` channel |
| Manage Webhooks | `/pair` creates the webhook inside that channel |

**Permission integer:** `3263488` — View Channel, Connect, Speak, Send Messages,
Attach Files, Embed Links, Read Message History. This is enough to record.

**Permission integer with `/pair` provisioning:** `540134416` — the same set plus
**Manage Channels** and **Manage Webhooks**. Use this one if you want `/pair` to
create the GM control channel and its webhook automatically. Without them,
`/pair` cannot produce a code yet: create the private channel by hand, set
`CONTROL_CHANNEL_ID` in `.env`, restart the bot, then run `/pair` again.

> The person who runs `/pair` also needs **Manage Server** on the guild. That is a
> *user* permission, not part of the bot's integer.

## 4. Generate the Invite URL

1. Go to **OAuth2 → URL Generator** in your application
2. Select scopes:
   - ✅ `bot`
   - ✅ `applications.commands`
3. Select bot permissions (see table above), or use this direct URL (this one
   includes Manage Channels + Manage Webhooks, i.e. `/pair` provisioning):

```
https://discord.com/api/oauth2/authorize?client_id=YOUR_CLIENT_ID&permissions=540134416&scope=bot%20applications.commands
```

4. Replace `YOUR_CLIENT_ID` with your Application ID
5. Open the URL → select your server → **Authorize**. You should then see the bot
   in the server's member list (it stays offline until you start it).

## 5. Set Up Environment

```bash
cp .env.example .env        # macOS / Linux / Git Bash
```
```powershell
Copy-Item .env.example .env  # Windows PowerShell
```

Edit `.env` and fill in the three required values:

```env
DISCORD_TOKEN=your-bot-token-here
DISCORD_CLIENT_ID=your-application-id-here
DEEPGRAM_API_KEY=your-deepgram-api-key-here
```

All other variables are optional — see the comments in `.env.example`.

### Getting a Deepgram API Key

Transcription (both live and batch) uses [Deepgram](https://deepgram.com/).

1. Sign up at [console.deepgram.com](https://console.deepgram.com/) and create an API key.
2. Put it in `.env` as `DEEPGRAM_API_KEY`.
3. Deepgram is usage-billed; new accounts include free credit to start.

## 6. Register Slash Commands & Start

```bash
# Register the slash commands (/record, /stop, /status, /schedule,
# /record-access, /set-summary-channel, /openrecapper-issue, /grapevine,
# /test-schedule) with Discord
npm run register

# Start the bot
npm run dev
```

You should see: `✅ Logged in as <your-bot-name>#<discriminator>` (bot accounts
keep the four-digit discriminator).

## 7. Token Management Best Practices

- **Never commit `.env`** — it's in `.gitignore`
- **Rotate tokens** if anyone who shouldn't have access sees them
- **Use separate tokens** for dev vs. production
- **Reset immediately** via Developer Portal → Bot → Reset Token if compromised
- **Bot tokens don't expire** — they're valid until manually reset

## Troubleshooting

| Issue | Fix |
|---|---|
| "Missing Access" | Bot lacks permissions — re-invite with correct perms |
| "Unknown Channel" | Bot isn't in the server with that channel |
| Commands not showing | Run `npm run register` and wait ~1 hour for global propagation |
| No audio captured | Check the bot has **Connect** + **Speak**; make sure users aren't server-muted and aren't alone in an empty channel |
| `/pair` says permissions are missing | Grant **Manage Channels** + **Manage Webhooks**, or create a private channel and set `CONTROL_CHANNEL_ID` in `.env` |
| Transcription errors | Check `DEEPGRAM_API_KEY` + Deepgram account billing status |
