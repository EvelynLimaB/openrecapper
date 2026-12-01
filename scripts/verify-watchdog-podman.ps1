<#
  Integration check for start-openrecapper.ps1 against a real Podman machine.

  This script is NOT part of `npm test`: it starts a VM. It refuses anything
  that is not a disposable machine named `ocr-jobtest-*`, so it cannot touch a
  production machine by accident.

  What it proves, end to end:
    - the watchdog starts a stopped machine through `podman machine start`;
    - the machine answers `podman info` and runs a container afterwards;
    - the machine's helpers (win-sshproxy) survive the watchdog;
    - a second run is idempotent;
    - stopping the machine afterwards leaves no orphan process.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$PodmanExe,
    [Parameter(Mandatory = $true)][string]$Machine,
    [string]$Container = 'openrecapper',
    [Parameter(Mandatory = $true)][string]$LogPath,
    [int]$TotalBudgetSeconds = 180,
    [switch]$KeepRunning
)

# Never 'Stop': Windows PowerShell 5.1 turns native stderr into a terminating
# error. Every step checks an exit code explicitly instead.
$ErrorActionPreference = 'Continue'

# wsl.exe writes UTF-16LE by default, which PowerShell renders as garbage.
$env:WSL_UTF8 = '1'

# --- Safety: refuse anything that is not a disposable machine --------------
if ($Machine -notmatch '^ocr-jobtest-[a-z0-9]+$') {
    throw "recusando máquina '$Machine': apenas máquinas descartáveis ocr-jobtest-* são permitidas"
}
if (-not (Test-Path -LiteralPath $PodmanExe)) {
    throw "podman não encontrado: $PodmanExe"
}

# The watchdog's production log must never be the target of an integration run:
# it would mix VM churn into the operator's real service history.
$productionLog = 'D:\RPG\openrecapper\data\service\startup.log'
if ([System.IO.Path]::GetFullPath($LogPath) -eq [System.IO.Path]::GetFullPath($productionLog) -or
    $LogPath -match '(?i)[\\/]openrecapper[\\/]data[\\/]service[\\/]') {
    throw "recusando LogPath '$LogPath': não use o log de produção"
}

$watchdog = Join-Path $PSScriptRoot 'start-openrecapper.ps1'
if (-not (Test-Path -LiteralPath $watchdog)) {
    throw "watchdog não encontrado: $watchdog"
}

$logDir = Split-Path -Parent $LogPath
if ($logDir -and -not (Test-Path -LiteralPath $logDir)) {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

function Invoke-Native {
    param(
        [string]$Exe,
        [string[]]$Arguments,
        [switch]$AllowFailure
    )
    Write-Host ('> ' + $Exe + ' ' + ($Arguments -join ' ')) -ForegroundColor DarkGray
    $output = @(& $Exe @Arguments 2>&1 | ForEach-Object { [string]$_ })
    $code = $LASTEXITCODE
    foreach ($line in $output) { Write-Host "  $line" }
    if (-not $AllowFailure -and $code -ne 0) {
        throw "comando falhou (exit $code): $Exe $($Arguments -join ' ')"
    }
    return [pscustomobject]@{
        ExitCode = $code
        Output   = $output
        Text     = ($output -join [Environment]::NewLine)
    }
}

function Get-MachineRunning {
    # Never throws: callers ask "is it running?" and must get $true/$false even
    # when podman fails or the machine does not exist.

    # 1) machine list. Podman 6 appends '*' to the default machine's name in
    #    this template; that marker is not part of the name.
    try {
        $list = Invoke-Native -Exe $PodmanExe -Arguments @('machine', 'list', '--format', '{{.Name}}|{{.Running}}') -AllowFailure
        if ($list.ExitCode -eq 0) {
            foreach ($line in $list.Output) {
                $parts = $line.Trim() -split '\|'
                if ($parts.Count -ge 2 -and $parts[0].Trim().TrimEnd('*') -eq $Machine) {
                    return ($parts[1].Trim() -eq 'true')
                }
            }
        }
    } catch {
        # Older/newer format templates differ; fall back to machine inspect.
    }

    # 2) machine inspect. In Podman 6 .State is a string ('running', 'stopped',
    #    ...) — not an object, so '{{.State.Running}}' is invalid.
    try {
        $inspect = Invoke-Native -Exe $PodmanExe -Arguments @('machine', 'inspect', '--format', '{{.State}}', $Machine) -AllowFailure
        if ($inspect.ExitCode -ne 0) { return $false }
        $value = ($inspect.Output | Where-Object { $_.Trim() } | Select-Object -First 1)
        if ($null -eq $value) { return $false }
        return ($value.Trim() -ieq 'running')
    } catch {
        return $false
    }
}

function Get-MachineHelpers {
    return @(Get-CimInstance Win32_Process -Filter "Name = 'win-sshproxy.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*$Machine*" })
}

function Invoke-Watchdog {
    $run = Invoke-Native -Exe 'powershell.exe' -Arguments @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', $watchdog,
        '-PodmanExe', $PodmanExe,
        '-Machine', $Machine,
        '-Container', $Container,
        '-LogPath', $LogPath,
        '-TotalBudgetSeconds', [string]$TotalBudgetSeconds
    ) -AllowFailure
    if ($run.ExitCode -ne 0) {
        throw "watchdog falhou (exit $($run.ExitCode))`n--- log ---`n$(if (Test-Path -LiteralPath $LogPath) { Get-Content -LiteralPath $LogPath -Raw } else { '<sem log>' })"
    }
    if (-not (Test-Path -LiteralPath $LogPath)) { throw "watchdog não escreveu o log: $LogPath" }
    return (Get-Content -LiteralPath $LogPath -Raw)
}

# --- 1. Initial state ------------------------------------------------------
Write-Host "=== 1/10 estado inicial ===" -ForegroundColor Cyan
Invoke-Native -Exe $PodmanExe -Arguments @('machine', 'list') -AllowFailure | Out-Null
Invoke-Native -Exe 'wsl.exe' -Arguments @('-l', '-v') -AllowFailure | Out-Null

# --- 2. Stop the machine so the watchdog has to start it -------------------
Write-Host "=== 2/10 parando $Machine ===" -ForegroundColor Cyan
Invoke-Native -Exe $PodmanExe -Arguments @('machine', 'stop', $Machine) -AllowFailure | Out-Null
if (Get-MachineRunning) { throw "máquina '$Machine' continua Running após 'machine stop'" }

# --- 3. Watchdog starts the machine ---------------------------------------
Write-Host '=== 3/10 executando o watchdog (primeira vez) ===' -ForegroundColor Cyan
Remove-Item -LiteralPath $LogPath -Force -ErrorAction SilentlyContinue
$firstLog = Invoke-Watchdog
if ($firstLog -notmatch 'Máquina parada ou inacessível') {
    throw "o watchdog não relatou a máquina parada`n--- log ---`n$firstLog"
}
if ($firstLog -notmatch 'OpenRecapper está ativo') {
    throw "o watchdog não confirmou o serviço ativo`n--- log ---`n$firstLog"
}

# --- 4. Machine and distro are up -----------------------------------------
Write-Host '=== 4/10 verificando API e distro ===' -ForegroundColor Cyan
Invoke-Native -Exe $PodmanExe -Arguments @('info') | Out-Null
if (-not (Get-MachineRunning)) { throw "máquina '$Machine' não está Running após o watchdog" }
$wsl = Invoke-Native -Exe 'wsl.exe' -Arguments @('-l', '-v')
if ($wsl.Text -notmatch '(?im)Running') { throw "nenhuma distro WSL aparece Running`n$($wsl.Text)" }

# --- 5. The machine helper survived the watchdog ---------------------------
Write-Host '=== 5/10 verificando win-sshproxy ===' -ForegroundColor Cyan
$helpers = Get-MachineHelpers
if (-not $helpers -or $helpers.Count -eq 0) {
    throw "win-sshproxy.exe de '$Machine' não sobreviveu ao watchdog"
}

# --- 6. Containers still work ---------------------------------------------
Write-Host '=== 6/10 verificando containers ===' -ForegroundColor Cyan
Invoke-Native -Exe $PodmanExe -Arguments @('ps') | Out-Null
$run = Invoke-Native -Exe $PodmanExe -Arguments @('run', '--rm', 'docker.io/library/alpine:latest', 'echo', 'ocr-container-ok')
if ($run.Text -notmatch 'ocr-container-ok') { throw "o container de teste não executou`n$($run.Text)" }

# --- 7. A second run is idempotent ----------------------------------------
Write-Host '=== 7/10 segunda execução (idempotência) ===' -ForegroundColor Cyan
Remove-Item -LiteralPath $LogPath -Force -ErrorAction SilentlyContinue
$secondLog = Invoke-Watchdog
if ($secondLog -match 'Máquina parada ou inacessível') {
    throw "a segunda execução reiniciou a máquina (não idempotente)`n--- log ---`n$secondLog"
}

# --- 8. The service container is running ----------------------------------
Write-Host "=== 8/10 verificando container $Container ===" -ForegroundColor Cyan
$state = Invoke-Native -Exe $PodmanExe -Arguments @('inspect', '--format', '{{.State.Running}}', $Container)
if ($state.Text.Trim() -ne 'true') { throw "container '$Container' não está Running`n$($state.Text)" }

# --- 9. Teardown ----------------------------------------------------------
if (-not $KeepRunning) {
    Write-Host "=== 9/10 parando $Machine e limpando ===" -ForegroundColor Cyan
    Invoke-Native -Exe $PodmanExe -Arguments @('machine', 'stop', $Machine) -AllowFailure | Out-Null
    if (Get-MachineRunning) { throw "máquina '$Machine' continua Running após 'machine stop'" }

    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $deadline -and (Get-MachineHelpers).Count -gt 0) {
        Start-Sleep -Milliseconds 200
    }
    if ((Get-MachineHelpers).Count -gt 0) {
        throw "win-sshproxy.exe de '$Machine' ainda está vivo após 'machine stop'"
    }

    $stragglers = @(Get-CimInstance Win32_Process -Filter "Name = 'podman.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*$Machine*" })
    if ($stragglers.Count -gt 0) {
        throw "podman.exe de '$Machine' ainda está vivo após 'machine stop'"
    }
} else {
    Write-Host '=== 9/10 -KeepRunning: máquina mantida em execução ===' -ForegroundColor Yellow
}

# --- 10. Summary ----------------------------------------------------------
Write-Host '=== 10/10 resumo ===' -ForegroundColor Cyan
Write-Host "Máquina: $Machine"
Write-Host "Container: $Container"
Write-Host "Log: $LogPath"
Write-Host 'INTEGRATION OK' -ForegroundColor Green
