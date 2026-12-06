# Instalando o OpenRecapper (sem suporte)

Este guia é para quem **nunca mexeu com Discord bot, Docker ou terminal**. São dois
momentos: uma parte no site do Discord (criar a "aplicação" do bot) e uma parte no
seu computador, rodando **um script** que faz o resto.

> Tempo estimado: 15 a 20 minutos. A parte de esperar é o download da imagem.

---

## O que você precisa antes de começar

1. **Windows** com [Podman Desktop](https://podman-desktop.io) instalado.
   - Abra o Podman Desktop **uma vez** e aceite criar a máquina virtual quando ele
     pedir. Isso pode demorar alguns minutos. Depois pode fechar a janela.
2. A pasta do OpenRecapper, que já contém:
   - `openrecapper-image.tar` (a imagem pronta do bot);
   - `setup.ps1`;
   - `.env.example`.
3. Uma conta gratuita na [Deepgram](https://console.deepgram.com) (transcrição).
4. Uma conta no Discord (a mesma que vai usar o bot).

---

## Parte 1 — Criar o bot no Discord

1. Abra <https://discord.com/developers/applications> e clique em **New Application**.
   Dê um nome (ex.: `OpenRecapper`) e confirme.
2. No menu da esquerda, **Bot** → **Reset Token** → **Copy**.
   O token aparece **uma única vez**. Cole num lugar seguro por alguns minutos:
   o script vai pedir.
3. Ainda em **Bot**, role até **Privileged Gateway Intents** e ligue
   **MESSAGE CONTENT INTENT**. Sem isso o bot não lê nem resume as falas.
   Salve (**Save Changes**).
4. Em **General Information**, copie o **Application ID** (só números).
5. Ainda em **General Information**, em **Install Link**, selecione
   **Discord Provided Link** e salve. Isso libera o botão de convite.
6. Vá em **OAuth2 → URL Generator**:
   - em **Scopes**, marque `bot` e `applications.commands`;
   - em **Bot Permissions**, marque:
     `View Channels`, `Send Messages`, `Read Message History`,
     `Manage Channels`, `Manage Webhooks`, `Connect`, `Speak`;
   - copie a URL gerada no fim da página, abra no navegador, escolha o servidor e
     autorize.
   - **Manage Channels** é o que permite o `/pair` criar o canal privado sozinho.
     Se você não quiser dar essa permissão, funciona igual, mas o canal terá de ser
     criado à mão (o próprio `/pair` explica).
7. Crie uma chave na Deepgram: <https://console.deepgram.com> → **API Keys** →
   **Create Key** → copie.

Você agora tem três valores: **token do bot**, **Application ID** e **chave
Deepgram**. Não cole nenhum deles em canal público.

---

## Parte 2 — Rodar o script

1. Abra a pasta do OpenRecapper.
2. Clique com o botão direito em `setup.ps1` → **Executar com PowerShell**.
   Se o Windows bloquear, abra o **PowerShell** na pasta e rode:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1
   ```

   Quer só ver o que ele faria, sem alterar nada?

   ```powershell
   powershell -NoProfile -File setup.ps1 -Help
   powershell -NoProfile -File setup.ps1 -WhatIf
   ```

3. O script pergunta, **uma de cada vez**, o token, o Application ID e a chave
   Deepgram. **Nada aparece na tela enquanto você cola** — é intencional; cole com
   `Ctrl+V` e aperte Enter.

O script então:

| Etapa | O que acontece | Como saber que deu certo |
| --- | --- | --- |
| podman | confere se o Podman está instalado | `ok podman encontrado` |
| imagem | carrega `openrecapper-image.tar` | `ok imagem carregada` |
| `.env` | cria o arquivo de configuração | `ok .env criado` |
| pastas | cria `data\` e `recordings\` | `ok criada ...` |
| container | sobe o bot sozinho no boot do PC | `ok container em execucao` |
| comandos | registra os comandos do Discord | `ok comandos registrados` |

No fim ele imprime os próximos passos. **Os valores que você digitou nunca são
mostrados de novo.**

---

## Parte 3 — Primeiro uso no Discord

1. Entre num **canal de voz** do servidor e rode **`/record`**.
   - O bot entra na chamada e começa a gravar.
   - A primeira vez pode demorar alguns segundos.
2. Fale normalmente. As legendas aparecem no canal de texto `#legendas` (se ele
   não existir, o bot avisa e continua gravando).
3. Rode **`/stop`** (ou saia do canal e o bot sai sozinho após um tempo).
   O bot posta o link da gravação e, se a transcrição estiver pronta, o resumo.

### Ligar o app do GM (opcional, para mesas de RPG)

1. Rode **`/pair`** num canal de texto do servidor.
2. O bot cria o canal privado **`#openrecapper-control`** (só o bot e você veem) e
   responde com um **código** de uma linha.
3. Abra o app do GM → **Import** → cole o código.
4. Pronto: os atalhos do app trocam o personagem que está falando, e as legendas
   saem com o nome certo.

O código funciona como uma senha: não publique. Se vazar, rode `/pair` de novo
(e, se quiser, apague `data/control-secret` antes para gerar outro segredo).

---

## Se algo falhar

| Sintoma | O que fazer |
| --- | --- |
| "podman não foi encontrado" | Instale o Podman Desktop, abra uma vez, feche e abra o PowerShell de novo. |
| "A imagem ... não existe" | Confirme que `openrecapper-image.tar` está na mesma pasta do `setup.ps1` e rode de novo. |
| "o registro dos comandos falhou" | Token ou Application ID errado. Rode o script de novo e cole os valores atuais quando ele perguntar. |
| Container para logo em seguida | `podman logs --tail 50 openrecapper`. Erros comuns: `Missing required env vars` (faltou algo no `.env`) ou token inválido (gere um novo no portal e rode o script de novo). |
| `/record` não aparece no Discord | Os comandos globais podem levar até ~1 hora para propagar na primeira vez. Reinicie o app do Discord. |
| Bot entra mas não grava áudio | Faltou **Connect/Speak** nas permissões do convite; convide de novo com a URL do passo 1.6. |
| `/pair` diz que faltam permissões | Dê **Manage Channels** ao bot, ou crie um canal privado e coloque `CONTROL_CHANNEL_ID=<id>` no `.env` (veja abaixo). |
| Quero ver/editar a configuração | Abra `.env` com o Bloco de Notas. Depois de editar, recrie o container: `podman rm -f openrecapper` e rode o script de novo (ele faz backup do `.env`). |

### Onde ficam as coisas

- **`.env`** — configuração e segredos (backups: `.env.bak-<data>`).
- **`data\`** — estado do bot: agendamentos, DM por servidor, canal de controle e o
  segredo gerado automaticamente (`data\control-secret`).
- **`recordings\`** — áudios e transcrições.
- **Container**: `podman logs --tail 50 openrecapper`, `podman restart openrecapper`,
  `podman stop openrecapper`.

> Backup: copiar `data\` e `recordings\` é suficiente. **Não** publique `.env`,
> `.env.bak-*` nem `data\control-secret`.
