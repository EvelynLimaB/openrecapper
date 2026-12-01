<#
  Offline tests for start-openrecapper.ps1.

  The fake podman is a Node script executed by node.exe (a real PE). A .cmd
  shim would not start with UseShellExecute=false, which is exactly the defect
  that invalidated the previous test design.

  Run:
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\test-start-openrecapper.ps1
#>
[CmdletBinding()]
param(
    [string]$ScriptPath,
    [string]$FakeScript
)

$ErrorActionPreference = 'Stop'

# $PSScriptRoot can be empty when the file is launched through some wrappers.
$scriptRoot = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($scriptRoot)) {
    $scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
}
if ([string]::IsNullOrWhiteSpace($ScriptPath)) {
    $ScriptPath = Join-Path $scriptRoot 'start-openrecapper.ps1'
}
if ([string]::IsNullOrWhiteSpace($FakeScript)) {
    $FakeScript = Join-Path $scriptRoot 'fixtures\fake-podman.js'
}

. (Join-Path $scriptRoot 'lib\win-args.ps1')

$script:Passed = 0
$script:Failed = 0

$nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $nodeExe) {
    Write-Host 'node.exe not found; these tests require Node.js.' -ForegroundColor Red
    exit 2
}
if (-not (Test-Path -LiteralPath $FakeScript)) {
    Write-Host "fake podman not found: $FakeScript" -ForegroundColor Red
    exit 2
}

$fakeTaskkill = Join-Path $PSScriptRoot 'fixtures\fake-taskkill.js'
if (-not (Test-Path -LiteralPath $fakeTaskkill)) {
    Write-Host "fake taskkill not found: $fakeTaskkill" -ForegroundColor Red
    exit 2
}

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw "ASSERT FAILED: $Message" }
}

function Assert-LogLine {
    param([string]$Log, [string]$Message)
    # Add-Content may create the log with a UTF-8 BOM; it would break the ^ anchor
    # for the very first line. CRLF would break the $ anchor on every line.
    $Log = $Log -replace ('^' + [char]0xFEFF), ''
    $Log = $Log -replace "`r`n", "`n"
    $pattern = '(?m)^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} ' + [regex]::Escape($Message) + '$'
    Assert-True ($Log -match $pattern) "log line not found (exact): '$Message'`n--- log ---`n$Log"
}

function New-CaseDir {
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) ('ocr-u1-' + [guid]::NewGuid().ToString('n'))
    New-Item -ItemType Directory -Path $dir | Out-Null
    return $dir
}

function Read-Calls {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return @() }
    $calls = @()
    foreach ($line in (Get-Content -LiteralPath $Path)) {
        if ($line.Trim().Length -eq 0) { continue }
        $calls += ($line | ConvertFrom-Json)
    }
    return $calls
}

function Invoke-Case {
    param(
        [string]$Name,
        [hashtable]$State,
        [hashtable]$Params,
        [int]$ExpectedExit,
        [int]$SeedLogBytes = 0,
        [int]$HarnessTimeoutMs = 120000,
        [string]$TaskkillMarker = '',
        [string]$TaskkillMode = ''
    )

    $dir = New-CaseDir
    $statePath = Join-Path $dir 'state.json'
    $logPath = Join-Path $dir 'startup.log'
    $callLog = Join-Path $dir 'calls.jsonl'

    # ASCII: PowerShell 5.1's UTF8 writer adds a BOM that JSON.parse rejects.
    (ConvertTo-Json $State -Compress) | Set-Content -LiteralPath $statePath -Encoding ASCII
    Set-Content -LiteralPath $callLog -Value '' -Encoding ASCII
    if ($SeedLogBytes -gt 0) {
        Set-Content -LiteralPath $logPath -Value ('x' * $SeedLogBytes) -Encoding ASCII
    }

    $env:OCR_FAKE_STATE = $statePath
    $env:OCR_FAKE_LOG = $callLog
    $env:OCR_TASKKILL_MARKER = $TaskkillMarker
    $env:OCR_TASKKILL_MODE = $TaskkillMode
    $env:OCR_ALLOW_TEST_SEAMS = '1'
    if ($TaskkillMarker) {
        Set-Content -LiteralPath $TaskkillMarker -Value '' -Encoding ASCII
    }

    $effective = @{
        PodmanExe = $nodeExe
        PodmanArgPrefix = @($FakeScript)
        Machine = 'podman-machine-default'
        Container = 'openrecapper'
        LogPath = $logPath
        TotalBudgetSeconds = 60
    }
    foreach ($key in $Params.Keys) { $effective[$key] = $Params[$key] }

    # Emit each parameter exactly once: duplicates would make PowerShell fail to
    # bind (e.g. -PodmanExe from the base set and from Params).
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $ScriptPath)
    foreach ($key in $effective.Keys) {
        $value = $effective[$key]
        if ($value -is [array]) {
            $argList += "-$key"
            foreach ($item in $value) { $argList += [string]$item }
        } else {
            $argList += "-$key"
            $argList += [string]$value
        }
    }

    $quoted = ($argList | ForEach-Object { ConvertTo-WindowsArgument $_ }) -join ' '
    $started = Get-Date

    # Start-Process -PassThru does not expose ExitCode reliably on this host,
    # so drive System.Diagnostics.Process directly.
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'powershell.exe'
    $psi.Arguments = $quoted
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi
    [void]$process.Start()

    if (-not $process.WaitForExit($HarnessTimeoutMs)) {
        try { $process.Kill() } catch { }
        throw "${Name}: harness timeout (${HarnessTimeoutMs}ms). Watchdog likely hung."
    }

    $exitCode = $process.ExitCode
    $elapsed = [int]((Get-Date) - $started).TotalSeconds

    $log = if (Test-Path -LiteralPath $logPath) { Get-Content -LiteralPath $logPath -Raw } else { '' }
    $calls = Read-Calls -Path $callLog

    $result = [pscustomobject]@{
        Name = $Name
        Dir = $dir
        Log = $log
        Calls = $calls
        Elapsed = $elapsed
        ExitCode = $exitCode
    }

    if ($result.ExitCode -ne $ExpectedExit) {
        throw "${Name}: expected exit $ExpectedExit, got $($result.ExitCode)`n--- log ---`n$log"
    }

    return $result
}

function Invoke-Test {
    param([string]$Name, [scriptblock]$Body)
    $env:OCR_FAKE_STATE = $null
    $env:OCR_FAKE_LOG = $null
    try {
        & $Body
        $script:Passed++
        Write-Host "OK   $Name" -ForegroundColor Green
    } catch {
        $script:Failed++
        Write-Host "FAIL $Name`n     $($_.Exception.Message)" -ForegroundColor Red
    } finally {
        Remove-Item Env:\OCR_FAKE_STATE -ErrorAction SilentlyContinue
        Remove-Item Env:\OCR_FAKE_LOG -ErrorAction SilentlyContinue
        Remove-Item Env:\OCR_TASKKILL_MARKER -ErrorAction SilentlyContinue
        Remove-Item Env:\OCR_TASKKILL_MODE -ErrorAction SilentlyContinue
        Remove-Item Env:\OCR_ALLOW_TEST_SEAMS -ErrorAction SilentlyContinue
    }
}

function Stop-LeftoverPids {
    param([int[]]$Pids)
    foreach ($processId in $Pids) {
        if (-not $processId) { continue }
        $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
        if ($process) {
            try { $process.Kill() } catch { }
        }
    }
}

# --- 1. Recovery: machine down, start works, container starts ----------------
Invoke-Test -Name 'recovers a stopped machine and container' -Body {
    $case = Invoke-Case -Name 'recovery' -ExpectedExit 0 -Params @{
        ReadyTimeoutSeconds = 20
        ProbeTimeoutSeconds = 5
        MachineStartTimeoutSeconds = 10
        TotalBudgetSeconds = 40
    } -State @{
        infoOk = $false
        machineStartEffect = $true
        containerExists = $true
        containerRunning = $false
        containerStartEffect = $true
        health = 'healthy'
    }

    try {
        Assert-LogLine -Log $case.Log -Message 'Verificando Podman Machine...'
        Assert-LogLine -Log $case.Log -Message 'Máquina parada ou inacessível. Iniciando podman-machine-default...'
        Assert-LogLine -Log $case.Log -Message 'Container parado. Iniciando openrecapper...'
        Assert-LogLine -Log $case.Log -Message 'OpenRecapper está ativo (health=healthy).'

        $machineCall = $case.Calls | Where-Object { $_.argv[0] -eq 'machine' } | Select-Object -First 1
        Assert-True ($null -ne $machineCall) 'machine start was not invoked'
        Assert-True (($machineCall.argv -join ' ') -eq 'machine start podman-machine-default --update-connection=false') `
            "unexpected machine argv: $($machineCall.argv -join ' ')"

        $startCall = $case.Calls | Where-Object { $_.argv[0] -eq 'start' } | Select-Object -First 1
        Assert-True ($null -ne $startCall) 'container start was not invoked'
        Assert-True ($case.Elapsed -le 40) "exceeded budget: $($case.Elapsed)s"
    } finally {
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 2. No unnecessary machine start when the API already answers -----------
Invoke-Test -Name 'does not start a machine that is already available' -Body {
    $case = Invoke-Case -Name 'already-up' -ExpectedExit 0 -Params @{
        ReadyTimeoutSeconds = 10
        ProbeTimeoutSeconds = 3
        TotalBudgetSeconds = 30
    } -State @{
        infoOk = $true
        machineStartEffect = $true
        containerExists = $true
        containerRunning = $true
        health = 'healthy'
    }

    try {
        $machineCalls = @($case.Calls | Where-Object { $_.argv[0] -eq 'machine' })
        Assert-True ($machineCalls.Count -eq 0) 'machine start must not run when info already works'
        Assert-LogLine -Log $case.Log -Message 'OpenRecapper está ativo (health=healthy).'
    } finally {
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 3. Container missing ---------------------------------------------------
Invoke-Test -Name 'exits 3 when the container is missing' -Body {
    $case = Invoke-Case -Name 'missing-container' -ExpectedExit 3 -Params @{
        ReadyTimeoutSeconds = 5
        ProbeTimeoutSeconds = 2
        TotalBudgetSeconds = 20
    } -State @{
        infoOk = $true
        containerExists = $false
    }

    try {
        Assert-LogLine -Log $case.Log -Message 'ERRO: container openrecapper não existe. Imagem precisa ser criada/importada.'
    } finally {
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 4. Container refuses to start -----------------------------------------
Invoke-Test -Name 'exits 4 when the container does not stay running' -Body {
    $case = Invoke-Case -Name 'container-wont-start' -ExpectedExit 4 -Params @{
        ReadyTimeoutSeconds = 5
        ProbeTimeoutSeconds = 2
        TotalBudgetSeconds = 20
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $false
        containerStartEffect = $false
    }

    try {
        Assert-LogLine -Log $case.Log -Message 'ERRO: container não ficou em execução.'
    } finally {
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 5. Individual timeout on inspect --------------------------------------
Invoke-Test -Name 'exits 5 on an individual inspect timeout' -Body {
    $case = Invoke-Case -Name 'inspect-timeout' -ExpectedExit 5 -Params @{
        ReadyTimeoutSeconds = 5
        ProbeTimeoutSeconds = 1
        TotalBudgetSeconds = 30
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        inspectDelayMs = 60000
    }

    try {
        Assert-LogLine -Log $case.Log -Message 'ERRO: podman inspect excedeu 1s.'
        Assert-True ($case.Elapsed -le 8) "individual timeout did not bound the call: $($case.Elapsed)s"
    } finally {
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 6. Total budget exhausted --------------------------------------------
Invoke-Test -Name 'exits 6 when the total budget is exhausted' -Body {
    $case = Invoke-Case -Name 'budget' -ExpectedExit 6 -Params @{
        ReadyTimeoutSeconds = 30
        ProbeTimeoutSeconds = 1
        MachineStartTimeoutSeconds = 2
        TotalBudgetSeconds = 6
    } -State @{
        infoOk = $false
        machineStartEffect = $false
        containerExists = $true
        containerRunning = $false
    }

    try {
        Assert-LogLine -Log $case.Log -Message 'ERRO: prazo total de execução esgotado (6 s).'
        Assert-True ($case.Elapsed -le 9) "total budget not enforced: $($case.Elapsed)s"
    } finally {
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 7. Log rotation -------------------------------------------------------
Invoke-Test -Name 'rotates a log larger than MaxLogBytes' -Body {
    $case = Invoke-Case -Name 'rotation' -ExpectedExit 0 -SeedLogBytes 2048 -Params @{
        ReadyTimeoutSeconds = 10
        ProbeTimeoutSeconds = 2
        TotalBudgetSeconds = 30
        MaxLogBytes = 512
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        health = 'healthy'
    }

    try {
        Assert-LogLine -Log $case.Log -Message 'OpenRecapper está ativo (health=healthy).'
        Assert-True (Test-Path -LiteralPath (Join-Path $case.Dir 'startup.log.1')) 'log was not rotated'
    } finally {
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 8. The fake executable really ran and received exact argv -------------
Invoke-Test -Name 'runs the fake executable and preserves argv with spaces' -Body {
    $case = Invoke-Case -Name 'argv' -ExpectedExit 0 -Params @{
        Machine = 'podman machine with space'
        ReadyTimeoutSeconds = 10
        ProbeTimeoutSeconds = 2
        MachineStartTimeoutSeconds = 5
        TotalBudgetSeconds = 30
    } -State @{
        infoOk = $false
        machineStartEffect = $true
        containerExists = $true
        containerRunning = $true
        health = 'healthy'
    }

    try {
        Assert-True ($case.Calls.Count -gt 0) 'the fake executable never ran'
        $machineCall = $case.Calls | Where-Object { $_.argv[0] -eq 'machine' } | Select-Object -First 1
        Assert-True ($null -ne $machineCall) 'machine start call missing'
        Assert-True ($machineCall.argv[2] -eq 'podman machine with space') `
            "spaced argument was mangled: [$($machineCall.argv[2])]"
        Assert-True ($machineCall.argv -contains '--update-connection=false') 'flag missing from argv'
    } finally {
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 9. Descendant processes are terminated -------------------------------
Invoke-Test -Name 'kills descendant processes on timeout' -Body {
    $case = Invoke-Case -Name 'tree' -ExpectedExit 5 -Params @{
        ReadyTimeoutSeconds = 5
        ProbeTimeoutSeconds = 2
        TotalBudgetSeconds = 40
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        spawnOnInspect = $true
        inspectDelayMs = 60000
    }

    try {
        $childPidPath = Join-Path $case.Dir 'child.pid'
        Assert-True (Test-Path -LiteralPath $childPidPath) 'fake did not spawn a descendant'
        $childPid = [int](Get-Content -LiteralPath $childPidPath -Raw)

        Start-Sleep -Milliseconds 1500
        $alive = Get-Process -Id $childPid -ErrorAction SilentlyContinue
        Assert-True ($null -eq $alive) "descendant $childPid is still running"

        foreach ($call in $case.Calls) {
            $survivor = Get-Process -Id ([int]$call.pid) -ErrorAction SilentlyContinue
            Assert-True ($null -eq $survivor) "fake pid $($call.pid) is still running"
        }
    } finally {
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 10. Child holds stdout open ------------------------------------------
Invoke-Test -Name 'reports an unconfirmed tree when a child holds stdout' -Body {
    $case = Invoke-Case -Name 'hold-stdout' -ExpectedExit 5 -HarnessTimeoutMs 40000 -Params @{
        ReadyTimeoutSeconds = 8
        ProbeTimeoutSeconds = 2
        TotalBudgetSeconds = 12
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        health = 'healthy'
        holdStdio = 'stdout'
    }

    $heldPid = 0
    try {
        Assert-True ($case.Log -match 'pipes ou descendentes ainda ativos') `
            "unconfirmed tree was not reported`n--- log ---`n$($case.Log)"
        Assert-True ($case.Log -notmatch 'health=') 'health ran after an unconfirmed tree'
        Assert-True ($case.Elapsed -le 15) "pipe draining exceeded the budget: $($case.Elapsed)s"
        $heldPath = Join-Path $case.Dir 'held.pid'
        if (Test-Path -LiteralPath $heldPath) {
            $heldPid = [int](Get-Content -LiteralPath $heldPath -Raw)
        }
        $deadline = (Get-Date).AddSeconds(2)
        while ((Get-Date) -lt $deadline -and (Get-Process -Id $heldPid -ErrorAction SilentlyContinue)) {
            Start-Sleep -Milliseconds 100
        }
        Assert-True ($null -eq (Get-Process -Id $heldPid -ErrorAction SilentlyContinue)) `
            "held child $heldPid survived the cleanup"
    } finally {
        Stop-LeftoverPids -Pids @($heldPid)
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 11. Child holds stderr open ------------------------------------------
Invoke-Test -Name 'reports an unconfirmed tree when a child holds stderr' -Body {
    $case = Invoke-Case -Name 'hold-stderr' -ExpectedExit 5 -HarnessTimeoutMs 40000 -Params @{
        ReadyTimeoutSeconds = 8
        ProbeTimeoutSeconds = 2
        TotalBudgetSeconds = 12
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        health = 'healthy'
        holdStdio = 'stderr'
    }

    $heldPid = 0
    try {
        Assert-True ($case.Log -match 'pipes ou descendentes ainda ativos') `
            "unconfirmed tree was not reported`n--- log ---`n$($case.Log)"
        Assert-True ($case.Log -notmatch 'health=') 'health ran after an unconfirmed tree'
        Assert-True ($case.Elapsed -le 15) "pipe draining exceeded the budget: $($case.Elapsed)s"
        $heldPath = Join-Path $case.Dir 'held.pid'
        if (Test-Path -LiteralPath $heldPath) {
            $heldPid = [int](Get-Content -LiteralPath $heldPath -Raw)
        }
        $deadline = (Get-Date).AddSeconds(2)
        while ((Get-Date) -lt $deadline -and (Get-Process -Id $heldPid -ErrorAction SilentlyContinue)) {
            Start-Sleep -Milliseconds 100
        }
        Assert-True ($null -eq (Get-Process -Id $heldPid -ErrorAction SilentlyContinue)) `
            "held child $heldPid survived the cleanup"
    } finally {
        Stop-LeftoverPids -Pids @($heldPid)
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 12. Slow taskkill: tree cannot be confirmed inside the budget ---------
Invoke-Test -Name 'fails when taskkill cannot confirm termination in budget' -Body {
    $marker = Join-Path ([System.IO.Path]::GetTempPath()) ('ocr-taskkill-' + [guid]::NewGuid().ToString('n') + '.log')

    $case = Invoke-Case -Name 'slow-taskkill' -ExpectedExit 6 -HarnessTimeoutMs 30000 -TaskkillMarker $marker -TaskkillMode 'hang' -Params @{
        ReadyTimeoutSeconds = 3
        ProbeTimeoutSeconds = 1
        TotalBudgetSeconds = 4
        TaskkillExe = $nodeExe
        TaskkillArgPrefix = @($fakeTaskkill)
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        inspectDelayMs = 60000
    }

    try {
        Assert-True ($case.Elapsed -le 8) "slow taskkill exceeded the budget: $($case.Elapsed)s"
        Assert-True (Test-Path -LiteralPath $marker) 'fake taskkill never ran'
        Assert-True ((Get-Content -LiteralPath $marker | Measure-Object).Count -ge 1) 'fake taskkill marker empty'
        # The hung helper must be gone shortly after the watchdog returns,
        # before the test's own emergency cleanup.
        foreach ($line in (Get-Content -LiteralPath $marker)) {
            if (-not $line.Trim()) { continue }
            $helperPid = [int](($line | ConvertFrom-Json).pid)
            $deadline = (Get-Date).AddSeconds(2)
            while ((Get-Date) -lt $deadline -and (Get-Process -Id $helperPid -ErrorAction SilentlyContinue)) {
                Start-Sleep -Milliseconds 100
            }
            Assert-True ($null -eq (Get-Process -Id $helperPid -ErrorAction SilentlyContinue)) `
                "taskkill helper $helperPid is still alive"
        }
    } finally {
        $pids = @()
        foreach ($call in $case.Calls) { $pids += [int]$call.pid }
        if (Test-Path -LiteralPath $marker) {
            foreach ($line in (Get-Content -LiteralPath $marker)) {
                if (-not $line.Trim()) { continue }
                try { $pids += [int](($line | ConvertFrom-Json).pid) } catch { }
            }
        }
        Stop-LeftoverPids -Pids $pids
        Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 12b. taskkill receives separate argv flags ---------------------------
Invoke-Test -Name 'passes /PID, pid, /T and /F as separate arguments' -Body {
    $marker = Join-Path ([System.IO.Path]::GetTempPath()) ('ocr-taskkill-argv-' + [guid]::NewGuid().ToString('n') + '.log')

    $case = Invoke-Case -Name 'taskkill-argv' -ExpectedExit 5 -HarnessTimeoutMs 30000 -TaskkillMarker $marker -Params @{
        ReadyTimeoutSeconds = 5
        ProbeTimeoutSeconds = 1
        TotalBudgetSeconds = 10
        TaskkillExe = $nodeExe
        TaskkillArgPrefix = @($fakeTaskkill)
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        inspectDelayMs = 60000
    }

    try {
        Assert-True (Test-Path -LiteralPath $marker) 'fake taskkill never ran'
        $line = Get-Content -LiteralPath $marker | Where-Object { $_.Trim() } | Select-Object -First 1
        $entry = $line | ConvertFrom-Json
        $argv = @($entry.argv)

        Assert-True ($argv -contains '/PID') 'missing /PID argument'
        Assert-True ($argv -contains '/T') 'missing /T argument'
        Assert-True ($argv -contains '/F') 'missing /F argument'

        $pidIndex = [array]::IndexOf($argv, '/PID')
        Assert-True ($pidIndex -ge 0 -and $pidIndex + 1 -lt $argv.Count) 'PID index missing'
        Assert-True ($argv[$pidIndex + 1] -match '^\d+$') 'PID is not a separate numeric argument'

        foreach ($argument in $argv) {
            Assert-True ($argument -notmatch '^/PID\s+\d+\s+/T') "flags were merged: $argument"
        }
        Assert-True ($case.Elapsed -le 8) "argv test exceeded the budget: $($case.Elapsed)s"
    } finally {
        $pids = @()
        foreach ($call in $case.Calls) { $pids += [int]$call.pid }
        if (Test-Path -LiteralPath $marker) {
            foreach ($line in (Get-Content -LiteralPath $marker)) {
                if (-not $line.Trim()) { continue }
                try { $pids += [int](($line | ConvertFrom-Json).pid) } catch { }
            }
        }
        Stop-LeftoverPids -Pids $pids
        Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 12c. taskkill fails; fallback + job still clean the tree --------------
Invoke-Test -Name 'recovers when taskkill fails' -Body {
    $marker = Join-Path ([System.IO.Path]::GetTempPath()) ('ocr-taskkill-fail-' + [guid]::NewGuid().ToString('n') + '.log')

    $case = Invoke-Case -Name 'taskkill-fail' -ExpectedExit 5 -HarnessTimeoutMs 30000 -TaskkillMarker $marker -TaskkillMode 'fail' -Params @{
        ReadyTimeoutSeconds = 5
        ProbeTimeoutSeconds = 1
        TotalBudgetSeconds = 10
        TaskkillExe = $nodeExe
        TaskkillArgPrefix = @($fakeTaskkill)
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        inspectDelayMs = 60000
    }

    try {
        Assert-True ($case.Elapsed -le 8) "taskkill failure exceeded the budget: $($case.Elapsed)s"
        foreach ($call in $case.Calls) {
            $leftover = Get-Process -Id ([int]$call.pid) -ErrorAction SilentlyContinue
            Assert-True ($null -eq $leftover) "podman pid $($call.pid) survived a failed taskkill"
        }
    } finally {
        $pids = @()
        foreach ($call in $case.Calls) { $pids += [int]$call.pid }
        if (Test-Path -LiteralPath $marker) {
            foreach ($line in (Get-Content -LiteralPath $marker)) {
                if (-not $line.Trim()) { continue }
                try { $pids += [int](($line | ConvertFrom-Json).pid) } catch { }
            }
        }
        Stop-LeftoverPids -Pids $pids
        Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 12d. A persistent descendant survives a successful run --------------
Invoke-Test -Name 'keeps a persistent descendant after a successful run' -Body {
    $case = Invoke-Case -Name 'detached-descendant' -ExpectedExit 0 -HarnessTimeoutMs 30000 -Params @{
        ReadyTimeoutSeconds = 8
        ProbeTimeoutSeconds = 2
        TotalBudgetSeconds = 15
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        health = 'healthy'
        spawnDetachedOnInspect = $true
    }

    $detachedPid = 0
    try {
        $pidPath = Join-Path $case.Dir 'detached.pid'
        Assert-True (Test-Path -LiteralPath $pidPath) 'fake did not spawn a detached descendant'
        $detachedPid = [int](Get-Content -LiteralPath $pidPath -Raw)

        Start-Sleep -Milliseconds 500
        Assert-True ($null -ne (Get-Process -Id $detachedPid -ErrorAction SilentlyContinue)) `
            "persistent descendant $detachedPid was killed by a successful run"
        Assert-LogLine -Log $case.Log -Message 'OpenRecapper está ativo (health=healthy).'
    } finally {
        Stop-LeftoverPids -Pids @($detachedPid)
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 12e. Unconfirmed tree is a failure, never a success ------------------
# A descendant surviving its root cannot be reproduced reliably on this host
# (TerminateProcess takes the child with it), so the decision path is injected.
Invoke-Test -Name 'fails when the tree cannot be confirmed' -Body {
    $case = Invoke-Case -Name 'unconfirmed-tree' -ExpectedExit 5 -HarnessTimeoutMs 30000 -Params @{
        ReadyTimeoutSeconds = 5
        ProbeTimeoutSeconds = 2
        TotalBudgetSeconds = 20
        SimulateTreeUnconfirmed = 'true'
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        health = 'healthy'
    }

    try {
        Assert-True ($case.Log -match 'pipes ou descendentes ainda ativos') `
            "unconfirmed tree was not reported`n--- log ---`n$($case.Log)"
        Assert-True ($case.Log -notmatch 'health=') 'health ran after an unconfirmed tree'
    } finally {
        foreach ($call in $case.Calls) { Stop-LeftoverPids -Pids @([int]$call.pid) }
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 12f. Short-lived descendant exits on its own after success -----------
Invoke-Test -Name 'reaps a short-lived descendant on success' -Body {
    $case = Invoke-Case -Name 'short-lived-child' -ExpectedExit 0 -HarnessTimeoutMs 30000 -Params @{
        ReadyTimeoutSeconds = 8
        ProbeTimeoutSeconds = 2
        TotalBudgetSeconds = 15
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        health = 'healthy'
        spawnShortLivedOnInspect = $true
    }

    $shortPid = 0
    try {
        $pidPath = Join-Path $case.Dir 'shortlived.pid'
        Assert-True (Test-Path -LiteralPath $pidPath) 'fake did not spawn a short-lived descendant'
        $shortPid = [int](Get-Content -LiteralPath $pidPath -Raw)
        $deadline = (Get-Date).AddSeconds(3)
        while ((Get-Date) -lt $deadline -and (Get-Process -Id $shortPid -ErrorAction SilentlyContinue)) {
            Start-Sleep -Milliseconds 100
        }
        Assert-True ($null -eq (Get-Process -Id $shortPid -ErrorAction SilentlyContinue)) `
            "short-lived descendant $shortPid did not exit"
        Assert-LogLine -Log $case.Log -Message 'OpenRecapper está ativo (health=healthy).'
    } finally {
        Stop-LeftoverPids -Pids @($shortPid)
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 12g. A failed command does not leave descendants alive ---------------
Invoke-Test -Name 'kills the descendants of a failed command' -Body {
    $case = Invoke-Case -Name 'failed-command-child' -ExpectedExit 3 -HarnessTimeoutMs 30000 -Params @{
        ReadyTimeoutSeconds = 8
        ProbeTimeoutSeconds = 2
        TotalBudgetSeconds = 15
    } -State @{
        infoOk = $true
        containerExists = $false
        spawnDetachedOnInspect = $true
    }

    $detachedPid = 0
    try {
        $pidPath = Join-Path $case.Dir 'detached.pid'
        Assert-True (Test-Path -LiteralPath $pidPath) 'fake did not spawn a descendant'
        $detachedPid = [int](Get-Content -LiteralPath $pidPath -Raw)
        $deadline = (Get-Date).AddSeconds(2)
        while ((Get-Date) -lt $deadline -and (Get-Process -Id $detachedPid -ErrorAction SilentlyContinue)) {
            Start-Sleep -Milliseconds 100
        }
        Assert-True ($null -eq (Get-Process -Id $detachedPid -ErrorAction SilentlyContinue)) `
            "descendant $detachedPid survived a failed command"
        Assert-True ($case.Log -match 'container openrecapper não existe') `
            "failure was not reported`n--- log ---`n$($case.Log)"
    } finally {
        Stop-LeftoverPids -Pids @($detachedPid)
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 12h. Timeout kills every descendant ---------------------------------
Invoke-Test -Name 'kills every descendant on timeout' -Body {
    $case = Invoke-Case -Name 'timeout-many-children' -ExpectedExit 5 -HarnessTimeoutMs 40000 -Params @{
        ReadyTimeoutSeconds = 5
        ProbeTimeoutSeconds = 2
        TotalBudgetSeconds = 20
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $true
        inspectDelayMs = 60000
        spawnOnInspect = $true
        spawnDetachedOnInspect = $true
    }

    $pids = @()
    try {
        foreach ($name in @('child.pid', 'detached.pid')) {
            $pidPath = Join-Path $case.Dir $name
            Assert-True (Test-Path -LiteralPath $pidPath) "fake did not spawn $name"
            $pids += [int](Get-Content -LiteralPath $pidPath -Raw)
        }
        foreach ($childPid in $pids) {
            $deadline = (Get-Date).AddSeconds(2)
            while ((Get-Date) -lt $deadline -and (Get-Process -Id $childPid -ErrorAction SilentlyContinue)) {
                Start-Sleep -Milliseconds 100
            }
            Assert-True ($null -eq (Get-Process -Id $childPid -ErrorAction SilentlyContinue)) `
                "descendant $childPid survived a timeout"
        }
    } finally {
        Stop-LeftoverPids -Pids $pids
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 13. Budget expires before the health check ---------------------------
Invoke-Test -Name 'does not call health after the deadline' -Body {
    $case = Invoke-Case -Name 'budget-health' -ExpectedExit 6 -HarnessTimeoutMs 30000 -Params @{
        ReadyTimeoutSeconds = 30
        ProbeTimeoutSeconds = 5
        TotalBudgetSeconds = 6
        MachineStartTimeoutSeconds = 10
    } -State @{
        infoOk = $true
        containerExists = $true
        containerRunning = $false
        containerStartEffect = $true
        inspectDelayMs = 3000
        startDelayMs = 3000
    }

    try {
        Assert-True ($case.Elapsed -le 9) "budget exceeded: $($case.Elapsed)s"
        $healthCalls = @($case.Calls | Where-Object { ($_.argv -join ' ') -match 'State\.Health' })
        Assert-True ($healthCalls.Count -eq 0) 'health check ran after the deadline'

        $timestamps = @($case.Calls | ForEach-Object { [int64]$_.ts })
        if ($timestamps.Count -gt 1) {
            $span = ($timestamps | Measure-Object -Maximum).Maximum - ($timestamps | Measure-Object -Minimum).Minimum
            Assert-True ($span -le 8000) "external calls span ${span}ms, beyond budget + tolerance"
        }
    } finally {
        Remove-Item -LiteralPath $case.Dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- 14. Quoting helper unit tests ---------------------------------------
Invoke-Test -Name 'quotes arguments the way CommandLineToArgvW expects' -Body {
    Assert-True ((ConvertTo-WindowsArgument 'plain') -eq 'plain') 'plain'
    Assert-True ((ConvertTo-WindowsArgument 'two words') -eq '"two words"') 'spaces'
    Assert-True ((ConvertTo-WindowsArgument 'a"b') -eq '"a\"b"') 'embedded quote'
    Assert-True ((ConvertTo-WindowsArgument 'a\b') -eq 'a\b') 'plain backslash'
    Assert-True ((ConvertTo-WindowsArgument 'a b\') -eq '"a b\\"') 'trailing backslash before quote'
    Assert-True ((ConvertTo-WindowsArgument '') -eq '""') 'empty'
}

Write-Host ''
Write-Host ("Passed: {0}  Failed: {1}" -f $script:Passed, $script:Failed)
if ($script:Failed -gt 0) { exit 1 }
exit 0


