<#
.SYNOPSIS
  Instalador do OpenRecapper no Windows (podman), para quem nao tem suporte.

.DESCRIPTION
  Faz o minimo necessario para o bot rodar:
    1. confere se o podman esta no PATH;
    2. carrega openrecapper-image.tar, se ele estiver nesta pasta;
    3. pergunta DISCORD_TOKEN, DISCORD_CLIENT_ID e DEEPGRAM_API_KEY sem ecoar;
    4. cria .env a partir de .env.example (faz backup de um .env existente);
    5. cria data\ e recordings\;
    6. sobe o container com os dois binds e --restart unless-stopped;
    7. registra os slash commands dentro do container (--register);
    8. imprime os proximos passos.

  Nenhum valor informado e impresso, gravado em log ou ecoado na tela.

.PARAMETER Help
  Mostra esta ajuda e sai. Nao verifica nada, nao pergunta nada, nao escreve nada.

.PARAMETER WhatIf
  Descreve o que seria feito (inclusive os comandos podman) e sai sem executar.

.PARAMETER ImageTag
  Imagem a usar. Padrao: openrecapper:1.4.0 (ou a tag encontrada no .tar).

.PARAMETER ContainerName
  Nome do container. Padrao: openrecapper.

.EXAMPLE
  powershell -NoProfile -File setup.ps1 -Help

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1
#>
[CmdletBinding()]
param(
  [switch]$Help,
  [switch]$WhatIf,
  [string]$ImageTag = 'openrecapper:1.4.0',
  [string]$ContainerName = 'openrecapper'
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$Text) { Write-Host ""; Write-Host "== $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text)   { Write-Host "   ok  $Text" -ForegroundColor Green }
function Write-Warn([string]$Text) { Write-Host "   !   $Text" -ForegroundColor Yellow }
function Write-Bad([string]$Text)  { Write-Host "   x   $Text" -ForegroundColor Red }

if ($Help) {
  Get-Help -Name $PSCommandPath -Detailed
  exit 0
}

$root = Split-Path -Parent $PSCommandPath
Set-Location -LiteralPath $root

$examplePath = Join-Path $root '.env.example'
$envPath     = Join-Path $root '.env'
$dataPath    = Join-Path $root 'data'
$recordPath  = Join-Path $root 'recordings'
$tarPath     = Join-Path $root 'openrecapper-image.tar'

function Show-Plan {
  Write-Host "OpenRecapper - plano de instalacao (WhatIf: nada sera alterado)"
  Write-Host ""
  Write-Host "  pasta:            $root"
  Write-Host "  imagem:           $ImageTag"
  Write-Host "  container:        $ContainerName"
  Write-Host ""
  Write-Host "  passos:"
  Write-Host "   1. verificar 'podman' no PATH"
  if (Test-Path -LiteralPath $tarPath) {
    Write-Host "   2. podman load -i openrecapper-image.tar"
  } else {
    Write-Host "   2. (sem openrecapper-image.tar; a imagem '$ImageTag' precisa existir)"
  }
  Write-Host "   3. perguntar DISCORD_TOKEN, DISCORD_CLIENT_ID e DEEPGRAM_API_KEY (sem eco)"
  if (Test-Path -LiteralPath $envPath) {
    Write-Host "   4. backup de .env para .env.bak-<timestamp> e recriar .env"
  } else {
    Write-Host "   4. criar .env a partir de .env.example"
  }
  Write-Host "   5. criar data\ e recordings\"
  Write-Host "   6. podman run -d --name $ContainerName --restart unless-stopped --env-file .env -v <pasta>\data:/app/data -v <pasta>\recordings:/app/recordings $ImageTag"
  Write-Host "   7. podman run --rm --env-file .env $ImageTag node dist/index.js --register"
  Write-Host ""
  Write-Host "  Depois: convidar o bot, usar /record e /pair no Discord."
}

if ($WhatIf) {
  Show-Plan
  exit 0
}

Write-Host "OpenRecapper - instalacao assistida" -ForegroundColor Cyan
Write-Host "Nada do que voce digitar sera exibido ou gravado em log."

# ---------------------------------------------------------------------------
# 1. podman
# ---------------------------------------------------------------------------
Write-Step 'Verificando o podman'

$podman = Get-Command podman -ErrorAction SilentlyContinue
if (-not $podman) {
  Write-Bad 'podman nao foi encontrado no PATH.'
  Write-Host '   Instale o Podman Desktop (https://podman-desktop.io), abra-o uma vez'
  Write-Host '   para criar a maquina podman, feche e abra este terminal de novo.'
  exit 1
}
Write-Ok "podman encontrado: $($podman.Source)"

# ---------------------------------------------------------------------------
# 2. imagem (tar local, quando existir)
# ---------------------------------------------------------------------------
Write-Step 'Verificando a imagem do bot'

if (Test-Path -LiteralPath $tarPath) {
  Write-Host "   carregando openrecapper-image.tar (pode demorar alguns minutos)..."
  $loadOutput = & podman load -i $tarPath 2>&1
  if ($LASTEXITCODE -ne 0) {
    Write-Bad 'podman load falhou. Veja a mensagem acima e tente de novo.'
    exit 1
  }
  $loaded = ($loadOutput | Select-String -Pattern 'Loaded image(?:\(s\))?:\s*(.+)$' |
             Select-Object -Last 1)
  if ($loaded -and $loaded.Matches.Count -gt 0) {
    $candidate = $loaded.Matches[0].Groups[1].Value.Trim()
    if ($candidate) { $ImageTag = $candidate }
  }
  Write-Ok "imagem carregada: $ImageTag"
}

$imageOk = $false
try {
  & podman image exists $ImageTag > $null 2>&1
  $imageOk = ($LASTEXITCODE -eq 0)
} catch {
  $imageOk = $false
}

if (-not $imageOk) {
  Write-Bad "A imagem '$ImageTag' nao existe neste podman."
  Write-Host '   Coloque openrecapper-image.tar nesta pasta e rode o script de novo,'
  Write-Host '   ou informe outra imagem com -ImageTag <nome:tag>.'
  exit 1
}
Write-Ok "imagem disponivel: $ImageTag"

# ---------------------------------------------------------------------------
# 3. perguntas (sem eco)
# ---------------------------------------------------------------------------
Write-Step 'Credenciais'

function Read-Secret([string]$Label, [string]$Current) {
  $hint = if ($Current) { ' (Enter mantem o valor atual)' } else { '' }
  Write-Host "   $Label$hint"
  $secure = Read-Host -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
  $plain = "$plain".Trim()
  if ([string]::IsNullOrWhiteSpace($plain) -and $Current) { return $Current }
  return $plain
}

function Get-EnvValue([string]$Path, [string]$Key) {
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  $line = Get-Content -LiteralPath $Path -Encoding UTF8 |
          Where-Object { $_ -match "^\s*$([regex]::Escape($Key))\s*=" } |
          Select-Object -Last 1
  if (-not $line) { return '' }
  return ($line -replace "^\s*$([regex]::Escape($Key))\s*=", '').Trim()
}

$currentToken  = Get-EnvValue $envPath 'DISCORD_TOKEN'
$currentClient = Get-EnvValue $envPath 'DISCORD_CLIENT_ID'
$currentDg     = Get-EnvValue $envPath 'DEEPGRAM_API_KEY'

function Read-Validated([string]$Label, [string]$Current, [scriptblock]$IsValid, [string]$Expectation) {
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    $value = Read-Secret $Label $Current
    if ([string]::IsNullOrWhiteSpace($value)) {
      Write-Bad "valor vazio. $Expectation"
      continue
    }
    if (& $IsValid $value) { return $value }
    Write-Bad "valor invalido. $Expectation"
  }
  throw "Nao foi possivel obter $Label."
}

Write-Host "   O token e as chaves ficam apenas no arquivo .env desta pasta."

$token = Read-Validated 'DISCORD_TOKEN (Bot -> Token)' $currentToken `
  { param($v) $v.Length -ge 50 } `
  'E o token do bot no Discord Developer Portal (Bot > Reset Token). Ele tem 70+ caracteres e voce so ve uma vez.'

$clientId = Read-Validated 'DISCORD_CLIENT_ID (General Information -> Application ID)' $currentClient `
  { param($v) $v -match '^\d{17,20}$' } `
  'E o Application ID: apenas numeros (17 a 20 digitos).'

$deepgram = Read-Validated 'DEEPGRAM_API_KEY (console.deepgram.com)' $currentDg `
  { param($v) $v.Length -ge 20 } `
  'E a chave da Deepgram (Create API Key no console).'

# ---------------------------------------------------------------------------
# 4. .env
# ---------------------------------------------------------------------------
Write-Step 'Criando .env'

# Preserva o que o operador ja editou: se o .env existe, ele e a base; o
# .env.example so e usado na primeira instalacao.
if (Test-Path -LiteralPath $envPath) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backup = Join-Path $root ".env.bak-$stamp"
  Copy-Item -LiteralPath $envPath -Destination $backup -Force
  Write-Ok "backup do .env anterior em .env.bak-$stamp"
  $sourcePath = $envPath
  Write-Host '   o .env existente sera mantido; so as tres credenciais sao atualizadas.'
} elseif (Test-Path -LiteralPath $examplePath) {
  $sourcePath = $examplePath
} else {
  Write-Bad "Nao encontrei .env nem .env.example nesta pasta ($root)."
  exit 1
}

$placeholders = @{
  'DISCORD_TOKEN'    = $token
  'DISCORD_CLIENT_ID' = $clientId
  'DEEPGRAM_API_KEY' = $deepgram
}
$written = @{}
$lines = foreach ($line in (Get-Content -LiteralPath $sourcePath -Encoding UTF8)) {
  $matchedKey = $null
  foreach ($key in $placeholders.Keys) {
    if ($line -match "^\s*$([regex]::Escape($key))\s*=") { $matchedKey = $key; break }
  }
  if ($matchedKey) {
    $written[$matchedKey] = $true
    "$matchedKey=$($placeholders[$matchedKey])"
  } else {
    $line
  }
}

$lines = @($lines)
foreach ($key in $placeholders.Keys) {
  if (-not $written.ContainsKey($key)) {
    $lines += "$key=$($placeholders[$key])"
  }
}

# UTF-8 sem BOM: o dotenv e o dotenv do Node leem melhor assim.
[IO.File]::WriteAllLines($envPath, $lines, (New-Object System.Text.UTF8Encoding($false)))
Write-Ok '.env criado (valores nao foram exibidos)'

# ---------------------------------------------------------------------------
# 5. pastas
# ---------------------------------------------------------------------------
Write-Step 'Criando pastas'
foreach ($dir in @($dataPath, $recordPath)) {
  if (-not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir | Out-Null
    Write-Ok "criada $dir"
  } else {
    Write-Ok "ja existe $dir"
  }
}

# ---------------------------------------------------------------------------
# 6. container
# ---------------------------------------------------------------------------
Write-Step 'Subindo o container'

$existing = (& podman ps -a --format '{{.Names}}' 2>$null) -split "`r?`n" | Where-Object { $_ -eq $ContainerName }
if ($existing) {
  Write-Warn "o container '$ContainerName' ja existia; ele sera recriado (data\ e recordings\ ficam no host)"
  & podman rm -f $ContainerName | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Bad "nao foi possivel remover o container antigo '$ContainerName'"
    exit 1
  }
}

& podman run -d `
  --name $ContainerName `
  --restart unless-stopped `
  --env-file $envPath `
  -v "${dataPath}:/app/data" `
  -v "${recordPath}:/app/recordings" `
  $ImageTag | Out-Null

if ($LASTEXITCODE -ne 0) {
  Write-Bad 'podman run falhou. Veja a mensagem acima.'
  Write-Host '   Se o erro citar caminho de volume, confira se a maquina podman esta rodando'
  Write-Host '   (Podman Desktop > Settings) e tente de novo.'
  exit 1
}
Write-Ok "container '$ContainerName' iniciado"

Start-Sleep -Seconds 3
$state = (& podman inspect -f '{{.State.Status}}' $ContainerName 2>$null)
if ($state -and $state.Trim() -ne 'running') {
  Write-Bad "o container esta '$($state.Trim())'. Ultimas linhas do log:"
  & podman logs --tail 20 $ContainerName
  exit 1
}
Write-Ok 'container em execucao'

# ---------------------------------------------------------------------------
# 7. registro dos comandos
# ---------------------------------------------------------------------------
Write-Step 'Registrando os comandos (pode levar ~1 minuto)'

& podman run --rm --env-file $envPath $ImageTag node dist/index.js --register
if ($LASTEXITCODE -ne 0) {
  Write-Bad 'o registro dos comandos falhou.'
  Write-Host '   Confira se DISCORD_TOKEN e DISCORD_CLIENT_ID estao corretos e tente:'
  Write-Host "   podman run --rm --env-file .env $ImageTag node dist/index.js --register"
  exit 1
}
Write-Ok 'comandos registrados'

# ---------------------------------------------------------------------------
# 8. proximos passos
# ---------------------------------------------------------------------------
Write-Host ''
Write-Host 'Pronto. Proximos passos:' -ForegroundColor Cyan
Write-Host "  1. Convide o bot: Developer Portal > OAuth2 > URL Generator,"
Write-Host '     escopos bot + applications.commands, permissoes:'
Write-Host '     View Channels, Send Messages, Read Message History, Attach Files, Embed Links,'
Write-Host '     Manage Channels, Manage Webhooks, Connect, Speak.'
$captionsChannel = Get-EnvValue $envPath 'LIVE_CAPTIONS_CHANNEL_NAME'
$transcriptChannel = Get-EnvValue $envPath 'TRANSCRIPT_CHANNEL_NAME'
if (-not $captionsChannel) { $captionsChannel = 'legendas' }
if ($transcriptChannel) {
  Write-Host "  2. No Discord, crie os canais de texto #$captionsChannel e #$transcriptChannel (nome exato)."
} else {
  Write-Host "  2. No Discord, crie o canal de texto #$captionsChannel (nome exato)."
}
Write-Host '  3. Entre em um canal de voz e rode:'
Write-Host '     /record channel:<canal de voz> name:<nome da mesa>'
Write-Host '     (a lista de nomes vem de RECORD_MEETING_NAMES no .env)'
Write-Host '  4. Para parar: /stop channel:<canal de voz>'
Write-Host '  5. Rode /pair e cole o codigo no app do GM (Import).'
Write-Host ''
Write-Host 'Leia SETUP.md para o passo a passo completo e o que fazer se algo falhar.'
Write-Host 'Diagnostico rapido:  podman logs --tail 50 openrecapper'
