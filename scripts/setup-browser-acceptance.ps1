[CmdletBinding()]
param(
    [string]$EnvironmentPath = '.venv-browser',
    [switch]$InstallChromium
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
    $PyLauncher = Get-Command py -ErrorAction SilentlyContinue
    $PythonCommand = Get-Command python -ErrorAction SilentlyContinue

    if ($PyLauncher) {
        & $PyLauncher.Source -3 -m venv $VenvPath
    }
    elseif ($PythonCommand) {
        & $PythonCommand.Source -m venv $VenvPath
    }
    else {
        throw 'Python 3 is required to create the browser-acceptance environment.'
    }
}

if (-not (Test-Path $VenvPython)) {
    throw "The browser-acceptance virtual environment was not created at $VenvPath."
}

& $VenvPython -m pip install `
    --disable-pip-version-check `
    --requirement (Join-Path $Root 'requirements-browser.txt')

if ($InstallChromium) {
    & $VenvPython -m playwright install chromium
}

Write-Host "Browser acceptance environment ready: $VenvPython"
Write-Host 'Run: pwsh .\scripts\run-browser-acceptance.ps1'
