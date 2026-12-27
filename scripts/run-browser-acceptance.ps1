[CmdletBinding()]
param(
    [string]$EnvironmentPath = '.venv-browser'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$VenvPath = if ([System.IO.Path]::IsPathRooted($EnvironmentPath)) {
    $EnvironmentPath
}
else {
    Join-Path $Root $EnvironmentPath
}
$VenvPython = Join-Path $VenvPath 'Scripts\python.exe'

if (-not (Test-Path $VenvPython)) {
    throw 'Browser acceptance dependencies are not installed. Run pwsh .\scripts\setup-browser-acceptance.ps1 first.'
}

$ScreenshotStaging = Join-Path ([System.IO.Path]::GetTempPath()) ("flowbook-browser-evidence-{0}" -f [guid]::NewGuid().ToString('N'))
$PreviousScreenshotOutput = $env:FLOWBOOK_SCREENSHOT_OUTPUT
New-Item -ItemType Directory -Path $ScreenshotStaging -Force | Out-Null
$env:FLOWBOOK_SCREENSHOT_OUTPUT = $ScreenshotStaging

try {
    & $VenvPython (Join-Path $Root 'scripts\browser-acceptance.py')

    $ScreenshotDestination = Join-Path $Root 'docs\screenshots'
    New-Item -ItemType Directory -Path $ScreenshotDestination -Force | Out-Null
    Get-ChildItem -Path $ScreenshotStaging -Filter '*.png' -File |
        Copy-Item -Destination $ScreenshotDestination -Force
}
finally {
    if ($null -eq $PreviousScreenshotOutput) {
        Remove-Item Env:FLOWBOOK_SCREENSHOT_OUTPUT -ErrorAction SilentlyContinue
    }
    else {
        $env:FLOWBOOK_SCREENSHOT_OUTPUT = $PreviousScreenshotOutput
    }
    Remove-Item -Path $ScreenshotStaging -Recurse -Force -ErrorAction SilentlyContinue
}
