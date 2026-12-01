<#
  Windows command-line quoting for native processes.

  Implements the Microsoft C runtime rules (the ones CommandLineToArgvW
  interprets): wrap in quotes when the argument contains whitespace or a
  quote, double the backslashes that precede a quote, and double trailing
  backslashes inside a quoted argument.

  Used by the watchdog and by its tests so both sides agree.
#>
function ConvertTo-WindowsArgument {
    param([AllowEmptyString()][string]$Value)

    if ($null -eq $Value) { return '""' }
    if ($Value.Length -eq 0) { return '""' }
    if ($Value -notmatch '[\s"]') { return $Value }

    $builder = New-Object System.Text.StringBuilder
    [void]$builder.Append('"')

    $backslashes = 0
    foreach ($character in $Value.ToCharArray()) {
        if ($character -eq '\') {
            $backslashes++
            continue
        }

        if ($character -eq '"') {
            # 2n+1 backslashes: n literal ones plus the escape for the quote.
            [void]$builder.Append('\' * (2 * $backslashes + 1))
            [void]$builder.Append('"')
            $backslashes = 0
            continue
        }

        if ($backslashes -gt 0) {
            [void]$builder.Append('\' * $backslashes)
            $backslashes = 0
        }

        [void]$builder.Append($character)
    }

    if ($backslashes -gt 0) {
        [void]$builder.Append('\' * (2 * $backslashes))
    }

    [void]$builder.Append('"')
    return $builder.ToString()
}
