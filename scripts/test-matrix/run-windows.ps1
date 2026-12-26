#Requires -Version 5.1
[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$Branch,
    [switch]$DryRun,
    [ValidateRange(1, 65535)][int]$Port,
    [switch]$KeepArtifacts,
    [string]$OutDir,
    [string]$Json,
    [string]$Markdown,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs
)

$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) {
    Write-Error 'Install Node.js 22, reopen PowerShell, and try again.'
    exit 1
}
if ($ExtraArgs -match '^--target(=|$)') {
    Write-Error 'This wrapper only runs windows-docker. Use run.mjs to select another target.'
    exit 1
}

$nodeArgs = @((Join-Path $PSScriptRoot 'run.mjs'), '--target', 'windows-docker')
if ($Branch)        { $nodeArgs += @('--branch', $Branch) }
if ($DryRun)        { $nodeArgs += '--dry-run' }
if ($Port)          { $nodeArgs += @('--port', "$Port") }
if ($KeepArtifacts) { $nodeArgs += '--keep-artifacts' }
if ($OutDir)        { $nodeArgs += @('--out-dir', $OutDir) }
if ($Json)          { $nodeArgs += @('--json', $Json) }
if ($Markdown)      { $nodeArgs += @('--markdown', $Markdown) }

& $node.Source @nodeArgs @ExtraArgs
exit $LASTEXITCODE
