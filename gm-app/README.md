# OpenRecapper GM App

App de bandeja para o mestre: um atalho global troca o rótulo do speaker na gravação
em andamento, sem passar pelo gateway do Discord (a latência do gateway atrasaria o
rótulo em centenas de ms).

Cada tecla monta um comando assinado e faz `POST` no webhook de um canal privado:

```
ocr:<b64url(json)>.<b64url(hmac_sha256(b64url(json), CONTROL_SECRET))>
json = { "v": 1, "cmd": "as" | "add", "name": "...", "at": <epoch ms do aperto>, "id": "<uuid>", "color"?: "#RRGGBB" }
```

O campo `at` é o instante do **aperto da tecla**, não o da entrega: atraso de rede
move a mensagem, nunca o rótulo. O `id` torna o envio idempotente, então reenviar o
mesmo comando (com o mesmo `at`) é seguro.

## Requisitos

- Windows 10/11 (testado), ou qualquer sistema com Electron.
- Node.js 20+ para instalar e rodar os testes.
- Um webhook de um canal **privado** e o `CONTROL_SECRET` do bot.

## Instalar

```powershell
cd gm-app
npm install
```

O `npm install` baixa o Electron (~136 MB de zip, ~324 MB descompactado em
`node_modules/electron/dist`).

Se o npm novo bloquear o postinstall do Electron (`install-scripts` /
`ignore-scripts`), `npm start` falha com *"Electron failed to install correctly"*.
Rode o download manualmente:

```powershell
node node_modules/electron/install.js     # ou: npm install-scripts approve electron
```

## Rodar

```powershell
npm start
```

A janela abre em 380×560. Fechar a janela **não** encerra o app: ele continua na
bandeja para os atalhos seguirem funcionando. Para sair de verdade, use
**Sair** no menu da bandeja.

## Configurar

Na janela, seção **Configuração**:

1. **Webhook URL** — a URL completa do webhook do canal privado
   (`https://discord.com/api/webhooks/<id>/<token>`). Só `https://` é aceito
   (`http://` apenas em `localhost`, para testes locais).
2. **Secret** — o mesmo `CONTROL_SECRET` configurado no bot. O campo é do tipo
   senha; depois de salvo ele **nunca volta** para a interface (fica só no
   processo main). Deixe vazio para manter o secret atual.
3. **Sempre no topo** — mantém a janela acima das outras.
4. **Salvar**.

O arquivo fica em `%APPDATA%\ocr-gm-app\config.json` (o `userData` do Electron) e é
gravado de forma atômica (arquivo temporário + `fsync` + `rename`). Se o JSON estiver
corrompido, ele é movido para `config.json.bak` e o app sobe com os padrões.

Também há o checkbox **Sempre no topo**, editável direto (salva na hora).

## Roster

- **+ Adicionar slot** cria o próximo slot livre (1–9) com uma cor da paleta.
- Editar o nome de um slot e sair do campo (ou Enter) salva na hora.
- **ativar** marca o slot como ativo (destacado; a bandeja mostra `●`).
- **×** remove o slot (é preciso manter ao menos um).

Os atalhos são registrados para os slots que existem: um slot 1 e 5 gera
`Ctrl+Alt+1` e `Ctrl+Alt+5`, sem sequestrar `Ctrl+Alt+2..4` de outros apps.

## HUD

Uma janela separada (420×160, sem moldura, translúcida, sempre no topo) mostra
durante a mesa o rótulo atual com a cor do slot, o status do último envio
(`enviando…`, `enviado`, `erro: …`) e a faixa dos slots.

- Abra com **Mostrar HUD** na bandeja, ou com qualquer atalho de slot.
- Usa `showInactive()`: não rouba o foco do Discord/VTT.
- Some sozinha depois de `hud.hideAfterMs` (padrão 3 s); cada atualização
  reinicia o contador.
- `Ctrl+Alt+N` abre o campo de NPC **no HUD**: **Enter** cria (`add` + `as`) e já
  seleciona, **Esc** cancela. Enquanto o campo está aberto o auto-hide para.
- Posição (`bottom-right`, `bottom-left`, `top-right`, `top-left`), tempo (1–10 s)
  e liga/desliga ficam na seção **HUD** da janela e no item **HUD ativo** da
  bandeja. Com o HUD desligado os atalhos continuam funcionando igual.

## Teclado numérico

`Ctrl+Alt+num1..num9`, `numdec`, `numadd`, `numsub`, `nummult` e `numdiv` são
atalhos distintos dos dígitos da linha de cima. **Mantenha o NumLock ligado**:
com ele desligado o Windows entrega `End`/`Seta`/`Delete` em vez do número, e a
combinação pode não chegar ao registro global.

## Atalhos

| Atalho          | Ação                                                                    |
| --------------- | ----------------------------------------------------------------------- |
| `Ctrl+Alt+0`    | `as` com nome `DM` (o bot traduz para o modo DM)                        |
| `Ctrl+Alt+1..9` | `as <nome do slot>`                                                     |
| `Ctrl+Alt+N`    | abre o campo de novo NPC; **Enter** cria (`add` com cor automática) e já envia `as`; **Esc** cancela |
| `Ctrl+Alt+R`    | reenvia o último comando **com o mesmo `at`/`id`** (útil após falha de rede) |

Se um atalho já estiver em uso por outro programa, os outros continuam sendo
registrados e a janela mostra o nome do que falhou (`Atalho não registrado`).

## Verificações

```powershell
node test-sign.js          # 6 asserções do assinador
node --check main.js
node --check preload.js
node --check renderer.js
node --check hud-renderer.js
node --check hud-preload.js
node test-accelerator.js   # captura, incluindo numpad
node test-app-logic.js     # /pair, atalhos, migração de config (HUD)
node test-sign.js
npx electron --version     # smoke test sem abrir a janela
```

## Segurança

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.
- O preload expõe só `window.gm` (getState / saveConfig / activateSlot / createNpc /
  resend / hide / dois listeners).
- O renderer não tem `require`, não abre rede (CSP `connect-src 'none'`) e não usa
  `innerHTML` com dados de config.
- Navegação e popups são bloqueados; DevTools não são abertos.
- O secret nunca é escrito em log, nem enviado para o renderer.
- O ícone da bandeja é gerado em runtime (PNG montado com `zlib`), sem asset binário.

## Estrutura

```
gm-app/
  package.json    scripts start/test, electron como devDependency
  main.js         janela, bandeja, globalShortcut, config, envio, assinador
  preload.js      contextBridge (window.gm)
  index.html      UI + CSS
  hud.html        HUD (janela separada, sem moldura)
  hud-renderer.js lógica do HUD (sem Node)
  hud-preload.js  bridge mínimo do HUD (window.hud)
  renderer.js     lógica da UI (sem Node)
  test-sign.js    6 asserções do assinador
```

## Limitações conhecidas

- O bot precisa de permissão para apagar a mensagem do webhook no canal privado
  (o bridge apaga para não poluir). Sem isso o comando ainda funciona, só sobra a
  mensagem.
- `Ctrl+Alt+...` pode colidir com atalhos de GPU/Overlay (NVIDIA, Discord, Teams).
  O app informa qual falhou.
- Teclados ABNT2: o app registra atalhos por tecla física (`Control+Alt+1` é o
  dígito 1, não o `!`), então não depende do layout de teclado.
