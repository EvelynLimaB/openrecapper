# Changelog

All notable changes to OpenRecapper are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.0] - 2026-12-06

Personagens criados no app (bridge `add` / `create`) deixam de viver só na
memória do processo e passam a sobreviver a reinícios.

### Added
- **Personagens criados no app persistem em `data/characters.json`** —
  `character-store` grava o registro com escrita atômica (tmp + rename) e lock
  de mutação no padrão de `dm-store`; `CHARACTERS_FILE` sobrescreve o caminho.
  O registro é **global ao processo, não por guild** (um bot, uma campanha):
  personagens criados numa guild aparecem nas demais servidas pelo mesmo
  processo — limitação conhecida.
- **Comando `remove` na ponte de controle** — payload assinado
  `{ v:1, cmd:'remove', name, at, id }` apaga do store um personagem criado em
  runtime. Responde `true` quando removeu e `false` quando o nome não existe ou
  só está em `CHARACTER_DEFINITIONS` (o env nunca é apagado do disco); validação
  e dedupe por `id` iguais às dos outros comandos. Não muda o modo atual da DM:
  o rótulo em uso continua até a próxima troca.

### Changed
- **`CharacterModeService` sem `Map` em memória** — `registerDynamicCharacter`
  grava no store e `removeDynamicCharacter` remove de lá; `clearSession` não
  apaga mais nada do registro persistido. `getCharacters()` devolve o env mais o
  store e, em colisão de nome, usa a cor gravada (mais recente) mantendo a
  posição/nome do env e sem duplicar entradas; `getCharacter()` aplica a mesma
  precedência de cor.

## [1.3.0] - 2026-12-06

Primeira versão instalável por quem não tem suporte técnico: o bot provisiona o
que antes exigia edição manual de `.env` e passos fora do Discord.

> **Nota histórica:** entradas anteriores a 1.0.0 nunca foram registradas, e a
> 1.2.0 (ponte de controle, painel ao vivo de personagens, campanha) saiu sem
> entrada neste arquivo. As funcionalidades dela estão listadas abaixo porque é a
> primeira versão em que aparecem documentadas; a 1.3.0 corrige e completa o
> fluxo de instalação em cima delas.

### Added
- **`--register` sem Node no host** — `node dist/index.js --register` registra os
  slash commands e encerra antes de conectar ao gateway, então
  `podman run --rm --env-file .env <imagem> node dist/index.js --register`
  funciona numa máquina que só tem o container. A lógica de registro virou
  `registerCommands()` (`src/register-commands.ts`), sem efeitos colaterais ao
  ser importada; `npm run register` continua funcionando.
- **Autoprovisionamento do canal de controle** — sem `CONTROL_CHANNEL_ID`, o
  `/pair` cria `#openrecapper-control` (privado: `@everyone` sem **View
  Channel**, bot e quem rodou o comando com acesso), grava o id em
  `data/control-channel.json` e segue. Exige **Manage Channels**; sem a permissão
  o `/pair` explica o que fazer e o caminho antigo (definir a variável) continua
  valendo.
- **Segredo de controle autogerado** — sem `CONTROL_SECRET`, o boot gera 32
  bytes aleatórios (hex), grava em `data/control-secret` (0600 quando possível) e
  loga apenas "control secret gerado em data/control-secret". Boots seguintes
  reutilizam o mesmo valor, então o app continua pareado.
- **`setup.ps1`** — instalador para Windows/Podman: verifica o podman, carrega
  `openrecapper-image.tar`, pergunta token/Application ID/chave Deepgram **sem
  eco**, cria `.env` a partir de `.env.example` (nunca sobrescreve sem backup
  `.env.bak-<timestamp>`), cria `data/` e `recordings/`, sobe o container com os
  dois binds e `--restart unless-stopped`, roda o `--register` dentro do
  container e imprime os próximos passos. `-Help` e `-WhatIf` apenas descrevem.
- **`SETUP.md`** — passo a passo para pessoa não técnica: criar a aplicação no
  Developer Portal, convidar o bot, rodar o script, `/record`, `/pair`, instalar
  o app do GM e testar, com o que esperar em cada etapa e o que fazer quando
  falha.

### Changed
- A ponte de controle resolve o canal **na hora de cada mensagem**, a partir de
  `CONTROL_CHANNEL_ID` **ou** de `data/control-channel.json`, e o listener é
  registrado sempre (dormante enquanto não houver canal). Assim o `/pair` passa a
  valer sem reiniciar o bot. O segredo também é resolvido por um único módulo
  compartilhado com o `/pair`.
- `/pair` não exige mais `CONTROL_CHANNEL_ID`/`CONTROL_SECRET` preenchidos; quando
  a variável de segredo não existe, a mensagem deixa de sugerir "configure no
  `.env`" e passa a indicar o arquivo gerado.

### Fixed
- O registro de comandos importado por `src/index.ts` não dispara mais a chamada
  REST no import (antes, importar o módulo já registrava e já validava a config).

### Documentation
- Changelog passa a incluir a entrada 1.3.0 e a nota sobre as versões que nunca
  foram registradas.

## [Unreleased]

### Fixed
- Active schedules missing `textChannelId` are no longer silently armed until
  cron fire time: startup now logs/DMs a schedule health warning and skips those
  invalid tasks with a concrete `/schedule edit ... text_channel:` hint.
- Legacy schedules can backfill `textChannelId` from `SCHEDULED_TEXT_CHANNEL_ID`
  if that env var is still present.


## [1.1.1] - 2026-06-22

Security and reliability hardening patch following the 2026-06-22 review.

### Security
- Added default and runtime Manage Server checks for `/record`, `/stop`, and
  `/test-schedule`.
- Scoped `/status` to the invoking server.
- Rejected cross-server channel/session mismatches.
- Stopped surfacing raw internal error messages to Discord users.
- Added Discord webhook URL validation for Grapevine routes.

### Reliability
- Added retry handling for Deepgram batch transcription.
- Preserves the mixed WAV and attempts cloud upload even if transcription fails.
- Writes `transcription-failed.txt` and metadata for failed transcription sessions.
- Added graceful SIGINT/SIGTERM handling for active recordings.
- Added `session.active` markers and non-destructive orphan-session detection on boot.
- Added retries for relay and R2 operations.
- Added an R2 startup health probe.

### Scheduling
- Live transcription now posts to the explicit invoking/scheduled text channel
  instead of magic-finding `#transcriptions`.
- `/schedule add` defaults to the invoking text channel when `text_channel` is
  omitted.
- Scheduled recordings now validate the configured text channel before firing.
- Schedule-store writes are now atomic and serialized.

### Tooling / Dependencies
- Updated `@discordjs/voice` to stable `0.19.2`.
- Updated dependency overrides for a clean `npm audit`.
- Added `npm test` for the mixdown test suite.
- Updated the Docker image to Node 22.
- Expanded `.gitignore` for local agent/VM scratch files.

## [1.1.0] - 2026-06-21

### Added
- **Standing-call schedule UI** — `/schedule list | add | edit | remove | pause | resume`
  to manage multiple auto-record schedules at runtime (no restart). Schedules
  persist to `data/schedules.json`; each is referenced by a short id with
  autocomplete. Admin-gated (Manage Server); grantable to a role via Discord's
  native command permissions.
- **Silence timeout** — the bot auto-leaves a voice channel after a configurable
  period with no voice activity (`SILENCE_TIMEOUT_MINUTES`, default 20), so a
  cancelled call doesn't leave it recording indefinitely. Cleans up the empty
  session and skips transcription/summary.
- **Automatic recording cleanup** — old, already-transcribed audio files are
  pruned on a retention schedule (`RECORDING_RETENTION_DAYS`, default 7) to keep
  disk usage bounded; transcripts/summaries are preserved.

### Changed
- Scheduler refactored from a single env-var-driven cron job to managing N jobs
  from the schedule store. Legacy `SCHEDULED_*` env vars now seed the store once
  on first run, then are ignored (the JSON store is canonical).

## [1.0.0] - 2026-06-14

- Initial public release: voice-channel recording, live + batch (Deepgram
  Nova-3) transcription with diarization, optional AI summary + email via a
  companion relay, optional S3/R2 archival, scheduled auto-join, auto-stop, and
  DAVE E2EE support.

[Unreleased]: https://github.com/The-Yak-Collective/openrecapper/compare/v1.3.0...HEAD
[1.3.0]: https://github.com/The-Yak-Collective/openrecapper/compare/v1.1.1...v1.3.0
[1.1.1]: https://github.com/The-Yak-Collective/openrecapper/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/The-Yak-Collective/openrecapper/releases/tag/v1.1.0
[1.0.0]: https://github.com/The-Yak-Collective/openrecapper/releases/tag/v1.0.0
