# Install only on a clean, disposable runner. Never replace a user's desktop app.
param([Parameter(Mandatory)][string]$CliPackage)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$IsWindows -or !$env:SWITCHYARD_CONFIG) {
    throw 'Expected a disposable Windows runner with a dedicated config.'
}

$version = (Get-Content desktop/package.json -Raw | ConvertFrom-Json).version
$name = "Switchyard-Setup-$version.exe"
$setup = Get-Item -LiteralPath "desktop/release/$name"
$channel = node scripts/release/channel.mjs "v$version"
$feed = (Get-Content -LiteralPath "desktop/release/$channel.yml").Trim()
$digest = (Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA512).Hash
$hash = [Convert]::ToBase64String([Convert]::FromHexString($digest))
foreach ($line in @("version: $version", "path: $name", "- url: $name", "size: $($setup.Length)")) {
    if ($feed -cnotcontains $line) { throw "Missing updater metadata for $name ($line)" }
}
if (@($feed -ceq "sha512: $hash").Count -ne 2) { throw 'Updater checksums do not match the installer.' }
Write-Host "Verified $name against $channel.yml. SHA512 $hash"

$install = Start-Process -FilePath $setup.FullName -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
if ($install.ExitCode -ne 0) { throw "Installer exited with $($install.ExitCode)" }
$apps = @(Get-Item "$env:LOCALAPPDATA/Programs/*/Switchyard.exe")
if ($apps.Count -ne 1 -or $apps[0].VersionInfo.FileVersion -ne $version) {
    throw "Expected exactly one installed Switchyard $version"
}

$env:SWITCHYARD_DESKTOP_SMOKE = '1'
$log = "$env:APPDATA/Switchyard/logs/switchyard-desktop.log"
$proof = "Desktop smoke v$version autologin=true rootStatus=200"
foreach ($launch in 1, 2) {
    $app = Start-Process -FilePath $apps[0].FullName -WindowStyle Hidden -Wait -PassThru
    if ($app.ExitCode -ne 0) { throw "Launch $launch exited with $($app.ExitCode)" }
    if (@(Select-String -LiteralPath $log -SimpleMatch -Pattern $proof).Count -ne $launch) {
        throw "Launch $launch did not confirm a signed-in dashboard."
    }
    Write-Host "Launch $launch passed. $proof"
}

npm install --prefix "$env:RUNNER_TEMP/mcp" --ignore-scripts --no-fund --no-audit --no-save $CliPackage
node scripts/ci/windows-mcp.mjs "$env:RUNNER_TEMP/mcp/node_modules/switchyard-cli/dist/cli.js"
