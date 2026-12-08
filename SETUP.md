# Instalando o OpenRecapper (sem suporte)

Este guia é para quem **nunca mexeu com Discord bot, Docker ou terminal**. São
quatro etapas: preparar os arquivos e as contas, criar o bot no site do Discord,
rodar **um script** no seu computador, e fazer o primeiro teste no servidor.

> Tempo estimado: 20 a 40 minutos (a maior parte é download). Depois de instalar,
> os comandos podem levar **até ~1 hora** para aparecer no Discord na primeira vez.

**Três palavras que aparecem o tempo todo:**

- **imagem** — o bot já pronto, num arquivo só (`openrecapper-image.tar`). Nada é
  compilado.
- **container** — essa imagem rodando. É o bot "ligado".
- **Podman** — o programa que liga e desliga o container para você.

> A analogia para aqui: o container não é um programa instalado no Windows. Ele
> roda dentro da máquina Linux que o Podman Desktop cria uma vez — e é por isso
> que o bot não aparece na lista de programas instalados, só nas configurações do
> Podman.

---

## O que você precisa antes de começar

1. **Windows** com [Podman Desktop](https://podman-desktop.io) instalado.
   - Baixe o instalador do Windows no botão **Download** do site, execute e siga
     **Next** até o fim.
   - **Reinicie o computador depois de instalar** — o Podman precisa disso para
     ligar a máquina virtual.
   - Abra o Podman Desktop **uma vez**. Se ele pedir para instalar o **WSL2**,
     aceite. Se aparecer erro de virtualização desabilitada, veja a tabela de
     falhas no fim deste guia.
   - Reserve **~5 GB livres** em disco: o download é 753 MB e a imagem ocupa mais
     que isso depois de carregada.
2. **Os arquivos**, todos numa pasta só (sugestão: `C:\OpenRecapper`):
   - `openrecapper-image.tar` (a imagem do bot, ~753 MB);
   - `setup.ps1` e `.env.example`;
   - `OpenRecapper-GM-Setup-1.2.0.exe` — só se você vai usar mesa de RPG.
3. **Conta no Discord** que seja dona do servidor, ou com a permissão
   **Gerenciar Servidor**. Sem isso os comandos `/record` e `/pair` são recusados.
4. **Conta na Deepgram** (<https://console.deepgram.com>). Tem crédito inicial;
   depois é cobrado por uso. Se o crédito acabar, a transcrição para e o resto
   continua funcionando.

### De onde baixar cada arquivo

Tudo sai da mesma página: <https://github.com/EvelynLimaB/openrecapper/releases>.
"*Assets*" é a lista de arquivos que abre embaixo de cada versão.

| Versão | Arquivo | Para quê |
| --- | --- | --- |
| `v1.4.0` | `openrecapper-setup.zip` | contém `setup.ps1` e `.env.example` |
| `v1.4.0` | `openrecapper-image.tar` | o bot (753 MB) |
| `v1.2.0-gm-app` | `OpenRecapper-GM-Setup-1.2.0.exe` | só para mesas de RPG |

Links diretos:

- setup: <https://github.com/EvelynLimaB/openrecapper/releases/download/v1.4.0/openrecapper-setup.zip>
- imagem: <https://github.com/EvelynLimaB/openrecapper/releases/download/v1.4.0/openrecapper-image.tar>
- app: <https://github.com/EvelynLimaB/openrecapper/releases/download/v1.2.0-gm-app/OpenRecapper-GM-Setup-1.2.0.exe>

**Monte a pasta assim:**

1. Crie a pasta `C:\OpenRecapper`.
2. Baixe o `openrecapper-setup.zip`, clique com o botão direito → **Extrair tudo** e
   escolha `C:\OpenRecapper` como destino.
3. Baixe o `openrecapper-image.tar` e **mova** para `C:\OpenRecapper`. **Não**
   extraia e não abra o `.tar` — ele é usado como está.

**Critério:** ao abrir `C:\OpenRecapper`, você vê lado a lado `setup.ps1`,
`.env.example` e `openrecapper-image.tar`.

> Os arquivos acima são publicados nessa página de releases. O código-fonte do
> projeto fica em outro repositório — quem só quer instalar não precisa dele.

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
2. Leve o PowerShell até a pasta dos arquivos. Digite `cd ` **com espaço no fim** e
   arraste a pasta para a janela, ou digite o caminho:

   ```powershell
   cd "C:\OpenRecapper"
   ```

   Aperte Enter. **Critério:** o começo da linha passa a terminar em
   `...\OpenRecapper>`. Se continuar em `C:\Users\seu-nome>`, o caminho não entrou.

3. Rode o script — na primeira vez, **só este comando**:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1
   ```

   Se der erro, **não feche a janela**: o texto vermelho é o diagnóstico.

   Alternativa: clique com o botão direito em `setup.ps1` → **Mostrar mais opções**
   → **Executar com PowerShell**. No Windows 11 esse item nem sempre aparece, por
   isso o caminho acima é o recomendado.

   As duas linhas abaixo são **opcionais** — servem para ver as opções e simular a
   instalação sem alterar nada:

   ```powershell
   powershell -NoProfile -File setup.ps1 -Help
   powershell -NoProfile -File setup.ps1 -WhatIf
   ```

4. O script pergunta, **uma de cada vez**, o token, o Application ID e a chave
   Deepgram. **Nada aparece na tela enquanto você cola** — é intencional; cole com
   `Ctrl+V` e aperte Enter. Se já existir um `.env`, ele mostra "(Enter mantém o
   valor atual)" e você pode só apertar Enter.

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
   **Critério:** reinicie o computador, abra uma janela nova do PowerShell (menu
   Iniciar) e rode `podman ps`. Deve aparecer um container chamado `openrecapper`
   com status `Up` — em português, "Em execução".

---

## Parte 3 — Primeiro uso no Discord

1. Crie dois canais de **texto** no servidor: clique no **+** ao lado de uma
   categoria → **Canal de texto**.
   - `legendas` — minúsculo, sem acento;
   - `transcrição` — exatamente assim, com acento (é o padrão do `.env`).

   O `#` é só como o Discord exibe o canal; não digite ele no nome. Se preferir
   outros nomes, ajuste `LIVE_CAPTIONS_CHANNEL_NAME` e `TRANSCRIPT_CHANNEL_NAME` no
   `.env`. Sem `#legendas`, o bot avisa e continua gravando.
2. **Conecte-se** ao canal de voz. Depois, num canal de **texto**, digite `/record`
   e **não** aperte Enter ainda: o Discord abre dois campos.
   - escolha o canal de voz na primeira lista;
   - escolha o nome da mesa na segunda.

   A forma escrita do comando é `/record channel:<canal> name:<mesa>`; os `<...>`
   não se digitam — servem só para indicar o que vai ali.

   A segunda lista vem de `RECORD_MEETING_NAMES` no `.env`, que por padrão traz só
   `UNNAMED-MEETING`. Para usar o nome da sua mesa:
   1. abra `C:\OpenRecapper\.env` com o **Bloco de Notas** (botão direito →
      **Abrir com** → Bloco de Notas);
   2. troque a linha por `RECORD_MEETING_NAMES=UNNAMED-MEETING,MinhaMesa`
      (vírgula, sem espaço);
   3. salve e rode o `setup.ps1` de novo. O `.env` existente é **preservado** — o
      script só atualiza as três credenciais, e você pode apertar Enter em cada
      uma para manter o valor atual.

   **Critério:** depois de recriar o container, `/record` mostra `MinhaMesa` na
   segunda lista.
3. Fale normalmente. As legendas aparecem em `#legendas`; a primeira vez pode
   demorar alguns segundos.
4. Digite `/stop`, escolha o canal de voz na lista e envie. O bot encerra, transcreve
   e posta o link da gravação e, se a transcrição estiver pronta, o resumo. Os
   arquivos ficam em `recordings\`.

> Se ninguém falar por cerca de **20 minutos**, o bot sai e encerra sozinho. O
> tempo é configurável em `SILENCE_TIMEOUT_MINUTES` (0 desliga esse limite).

### Ligar o app do GM (opcional, para mesas de RPG)

1. Instale o `OpenRecapper-GM-Setup-1.2.0.exe` e abra. Se o Windows mostrar
   "O Windows protegeu o seu PC", clique em **Mais informações** →
   **Executar assim mesmo**. O app fica na bandeja do sistema, perto do relógio
   (pode estar escondido no **^**).
2. No Discord, rode **`/pair`** num canal de texto. Você precisa ser dono do
   servidor ou ter **Gerenciar Servidor**.
3. O bot cria o canal privado **`#openrecapper-control`** (só o bot e você veem) e
   responde com um **código** de uma linha.
4. Na janela do app, clique em **Import**, cole o código e confirme.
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
| O Podman pede WSL2 ou fala em virtualização | Aceite instalar o WSL2. Se disser que a virtualização está desabilitada, reinicie e ative **Virtualization** (Intel) ou **SVM** (AMD) na BIOS — sem isso o Podman não liga a máquina virtual. |
| "A imagem ... não existe" | Confirme que `openrecapper-image.tar` está na mesma pasta do `setup.ps1`. Se o erro citar outra tag, veja o nome real com `podman images`. |
| "o registro dos comandos falhou" | Token ou Application ID errado. Rode o script de novo e cole os valores atuais quando ele perguntar. |
| Não sei onde digitar os comandos `podman ...` | Menu Iniciar → `PowerShell` → Enter. Pode ser de qualquer pasta. |
| O Windows bloqueou o instalador do app | Clique em **Mais informações** → **Executar assim mesmo**. |
| Container para logo em seguida | `podman logs --tail 50 openrecapper`. Erros comuns: `Missing required env vars` (faltou algo no `.env`) ou token inválido (gere um novo no portal e rode o script de novo). |
| `/record` não aparece no Discord | Os comandos globais podem levar até ~1 hora para propagar na primeira vez. Reinicie o app do Discord. |
| `/record` diz que falta permissão | Você precisa ser dono do servidor ou ter **Gerenciar Servidor**, ou receber acesso com `/record-access grant` de um admin. |
| `/record` não deixa escolher o nome da mesa | A lista vem de `RECORD_MEETING_NAMES` no `.env`. Ajuste, salve e rode o `setup.ps1` de novo (o `.env` é preservado). |
| Bot entra mas não grava áudio | Faltou **Connect/Speak** nas permissões do convite; convide de novo com a URL do passo 1.5. |
| `/pair` diz que faltam permissões | Dê **Manage Channels** e **Manage Webhooks** ao bot, ou crie um canal privado e coloque `CONTROL_CHANNEL_ID=<id>` no `.env`. Para copiar o ID: Configurações do Discord → **Avançado** → ligue **Modo Desenvolvedor**; depois clique com o botão direito no canal → **Copiar ID**. |
| Já tinha o bot instalado antes desta versão | O convite antigo não dava **Manage Channels**/**Manage Webhooks**. Reconvide com a URL do passo 1.5, ou crie o canal de controle à mão (linha do `/pair` acima). |
| Bot some depois de reiniciar o PC | Ative **Start at login** no Podman Desktop (Parte 2, passo 5). |
| Quero ver/editar a configuração | Abra `.env` com o Bloco de Notas e edite. Depois rode o `setup.ps1` de novo: ele faz backup (`.env.bak-<data>`), mantém o que você mudou e só reescreve as três credenciais. |

### Onde ficam as coisas

- **`.env`** — configuração e segredos (backups: `.env.bak-<data>`).
- **`data\`** — estado do bot: agendamentos, DM por servidor, canal de controle e o
  segredo gerado automaticamente (`data\control-secret`).
- **`recordings\`** — áudios e transcrições.
- **Container**: `podman logs --tail 50 openrecapper`, `podman restart openrecapper`,
  `podman stop openrecapper`.

> Backup: copiar `data\` e `recordings\` é suficiente. **Não** publique `.env`,
> `.env.bak-*` nem `data\control-secret`.
