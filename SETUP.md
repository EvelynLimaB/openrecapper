# Instalando o OpenRecapper (sem suporte)

Este guia é para quem **nunca mexeu com Discord bot, Docker ou terminal**. São três
partes: baixar os arquivos, criar o bot no site do Discord, e rodar **um script** no
seu computador que faz o resto.

> Tempo estimado: 20 a 40 minutos (a maior parte é download). Depois de instalar,
> os comandos podem levar **até ~1 hora** para aparecer no Discord na primeira vez.

**Três palavras que aparecem o tempo todo:**

- **imagem** — o bot já pronto, num arquivo só (`openrecapper-image.tar`). Nada é
  compilado.
- **container** — essa imagem rodando. É o bot "ligado".
- **Podman** — o programa que liga e desliga o container para você.

> A analogia para aqui: container **não** é uma máquina virtual. Ele usa o seu
> próprio Windows, e é por isso que o bot não aparece na lista de programas
> instalados.

---

## O que você precisa antes de começar

1. **Windows** com [Podman Desktop](https://podman-desktop.io) instalado.
   - Abra o Podman Desktop **uma vez** e aceite criar a máquina virtual quando ele
     pedir. Isso pode demorar alguns minutos. Depois pode fechar a janela.
2. **Os arquivos**, todos na mesma pasta no seu computador:
   - `openrecapper-image.tar` (a imagem do bot, ~753 MB);
   - `setup.ps1` e `.env.example`;
   - `OpenRecapper-GM-Setup-1.2.0.exe` — só se você vai usar mesa de RPG.
3. **Conta no Discord** que seja dona do servidor, ou com a permissão
   **Gerenciar Servidor**. Sem isso os comandos `/record` e `/pair` são recusados.
4. **Conta na Deepgram** (<https://console.deepgram.com>). Tem crédito inicial;
   depois é cobrado por uso. Se o crédito acabar, a transcrição para e o resto
   continua funcionando.

### De onde baixar cada arquivo

Página de releases: <https://github.com/EvelynLimaB/openrecapper/releases>

- **Bot** — abra a release **`v1.4.0`** → em *Assets*, baixe
  `openrecapper-image.tar`.
- **Script** — baixe o ZIP do projeto:
  <https://github.com/EvelynLimaB/openrecapper/archive/refs/heads/main.zip>.
  Descompacte e use o `setup.ps1` e o `.env.example` da raiz. (O `.tar` **não** vem
  nesse ZIP — são dois downloads.)
- **App do GM** — abra a release **`v1.2.0-gm-app`** → baixe
  `OpenRecapper-GM-Setup-1.2.0.exe`.

Deixe o `.tar` na **mesma pasta** do `setup.ps1`, senão o script não acha a imagem.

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
4. Em **General Information**, copie o **Application ID** — é o número no topo da
   página, logo abaixo do nome do app. É o mesmo valor que o `.env` chama de
   `DISCORD_CLIENT_ID`.
5. Em **OAuth2 → URL Generator**:
   - em **Scopes**, marque `bot` e `applications.commands`;
   - em **Bot Permissions**, marque:
     `View Channels`, `Send Messages`, `Read Message History`, `Attach Files`,
     `Embed Links`, `Manage Channels`, `Manage Webhooks`, `Connect`, `Speak`;
   - copie a URL gerada no fim da página, abra no navegador, escolha o servidor e
     autorize.
   - **Critério de sucesso:** o bot aparece na lista de membros do servidor (vai
     ficar offline até você rodar o script, na Parte 2).
   - **Manage Channels** e **Manage Webhooks** servem só para o `/pair` criar o
     canal privado e o webhook sozinho. Sem elas dá para criar o canal à mão, e o
     próprio `/pair` explica como.
6. Crie uma chave na Deepgram: <https://console.deepgram.com> → **API Keys** →
   **Create Key** → copie.

Você agora tem três valores: **token do bot**, **Application ID** e **chave
Deepgram**. Não cole nenhum deles em canal público.

---

## Parte 2 — Rodar o script

1. Abra o **PowerShell**: menu Iniciar → digite `PowerShell` → Enter.
   (Serve o PowerShell normal; não precisa ser administrador.)
2. Leve o PowerShell até a pasta dos arquivos:

   ```powershell
   cd "C:\caminho\da\pasta"
   ```

   Dica: em vez de digitar o caminho, arraste a pasta para dentro da janela do
   PowerShell e aperte Enter. **Critério:** a linha de comando passa a mostrar o
   caminho da pasta.

3. Rode o script:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1
   ```

   Alternativa: clique com o botão direito em `setup.ps1` → **Mostrar mais opções**
   → **Executar com PowerShell**. No Windows 11 esse item nem sempre aparece, por
   isso o caminho acima é o recomendado.

   Quer só ver o que ele faria, sem alterar nada?

   ```powershell
   powershell -NoProfile -File setup.ps1 -Help
   powershell -NoProfile -File setup.ps1 -WhatIf
   ```

4. O script pergunta, **uma de cada vez**, o token, o Application ID e a chave
   Deepgram. **Nada aparece na tela enquanto você cola** — é intencional; cole com
   `Ctrl+V` e aperte Enter.

O script então:

| Etapa | O que acontece | Como saber que deu certo |
| --- | --- | --- |
| podman | confere se o Podman está instalado | `ok podman encontrado` |
| imagem | carrega `openrecapper-image.tar` | `ok imagem carregada` |
| `.env` | cria o arquivo de configuração | `ok .env criado` |
| pastas | cria `data\` e `recordings\` | `ok criada ...` |
| container | sobe o bot com reinício automático | `ok container em execucao` |
| comandos | registra os comandos do Discord | `ok comandos registrados` |

No fim ele imprime os próximos passos. **Os valores que você digitou nunca são
mostrados de novo.**

5. **Faça o bot voltar sozinho depois de reiniciar o PC.** O container tem
   reinício automático, mas a máquina virtual do Podman só sobe se o Podman
   Desktop iniciar junto com o Windows: nas configurações do Podman Desktop,
   procure **Start at login** (iniciar com o Windows) e ative.
   **Critério:** reinicie o computador e rode `podman ps` — deve aparecer um
   container chamado `openrecapper` com status `Up`.

---

## Parte 3 — Primeiro uso no Discord

1. Crie dois canais de texto no servidor: **`#legendas`** e **`#transcrição`**.
   São os nomes padrão; se preferir outros, ajuste `LIVE_CAPTIONS_CHANNEL_NAME` e
   `TRANSCRIPT_CHANNEL_NAME` no `.env`. Se `#legendas` não existir, o bot avisa e
   continua gravando.
2. Entre num **canal de voz** e rode o comando completo:

   ```
   /record channel:<canal de voz> name:<nome da mesa>
   ```

   Os dois campos são **obrigatórios** — o Discord não deixa enviar sem eles.
   O campo `name` é uma **lista**, montada a partir de `RECORD_MEETING_NAMES` no
   `.env` (o padrão traz só `UNNAMED-MEETING`). Para usar o nome da sua mesa:
   abra o `.env` no Bloco de Notas, troque a linha por
   `RECORD_MEETING_NAMES=UNNAMED-MEETING,MinhaMesa` (vírgula, sem espaço), salve e
   rode o `setup.ps1` de novo — ele recria o container e registra os comandos com a
   lista nova.
3. Fale normalmente. As legendas aparecem em `#legendas`; a primeira vez pode
   demorar alguns segundos.
4. Rode `/stop channel:<canal de voz>` para encerrar. O bot posta o link da
   gravação e, se a transcrição estiver pronta, o resumo. Os arquivos ficam em
   `recordings\`.

> Se ninguém falar por cerca de **20 minutos**, o bot sai e encerra sozinho. O
> tempo é configurável em `SILENCE_TIMEOUT_MINUTES` (0 desliga esse limite).

### Ligar o app do GM (opcional, para mesas de RPG)

1. Instale o `OpenRecapper-GM-Setup-1.2.0.exe` que você baixou na etapa dos
   arquivos e abra. Ele fica na bandeja do sistema, perto do relógio.
2. No Discord, rode **`/pair`** num canal de texto. Você precisa ser dono do
   servidor ou ter **Gerenciar Servidor**.
3. O bot cria o canal privado **`#openrecapper-control`** (só o bot e você veem) e
   responde com um **código** de uma linha.
4. No app: **Import** → cole o código → confirme.
5. Pronto: os atalhos do app trocam o personagem que está falando, e as legendas
   saem com o nome certo.

| Atalho | Ação |
| --- | --- |
| `Ctrl+Alt+0` | voltar para o Mestre/Narrador |
| `Ctrl+Alt+1` … `Ctrl+Alt+9` | personagem no slot 1–9 |
| `Ctrl+Alt+N` | criar um NPC |
| `Ctrl+Alt+R` | reenviar o último comando que falhou |

O código funciona como uma senha: não publique. Se vazar, rode `/pair` de novo.
Para trocar também o segredo, apague `data\control-secret`, reinicie o container
(`podman restart openrecapper`) e rode `/pair` de novo — sem o reinício o segredo
antigo continua valendo.

---

## Se algo falhar

| Sintoma | O que fazer |
| --- | --- |
| "podman não foi encontrado" | Instale o Podman Desktop, abra uma vez, feche e abra o PowerShell de novo. |
| "A imagem ... não existe" | Confirme que `openrecapper-image.tar` está na mesma pasta do `setup.ps1`. Se o erro citar outra tag, veja o nome real com `podman images`. |
| "o registro dos comandos falhou" | Token ou Application ID errado. Rode o script de novo e cole os valores atuais quando ele perguntar. |
| Não sei onde digitar os comandos `podman ...` | Menu Iniciar → `PowerShell` → Enter. Pode ser de qualquer pasta. |
| Container para logo em seguida | `podman logs --tail 50 openrecapper`. Erros comuns: `Missing required env vars` (faltou algo no `.env`) ou token inválido (gere um novo no portal e rode o script de novo). |
| `/record` não aparece no Discord | Os comandos globais podem levar até ~1 hora para propagar na primeira vez. Reinicie o app do Discord. |
| `/record` diz que falta permissão | Você precisa ser dono do servidor ou ter **Gerenciar Servidor**, ou receber acesso com `/record-access grant` de um admin. |
| `/record` não deixa escolher o nome da mesa | A lista vem de `RECORD_MEETING_NAMES` no `.env`. Ajuste, salve e rode o `setup.ps1` de novo. |
| Bot entra mas não grava áudio | Faltou **Connect/Speak** nas permissões do convite; convide de novo com a URL do passo 1.5. |
| `/pair` diz que faltam permissões | Dê **Manage Channels** e **Manage Webhooks** ao bot, ou crie um canal privado e coloque `CONTROL_CHANNEL_ID=<id>` no `.env`. Para copiar o ID: Configurações do Discord → **Avançado** → ligue **Modo Desenvolvedor**; depois clique com o botão direito no canal → **Copiar ID**. |
| Bot some depois de reiniciar o PC | Ative **Start at login** no Podman Desktop (Parte 2, passo 5). |
| Quero ver/editar a configuração | Abra `.env` com o Bloco de Notas. Depois de editar, rode o `setup.ps1` de novo (ele faz backup do `.env` como `.env.bak-<data>`). |

### Onde ficam as coisas

- **`.env`** — configuração e segredos (backups: `.env.bak-<data>`).
- **`data\`** — estado do bot: agendamentos, DM por servidor, canal de controle e o
  segredo gerado automaticamente (`data\control-secret`).
- **`recordings\`** — áudios e transcrições.
- **Container**: `podman logs --tail 50 openrecapper`, `podman restart openrecapper`,
  `podman stop openrecapper`.

> Backup: copiar `data\` e `recordings\` é suficiente. **Não** publique `.env`,
> `.env.bak-*` nem `data\control-secret`.
