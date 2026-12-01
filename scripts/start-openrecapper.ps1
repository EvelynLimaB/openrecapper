<#
  OpenRecapper service watchdog.

  Design constraints:
  - Windows PowerShell 5.1 turns native stderr into a terminating error when
    $ErrorActionPreference = 'Stop'. This script never uses 'Stop'.
  - A single monotonic deadline (Stopwatch) bounds the WHOLE run. Individual
    timeouts can only shorten a step, never extend the total.
  - Process trees are killed with `taskkill /T`, and shutdown is only reported
    after HasExited confirms it.
#>
[CmdletBinding()]
param(
    [string]$PodmanExe = 'C:\Users\Master\AppData\Local\Programs\Podman\podman.exe',
    [string[]]$PodmanArgPrefix = @(),
    [string]$TaskkillExe = (Join-Path $env:SystemRoot 'System32\taskkill.exe'),
    [string[]]$TaskkillArgPrefix = @(),
    [string]$Machine = 'podman-machine-default',
    [string]$Container = 'openrecapper',
    [string]$LogPath = 'D:\RPG\openrecapper\data\service\startup.log',
    [int]$TotalBudgetSeconds = 180,
    [int]$ReadyTimeoutSeconds = 180,
    [int]$ProbeTimeoutSeconds = 20,
    [int]$MachineStartTimeoutSeconds = 300,
    [int]$MaxLogBytes = 2MB
)

$ErrorActionPreference = 'Continue'

$scriptRoot = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($scriptRoot)) {
    $scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
}
. (Join-Path $scriptRoot 'lib\win-args.ps1')

$script:Watch = [System.Diagnostics.Stopwatch]::StartNew()
$script:BudgetMs = [Math]::Max(1000, $TotalBudgetSeconds * 1000)

function Get-RemainingMs {
    $remaining = $script:BudgetMs - $script:Watch.ElapsedMilliseconds
    if ($remaining -lt 0) { return 0 }
    return [int]$remaining
}

function Write-Log {
    param([string]$Message)
    try {
        Add-Content -LiteralPath $LogPath -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message)
    } catch {
        # Logging must never take the watchdog down.
    }
}

function Write-PodmanOutput {
    param([string]$Prefix, [string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return }
    foreach ($line in ($Text -split "`r?`n")) {
        if ($line.Trim().Length -gt 0) {
            Write-Log ("{0}{1}" -f $Prefix, $line.Trim())
        }
    }
}

function Rotate-Log {
    try {
        if (Test-Path -LiteralPath $LogPath) {
            if ((Get-Item -LiteralPath $LogPath).Length -gt $MaxLogBytes) {
                Move-Item -LiteralPath $LogPath -Destination "$LogPath.1" -Force
            }
        }
    } catch {
        # Best effort.
    }
}

function Wait-ProcessExit {
    param([int]$ProcessId, [int]$TimeoutMs)
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
    while ([DateTime]::UtcNow -lt $deadline) {
        if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return $true }
        Start-Sleep -Milliseconds 100
    }
    return (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue))
}

<#
  Kills a process and its descendants. Returns $true only when the root PID is
  confirmed gone. taskkill /T is what reaches children that inherited handles.
#>
function Stop-ProcessTree {
    param([int]$ProcessId)

    if ((Get-RemainingMs) -le 0) { return $false }

    if (Test-Path -LiteralPath $TaskkillExe) {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $TaskkillExe
        # Each flag must be its own argv element: "/PID 123 /T /F" as a single
        # argument is not understood by taskkill.
        $psi.Arguments = ((@($TaskkillArgPrefix) + @('/PID', "$ProcessId", '/T', '/F')) |
            ForEach-Object { ConvertTo-WindowsArgument $_ }) -join ' '
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true

        $killer = New-Object System.Diagnostics.Process
        $killer.StartInfo = $psi
        $taskkillWait = [Math]::Min(10000, (Get-RemainingMs))
        try {
            [void]$killer.Start()
            if ($taskkillWait -gt 0) { [void]$killer.WaitForExit($taskkillWait) }
        } catch {
            # Fall through to the .NET kill below.
        }
        try {
            if ($killer.HasExited) { $killer.Dispose() }
        } catch { }
    }

    $confirmWait = [Math]::Min(3000, (Get-RemainingMs))
    if ($confirmWait -gt 0 -and (Wait-ProcessExit -ProcessId $ProcessId -TimeoutMs $confirmWait)) {
        return $true
    }

    if ((Get-RemainingMs) -le 0) { return $false }

    try {
        $process = Get-Process -Id $ProcessId -ErrorAction Stop
        $process.Kill()
    } catch { }

    $finalWait = [Math]::Min(5000, (Get-RemainingMs))
    if ($finalWait -le 0) { return $false }
    return (Wait-ProcessExit -ProcessId $ProcessId -TimeoutMs $finalWait)
}

<#
  Runs a native process with a hard timeout, bounded pipe draining, and tree
  termination. Never throws on stderr.
#>
function Invoke-Native {
    param(
        [string]$FileName,
        [string[]]$Arguments,
        [int]$TimeoutMs
    )

    $effectiveTimeout = [Math]::Max(0, [Math]::Min($TimeoutMs, (Get-RemainingMs)))
    $startedAt = $script:Watch.ElapsedMilliseconds

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FileName
    $psi.Arguments = (($Arguments | ForEach-Object { ConvertTo-WindowsArgument $_ }) -join ' ')
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi

    try {
        [void]$process.Start()
    } catch {
        return [pscustomobject]@{
            ExitCode = 127
            TimedOut = $false
            Killed = $false
            PipesDrained = $false
            Output = $_.Exception.Message
            DurationMs = 0
        }
    }

    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()

    $exited = $process.WaitForExit($effectiveTimeout)
    $timedOut = $false
    $killed = $false

    if (-not $exited) {
        $timedOut = $true
        $killed = Stop-ProcessTree -ProcessId $process.Id
    }

    # If a descendant still holds the pipe, WaitAll times out and we report
    # the output as unavailable instead of blocking forever.
    $pipesDrained = $false
    $pipeWait = [Math]::Min(3000, (Get-RemainingMs))
    if ($pipeWait -gt 0) {
        try {
            $pipesDrained = [System.Threading.Tasks.Task]::WaitAll(
                [System.Threading.Tasks.Task[]]@($stdoutTask, $stderrTask),
                $pipeWait
            )
        } catch {
            $pipesDrained = $false
        }
    }

    $stdout = ''
    $stderr = ''
    if ($pipesDrained) {
        try { $stdout = $stdoutTask.Result } catch { }
        try { $stderr = $stderrTask.Result } catch { }
    }

    $hasExited = $false
    try { $hasExited = $process.HasExited } catch { }

    $exitCode = 124
    if (-not $timedOut -and $hasExited) {
        try { $exitCode = $process.ExitCode } catch { $exitCode = -1 }
    }

    if ($hasExited) {
        try { $process.Dispose() } catch { }
    }

    $text = (@($stdout, $stderr) |
        Where-Object { $_ -and $_.Trim().Length -gt 0 } |
        ForEach-Object { $_.Trim() }) -join [Environment]::NewLine

    # Confirmed only when the process object reports it exited. A timed-out
    # process whose tree could not be stopped inside the budget is a failure.
    $treeConfirmed = (-not $timedOut) -or $hasExited

    return [pscustomobject]@{
        ExitCode = $exitCode
        TimedOut = $timedOut
        Killed = ($timedOut -and $hasExited)
        TreeConfirmed = $treeConfirmed
        PipesDrained = $pipesDrained
        Output = $text
        DurationMs = [int]($script:Watch.ElapsedMilliseconds - $startedAt)
    }
}

function Invoke-Podman {
    param([string[]]$PodmanArgs, [int]$TimeoutMs)
    $allArguments = @($PodmanArgPrefix) + @($PodmanArgs)
    return Invoke-Native -FileName $PodmanExe -Arguments $allArguments -TimeoutMs $TimeoutMs
}

function Exit-BudgetExhausted {
    Write-Log ("ERRO: prazo total de execução esgotado ({0} s)." -f $TotalBudgetSeconds)
    exit 6
}

Rotate-Log
Write-Log 'Verificando Podman Machine...'

if (-not (Test-Path -LiteralPath $PodmanExe)) {
    Write-Log "ERRO: podman.exe não encontrado em $PodmanExe"
    exit 2
}

$remaining = Get-RemainingMs
if ($remaining -le 0) { Exit-BudgetExhausted }

$probe = Invoke-Podman -PodmanArgs @('info', '--format', '{{.Host.Arch}}') `
    -TimeoutMs ([Math]::Min($ProbeTimeoutSeconds * 1000, $remaining))

if ($probe.TimedOut) {
    Write-Log ("ERRO: podman info excedeu {0}s (timeout individual)." -f $ProbeTimeoutSeconds)
}

# 1. Start the machine only if the API is not answering.
if ($probe.ExitCode -ne 0) {
    $remaining = Get-RemainingMs
    if ($remaining -le 0) { Exit-BudgetExhausted }

    Write-Log "Máquina parada ou inacessível. Iniciando $Machine..."

    # --update-connection=false is preserved from the previous behaviour: the
    # watchdog must not rewrite the operator's default Podman connection.
    # Valid boolean flag in podman 6.0.2 (`podman machine start --help`).
    $machineStart = Invoke-Podman `
        -PodmanArgs @('machine', 'start', $Machine, '--update-connection=false') `
        -TimeoutMs ([Math]::Min($MachineStartTimeoutSeconds * 1000, $remaining))

    Write-PodmanOutput -Prefix '  podman: ' -Text $machineStart.Output

    if ($machineStart.TimedOut) {
        if ((Get-RemainingMs) -le 0) { Exit-BudgetExhausted }
        Write-Log ("ERRO: podman machine start excedeu {0}s (timeout individual)." -f $MachineStartTimeoutSeconds)
        if (-not $machineStart.TreeConfirmed) {
            Write-Log 'ERRO: não foi possível confirmar o encerramento da árvore do processo.'
            exit 5
        }
    }
}

# 2. Wait for the API, bounded by both ReadyTimeoutSeconds and the total budget.
$readyWindow = [Math]::Min($ReadyTimeoutSeconds * 1000, (Get-RemainingMs))
$readyDeadline = $script:Watch.ElapsedMilliseconds + $readyWindow
$ready = $false
$lastProbe = $probe

while ($true) {
    $remaining = Get-RemainingMs
    if ($remaining -le 0) { Exit-BudgetExhausted }

    $lastProbe = Invoke-Podman -PodmanArgs @('info', '--format', '{{.Host.Arch}}') `
        -TimeoutMs ([Math]::Min($ProbeTimeoutSeconds * 1000, $remaining))

    if ($lastProbe.ExitCode -eq 0) { $ready = $true; break }
    if ($script:Watch.ElapsedMilliseconds -ge $readyDeadline) { break }

    $sleepMs = [Math]::Min(1000, (Get-RemainingMs))
    if ($sleepMs -le 0) { Exit-BudgetExhausted }
    Start-Sleep -Milliseconds $sleepMs
}

if (-not $ready) {
    if ((Get-RemainingMs) -le 0) { Exit-BudgetExhausted }
    Write-Log "ERRO: Podman não ficou disponível em $ReadyTimeoutSeconds s."
    Write-PodmanOutput -Prefix '  podman: ' -Text $lastProbe.Output
    exit 1
}

# 3. Container state.
$remaining = Get-RemainingMs
if ($remaining -le 0) { Exit-BudgetExhausted }

$state = Invoke-Podman -PodmanArgs @('inspect', '--format', '{{.State.Running}}', $Container) `
    -TimeoutMs ([Math]::Min($ProbeTimeoutSeconds * 1000, $remaining))

if ($state.TimedOut) {
    Write-Log ("ERRO: podman inspect excedeu {0}s." -f $ProbeTimeoutSeconds)
    if (-not $state.TreeConfirmed) {
        Write-Log 'ERRO: não foi possível confirmar o encerramento da árvore do processo.'
    }
    exit 5
}

if ($state.ExitCode -ne 0) {
    Write-Log "ERRO: container $Container não existe. Imagem precisa ser criada/importada."
    Write-PodmanOutput -Prefix '  podman: ' -Text $state.Output
    exit 3
}

# 4. Start the container if needed.
if ($state.Output.Trim() -ne 'true') {
    $remaining = Get-RemainingMs
    if ($remaining -le 0) { Exit-BudgetExhausted }

    Write-Log "Container parado. Iniciando $Container..."
    $containerStart = Invoke-Podman -PodmanArgs @('start', $Container) `
        -TimeoutMs ([Math]::Min($MachineStartTimeoutSeconds * 1000, $remaining))

    Write-PodmanOutput -Prefix '  podman: ' -Text $containerStart.Output

    if ($containerStart.TimedOut) {
        if ((Get-RemainingMs) -le 0) { Exit-BudgetExhausted }
        Write-Log ("ERRO: podman start excedeu {0}s (timeout individual)." -f $MachineStartTimeoutSeconds)
        if (-not $containerStart.TreeConfirmed) {
            Write-Log 'ERRO: não foi possível confirmar o encerramento da árvore do processo.'
        }
        exit 5
    }
}

# 5. Verify.
$remaining = Get-RemainingMs
if ($remaining -le 0) { Exit-BudgetExhausted }

$verify = Invoke-Podman -PodmanArgs @('inspect', '--format', '{{.State.Running}}', $Container) `
    -TimeoutMs ([Math]::Min($ProbeTimeoutSeconds * 1000, $remaining))

if ($verify.TimedOut) {
    Write-Log ("ERRO: podman inspect excedeu {0}s." -f $ProbeTimeoutSeconds)
    if (-not $verify.TreeConfirmed) {
        Write-Log 'ERRO: não foi possível confirmar o encerramento da árvore do processo.'
    }
    exit 5
}

if ($verify.ExitCode -ne 0 -or $verify.Output.Trim() -ne 'true') {
    Write-Log 'ERRO: container não ficou em execução.'
    Write-PodmanOutput -Prefix '  podman: ' -Text $verify.Output
    exit 4
}

$remaining = Get-RemainingMs
if ($remaining -le 0) {
    # Do not start an external call after the budget is gone. The container was
    # already verified running above, so this is a known, logged state.
    Write-Log 'OpenRecapper está ativo (health=skipped-budget).'
    exit 0
}

$health = Invoke-Podman `
    -PodmanArgs @('inspect', '--format', '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}', $Container) `
    -TimeoutMs ([Math]::Min($ProbeTimeoutSeconds * 1000, $remaining))

$healthText = if ($health.ExitCode -eq 0 -and $health.Output.Trim()) { $health.Output.Trim() } else { 'unknown' }

Write-Log "OpenRecapper está ativo (health=$healthText)."
exit 0
