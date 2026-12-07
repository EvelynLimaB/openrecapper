# OpenRecapper GM — desenho alvo

Este documento descreve para onde o app do GM deve ir, o que já existe hoje e o
que ainda falta. Ele parte da análise do estado atual (uma janela de configuração
com atalhos digitados à mão) e termina num desenho de mesa: HUD de jogo,
configuração em abas, captura de atalhos, cenas, bandeja e instalador.

## 1. Análise — as oito lacunas

1. **Atalho digitado em campo de texto.** O usuário precisa lembrar e digitar
   `Control+Alt+1`. Erros de digitação viram atalhos inválidos ou duplicados, e
   não há como descobrir a combinação apertando as teclas.
2. **Sem HUD.** O app não mostra na tela, durante a mesa, qual rótulo está no ar,
   nem os slots disponíveis. O GM depende da janela de configuração aberta.
3. **NPC na janela de configuração.** Criar NPC abre um diálogo dentro da janela
   principal, que costuma estar atrás do palco/jogo.
4. **Sem cenas.** Não existe agrupamento de slots por cena (combate, social,
   cidade…). Cinco slots viram nove e a faixa fica lotada.
5. **Sem confirmação do bot.** O app mostra “Enviado”, mas não há canal de volta
   confirmando que o bot aplicou o comando.
6. **Sem start de gravação.** Não há como iniciar/parar a gravação pelo app; só
   trocar rótulo.
7. **Sem instalador.** É preciso Node + `npm start` na máquina do GM.
8. **Sem export.** Configuração e roster não podem ser exportados/importados
   como arquivo (só o `ocrpair:` do `/pair`).

## 2. Desenho alvo

### 2.1 HUD (janela separada)

Uma segunda `BrowserWindow`, sempre visível durante a mesa:

- **Frameless** e `alwaysOnTop`, sem barra de título; arrastável pela faixa.
- Tamanho pequeno, cantos arredondados, fundo escuro translúcido; a **altura
  acompanha o número de slots** (a faixa não deixa espaço vazio nem corta o
  último slot).
- **Some sozinho em 3 s** depois de mostrar um envio (fade/`setOpacity`), e volta
  ao apertar um atalho.
- Mostra: **rótulo atual**, **cor do slot**, **faixa dos slots** (1..9 com o ativo
  destacado), **status** (enviado / erro / pendente) e, com mais de uma cena, a
  pílula `Cena 2/3`. O `activeSlot` é persistido **por cena**, então o HUD reabre
  no mesmo slot após um restart.
- **Clique no cartão** alterna **compacto** ↔ expandido (ver 2.9). A janela de
  configuração abre pela bandeja, não pelo HUD.
- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`; todo o
  estado vem pelo preload, como na janela principal.

### 2.2 Configuração em abas

A janela principal passa a ter quatro abas:

| Aba | Conteúdo |
| --- | --- |
| **Setup** | código `ocrpair:`, DM no servidor, webhook, secret |
| **Roster** | slots (nome, cor, atalho capturado, ativar/remover), NPCs; nomes duplicados recusados (comparação sem caixa e sem espaços) |
| **Atalhos** | DM, novo NPC, reenviar, pausar tudo |
| **Avançado** | caminho do config, importar/exportar JSON, log de envios |

### 2.3 Captura de atalho estilo jogo

Já implementado em `accelerator.js` + `renderer.js`:

- o controle mostra o combo em `<kbd>` e um botão **Alterar**;
- ao clicar, o controle entra em modo captura (`Pressione a combinação…`,
  classe `capturing`) e escuta `keydown` no `window` em fase de captura,
  com `preventDefault()`;
- `Esc` cancela; `Backspace`/`Delete` desativa (mostra `—`);
- um modificador sozinho continua capturando; `F1`..`F24` valem sozinhos;
- `NumpadAdd`/`NumpadSubtract`/`NumpadMultiply`/`NumpadDivide`/`NumpadDecimal`
  viram `numadd`/`numsub`/`nummult`/`numdiv`/`numdec`, e um `code` `Numpad*`
  vence o `key` (com NumLock desligado o `key` vem `End`/`Seta`/`Delete`);
  **mantenha o NumLock ligado** para o registro global da combinação;
- `code` resolve teclas ambíguas (`Digit1` → `1`, `Numpad1` → `num1`);
- duplicata é recusada na hora, contra **slots da cena ativa + dm + npc + resend +
  sceneNext + scenePrev**; outra cena pode repetir o mesmo combo, porque só a cena
  ativa fica registrada no `globalShortcut`;
- o valor fica **em memória** e só é gravado ao clicar **Salvar**;
- clicar fora ou `Tab` cancela; o modo é anunciado por `role="status"`.

O mesmo módulo roda no main (normalização/validação) e no renderer (captura),
sem duplicar regra.

### 2.4 NPC no HUD

**Feito na 1.1.0.** O prompt de NPC vive no HUD: um campo minúsculo sobreposto,
focado quando o atalho de NPC é apertado. Enter confirma e já ativa; Esc cancela.
A janela de configuração deixa de ser necessária para criar NPC.

O NPC é enviado como **um único `create` atômico** (`{ cmd: 'create', name, color,
at, id }`): o bot registra o NPC e troca o rótulo com o mesmo `at`. Antes eram um
`add` seguido de um `as`, e uma rede lenta podia deixar o `add` aplicado sem o
`as`, criando o NPC sem ativá-lo. O `create` exige **bot 1.3.0+**; um app novo
contra um bot antigo não cria NPC.

### 2.5 Cenas

**Feito na 1.2.0.**

- Uma cena é uma **página de slots** (`scenes: [{ id, name, activeSlot, slots }]`);
  `activeScene` diz qual está no ar. O formato 1.1.0 (roster plano) migra para uma
  cena `principal` sem perder slots nem atalhos.
- O painel **Roster** ganha a barra de cena: `select` para trocar, campo de nome,
  **Nova** e **Renomear**. Nova cena nasce com um slot e o atalho livre seguinte.
- `Ctrl+Alt+PageUp` / `Ctrl+Alt+PageDown` (capturáveis como `scenePrev` /
  `sceneNext`) circulam entre as cenas com wrap-around.
- O HUD mostra `Cena 2/3` no cabeçalho; com uma cena só a pílula some.
- Trocar de cena é local: só muda qual slot cada número ativa. Nomes duplicados
  de cena são recusados (sem caixa/espaços), até `MAX_SCENES`. A validação de
  atalho considera **só a cena ativa** + as teclas globais: cenas diferentes
  podem repetir o combo de slot, pois só a ativa é registrada.
- **Escopo do `/pair`**: importar um `ocrpair:` substitui **apenas a cena ativa**
  (nome, slots, `activeSlot`); as demais cenas ficam intactas. O webhook, o
  secret e o DM vêm do código e valem para o app todo.
- A bandeja tem um submenu de cena (a ativa marcada) e o `hudSnapshot` leva
  `scene` + `compact`.

### 2.6 Bandeja

- Ícone com o **modo atual** no tooltip e no menu (DM / NPC / slot N).
- **Pausar atalhos**: um toggle que faz `globalShortcut.unregisterAll()` sem
  fechar o app (útil quando outra mesa usa as mesmas teclas).
- Abrir configuração, abrir HUD, sair.

### 2.7 Instalador

- **electron-builder**, alvo `nsis` (Windows) e `dmg`/`AppImage` depois.
- Ícone gerado pelo próprio app (`buildIconPng` já existe no main).
- Atualização manual: baixar e rodar; sem auto-update no primeiro ciclo.

O alvo **NSIS já existe**: as releases trazem `OpenRecapper-GM-Setup-<versão>.exe`
(até 1.1.0). O que falta é o **instalador tudo-em-um**, que também leve o bot e
não dependa de um pacote separado.

### 2.8 Segurança

- O segredo compartilhado é gravado **cifrado** com `safeStorage` do Electron
  (keystore do SO: DPAPI no Windows), como `secretEnc` em base64. O texto puro
  nunca sobrevive ao `saveConfig` quando a cifra está disponível.
- `secretPlain: true` só aparece quando `safeStorage` **não está disponível** ou
  a cifra falha; nesse caso o texto fica em `secret` e a UI avisa que ele está
  em texto puro. Um blob ilegível vira segredo vazio (o app pede de novo).
- **IPC valida o remetente**: todo handler/`on` passa por um guarda que confere se
  a URL do frame é `file:` dentro do diretório do app, recusando (e logando) o
  resto. As janelas usam `contextIsolation: true`, `nodeIntegration: false`,
  `sandbox: true`, sem devtools nem webview.

### 2.9 HUD compacto

**Feito na 1.2.0.**

- `hud.compact` (boolean, persistido) decide o tamanho: **120 px** no compacto,
  a altura normal (`hudHeightForSlots`: 160..260) no expandido.
- Clicar em qualquer ponto do cartão fora do campo de NPC manda
  `hud:toggle-compact`; o main grava o config, reajusta os limites e reemite o
  estado. O modo NPC força expandido.
- No compacto o cartão recebe `data-compact="true"`, o CSS esconde `#slotStrip` e
  o rótulo cresce; cor, nome, status e a pílula de cena continuam visíveis.

## 3. Modelo de config alvo

```json
{
  "version": 2,
  "webhookUrl": "https://discord.com/api/webhooks/…",
  "secret": "…",
  "dmUserId": "1234567890",
  "alwaysOnTop": true,
  "hud": {
    "enabled": true,
    "position": "bottom-right",
    "hideAfterMs": 3000,
    "compact": false
  },
  "hotkeys": {
    "dm": "Control+Alt+0",
    "npc": "Control+Alt+N",
    "resend": "Control+Alt+R",
    "sceneNext": "Control+Alt+PageDown",
    "scenePrev": "Control+Alt+PageUp"
  },
  "scenes": [
    {
      "id": "principal",
      "name": "Principal",
      "activeSlot": 1,
      "slots": [
        { "slot": 1, "name": "Kasane", "color": "#3498DB", "accelerator": "Control+Alt+1" }
      ]
    }
  ],
  "activeScene": "principal"
}
```

Regras:

- `accelerator: ""` significa **desativado** (não registra nada).
- Atalhos são canônicos: modificadores `Control, Alt, Shift, Super`, nessa ordem.
- Migração: config v1 (sem `scenes`/`hud`) vira uma cena `principal` com os slots
  atuais; `normalizeConfig` já faz o caminho sem perder dados.
- Duplicata é proibida **dentro da cena ativa** (todos os slots dela, incluindo
  atalhos desativados só quando vazios) somada a dm + npc + resend + sceneNext +
  scenePrev. Duas cenas podem repetir o mesmo combo de slot: só a cena ativa é
  registrada, e trocar de cena rebind a faixa.
- `hud.compact` (boolean) alterna o cartão do HUD: `true` = 120 px sem faixa de
  slots; `hud.position` é o canto e `hideAfterMs` o tempo até sumir.
- O roster plano (`slots`/`activeSlot` na raiz) continua como **espelho vivo** da
  cena ativa enquanto a UI de cena não foi migrada por completo.
- Em disco o segredo não aparece como `"secret"`: vira `"secretEnc"` (base64 do
  blob do `safeStorage`). Só quando a cifra não está disponível ele fica em
  `"secret"` com `"secretPlain": true`.

## 4. Limite honesto

Sem **canal de retorno** o app só pode afirmar “enviado” (o webhook do Discord
aceitou a mensagem), nunca “aplicado” (o bot leu e trocou o rótulo). O status
real exige o bot publicar de volta — por exemplo um endpoint HTTP na máquina do
GM alcançável via **Tailscale**, ou o bot escrevendo no webhook com um
`message id` que o app acompanha. Até lá, a UI deve dizer **“enviado”** e não
prometer confirmação.

## 5. Fases

| Fase | Entrega | Estado |
| --- | --- | --- |
| 0 | Janela única, atalhos globais, webhook assinado, `/pair`, roster | **feito** |
| 1 | `accelerator.js` compartilhado + captura estilo jogo + Salvar explícito | **feito** |
| 2 | HUD separado, frameless, always-on-top, fade em 3 s, faixa adaptativa de slots, `activeSlot` persistido | **feito** (1.0.x) |
| 3 | NPC no HUD com `create` atômico; nomes duplicados recusados | **feito** (1.1.0) |
| 4 | Configuração em abas | falta |
| 5 | Cenas (páginas de slots, atalhos de ciclo, barra de cena, submenu na bandeja) + HUD compacto + `/pair` só na cena ativa | **feito** (1.2.0) |
| 6 | Instalador electron-builder (NSIS existe; **tudo-em-um** falta), export/import de config | parcial |
| 7 | Canal de retorno (Tailscale ou equivalente) e status "aplicado" | falta |
