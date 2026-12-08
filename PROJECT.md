# OpenRecapper — objetivos e estado do projeto

Documento de organização. Atualizado em 2026-12-06.

Base do trabalho: `b87654a`. Branch principal: `main`.

---

## 1. Objetivo

Gravar sessões de RPG no Discord, transcrever com **rótulos de personagem por fala** e entregar
resumo — operável por um GM **não técnico**, sem terminal.

O que isso exige, na prática:

- não perder áudio, mesmo com falha de rede ou de processo;
- o serviço voltar sozinho depois de reboot ou queda;
- o GM trocar de personagem durante a fala, sem quebrar o ritmo da mesa;
- instalação reproduzível por outra pessoa.

## 2. Onde queremos chegar

Critérios de "pronto":

1. O GM instala um `.exe`, cola um código de setup e opera com atalhos.
2. A transcrição final atribui cada fala corretamente — DM e jogadores.
3. Nenhuma gravação é perdida por falha de processo ou de rede.
4. Instalação e operação documentadas em poucos passos.

## 3. O que já está feito

### Bot e estabilidade — 19 commits (`stability/p0`, `baf9584`)

| Área | O que foi feito | Evidência |
|---|---|---|
| Áudio | drenagem de Opus até EOF, um sink PCM por falante, erros de decoder preservados | suíte + soak 8 h |
| WAV/manifesto | escrita transacional por geração, cobertura integral do PCM validada antes de publicar | mutações de manifesto testadas |
| R2 | identidade do arquivo amarrada ao descritor, manifesto remoto verificado | symlink/junction rejeitados antes do PUT |
| Watchdog | deadline global, taskkill com argv separado, Job Object | testado com Podman real |
| Sessão | stop single-flight, `stoppedAt` congelado, lock exclusivo | testes de concorrência |

### Podman real — Job Object (`baf9584`)

Bug encontrado e corrigido: o watchdog matava o `win-sshproxy.exe` no caminho de sucesso, e o
CLI passava a falhar com `connection refused` na chamada seguinte. Agora o job só é terminado
quando a operação falha. Validado 3× contra uma máquina descartável (Podman 6.0.2, WSL).

Evidência bruta em `D:\RPG\openrecapper-r7-evidence\`.

### Personagens — 2 commits (`ecc3f09`, `31ab0f2`)

- `/dm set|show|clear`: DM por servidor, com fallback do env.
- Rótulo **por fala**: timeline de trocas com timestamp, resolvida por segmento.
- Timeline semeada no início da sessão (o modo inicial nunca era registrado).
- Bridge de controle: webhook assinado (HMAC), timestamp do aperto da tecla, idempotente.

### App do GM — 4 commits (`f20a285`, `a375d5b`, `82d7821`, `40d3f72`)

- Electron com bandeja e atalhos globais.
- `/pair` + importação de setup em um paste.
- Captura de atalho estilo jogo (`Esc` cancela, `Backspace` desativa, F1–F24 sozinhas).
- HUD always-on-top com rótulo, cor, status e faixa de slots; NPC criado no HUD.
- Teclado numérico mapeado por tecla física (`num0`–`num9`, `numadd`, `numsub`, `nummult`,
  `numdiv`, `numdec`).

### Instalação e provisionamento — bot `1.4.0` / app `1.2.0`

- **NPC atômico**: o app manda um único `create` (`{ cmd: 'create', name, color, at, id }`)
  e o bot registra e ativa com o mesmo timestamp — um `add` sem `as` não pode mais
  acontecer. Requer bot 1.3.0.
- **Canal de controle autoprovisionado**: sem `CONTROL_CHANNEL_ID`, o `/pair` cria
  `#openrecapper-control` (privado), grava o id em `data/control-channel.json` e o
  bridge passa a ouvi-lo sem reiniciar.
- **Segredo autogerado**: sem `CONTROL_SECRET`, o boot gera 32 bytes hex em
  `data/control-secret` (0600); precedência env → arquivo → geração.
- **`--register` sem Node no host**: `node dist/index.js --register` dentro do
  container registra os slash commands e encerra antes do gateway.
- **Instalação sem suporte**: `setup.ps1` (`-Help`, `-WhatIf`) carrega a imagem tar,
  pergunta token/Application ID/Deepgram sem eco, cria `.env` com backup e sobe o
  container; `SETUP.md` guia a pessoa não técnica.
- **App**: segredo cifrado com `safeStorage` (keystore do SO) quando disponível;
  `secretPlain` só no fallback; IPC valida o remetente; nomes duplicados recusados.

## 4. Estado atual

| Item | Valor |
|---|---|
| `main` | Branch principal, publicado no `origin`; base do trabalho em `b87654a` (contagem em `git log`) |
| `stability/p0` | `baf9584` — só os 19 commits de estabilidade |
| `feat/character-mode` | `ecc3f09` — diff isolado das features de personagem |
| Bot | `1.4.0` (`package.json`); release traz a imagem em tar para `podman load` |
| App | `1.2.0` (`gm-app/package.json`), Electron 38 |
| Releases | `gm-app` (`OpenRecapper-GM-Setup-1.2.0.exe`) e bot `1.4.0` (imagem em tar) |
| Instalação | `setup.ps1` (`-Help`, `-WhatIf`) + `SETUP.md` para operador não técnico |
| Produção | imagem `localhost/openrecapper:<tag>`, container `openrecapper` |
| Montagens | `recordings/` e `data/` (obrigatórias) |
| Testes do bot | 137 checkmarks |
| Testes do app | 24 aceleradores + 13 lógica + 6 assinatura |

## 5. O que falta

Em ordem de impacto:

1. **Instalador tudo-em-um** — o NSIS já existe (`OpenRecapper-GM-Setup-1.1.0.exe`);
   falta um pacote que também leve o bot, sem depender de passos separados.
2. **Cenas / páginas de slots** — campanhas com mais de 9 vozes.
3. **Timeline para jogadores** — hoje só a DM troca de personagem no meio da sessão.
4. **Persistir NPCs criados no app** — hoje vivem no processo e somem no restart.
5. **Configuração em abas** — Setup/Roster/Atalhos/Avançado, como no `DESIGN.md`.
6. **Start/stop no app** — stop exige trava (duplo toque), porque encerra a gravação.
7. **R2 real** — upload nunca foi validado contra um bucket de verdade.
8. **Export/backup de config** e início automático com o Windows.

## 6. Limites conhecidos

- **Webhook é mão única.** O app mostra "enviado", não "aplicado". Estado real exigiria canal
  bidirecional (Tailscale ou similar).
- **Teclado numérico exige NumLock ligado.** Com NumLock desligado o Windows entrega
  `End`/`Arrow`, e o atalho registrado como `num1` não dispara.
- **Permissões do bot**: Gerenciar Canais (para o `/pair` criar o canal de controle), Gerenciar
  Webhooks (para criar o webhook) e Gerenciar Mensagens (para apagar os comandos do canal de
  controle). Sem Gerenciar Canais, o `/pair` explica e o caminho antigo (`CONTROL_CHANNEL_ID`)
  continua valendo.
- **O token do webhook passou pelo chat**; deve ser regenerado.
- **O segredo de controle** fica em `data/control-secret` (0600) quando não vem do env; no app
  é cifrado com `safeStorage` quando o SO oferece keystore, com fallback em texto puro avisado
  na UI.
- **R2 não configurado** no ambiente atual; a transcrição e os resumos funcionam sem ele.

## 7. Decisões de arquitetura

- **Timestamp vem de quem aperta a tecla**, não do bot. Assim, um pico de latência não desloca
  o rótulo; só afeta a legenda ao vivo.
- **Rótulo por início de segmento.** Uma fala que atravessa uma troca mantém o rótulo do começo.
- **Sucesso não mata processos.** O Job Object só é terminado quando a operação falha.
- **Configuração por servidor vence o env**, que continua como fallback.

## 8. Como rodar

Ver `README.md` (bot) e `gm-app/README.md` (app). Deploy típico:

```
podman build -t localhost/openrecapper:<tag> .
podman rm -f openrecapper
podman run -d --name openrecapper --restart unless-stopped \
  -v D:\RPG\openrecapper\recordings:/app/recordings \
  -v D:\RPG\openrecapper\data:/app/data \
  --env-file D:\RPG\openrecapper\.env \
  localhost/openrecapper:<tag>
```
