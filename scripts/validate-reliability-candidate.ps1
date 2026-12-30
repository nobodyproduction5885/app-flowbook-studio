[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[0-9a-f]{40}$')]
    [string]$ExpectedHead,

    [string]$RemoteRef = '@{upstream}',

    [switch]$ResetGeneratedEvidence
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

function Get-RepositoryChanges {
    $Tracked = @(git diff --name-only --)
    $Staged = @(git diff --cached --name-only --)
    if ($Staged.Count) { throw 'Staged changes must be reviewed before validation.' }
    $Untracked = @(git ls-files --others --exclude-standard)
    $Combined = @($Tracked) + @($Untracked)
    return @($Combined | Where-Object { $_ } | Sort-Object -Unique)
}

function Test-GeneratedEvidencePath {
    param([Parameter(Mandatory = $true)][string]$Path)
    return $Path -match '^docs/(?:browser-acceptance\.json|screenshots/[^/]+\.png)$'
}

$RemoteHead = (git rev-parse $RemoteRef).Trim()
if ($RemoteHead -ne $ExpectedHead) {
    throw "Remote ref $RemoteRef is $RemoteHead; expected $ExpectedHead. Fetch the remote and use the current candidate."
}

$ActualHead = (git rev-parse HEAD).Trim()
if ($ActualHead -ne $ExpectedHead) {
    throw "Checked-out HEAD is $ActualHead; expected $ExpectedHead."
}

$InitialChanges = @(Get-RepositoryChanges)
$UnexpectedInitialChanges = @($InitialChanges | Where-Object { -not (Test-GeneratedEvidencePath $_) })
if ($UnexpectedInitialChanges.Count -gt 0) {
    throw "The worktree contains non-evidence changes:`n$($UnexpectedInitialChanges -join [Environment]::NewLine)"
}

if ($InitialChanges.Count -gt 0) {
    if (-not $ResetGeneratedEvidence) {
        throw 'Generated browser evidence from an earlier run is present. Re-run with -ResetGeneratedEvidence after reviewing the listed files.'
    }

    $TrackedChanges = @(git diff --name-only --)
    foreach ($Path in $TrackedChanges) {
        if (Test-GeneratedEvidencePath $Path) {
            git restore --worktree -- $Path
        }
    }

    $UntrackedChanges = @(git ls-files --others --exclude-standard)
    foreach ($Path in $UntrackedChanges) {
        if (Test-GeneratedEvidencePath $Path) {
            Remove-Item -LiteralPath (Join-Path $Root $Path) -Force -ErrorAction SilentlyContinue
        }
    }
}

$RemainingChanges = @(Get-RepositoryChanges)
if ($RemainingChanges.Count -gt 0) {
    throw "The worktree is not clean after generated-evidence cleanup:`n$($RemainingChanges -join [Environment]::NewLine)"
}

Write-Host "Testing exact candidate: $ActualHead"

node .\scripts\verify.mjs

$VenvPython = Join-Path $Root '.venv-browser\Scripts\python.exe'
if (-not (Test-Path $VenvPython)) {
    & (Join-Path $Root 'scripts\setup-browser-acceptance.ps1')
}

& (Join-Path $Root 'scripts\run-browser-acceptance.ps1')

$EvidencePath = Join-Path $Root 'docs\browser-acceptance.json'
if (-not (Test-Path $EvidencePath)) {
    throw 'Browser acceptance completed without generating docs\browser-acceptance.json.'
}

$Evidence = Get-Content $EvidencePath -Raw | ConvertFrom-Json
if ($Evidence.tested_code_sha -ne $ActualHead) {
    throw "Evidence SHA mismatch. Expected $ActualHead but evidence records $($Evidence.tested_code_sha)."
}
if ($Evidence.passed -ne $true) {
    throw 'Browser acceptance evidence does not report passed=true.'
}

$ConsoleErrors = @($Evidence.console_errors)
if ($ConsoleErrors.Count -gt 0) {
    throw "Browser acceptance recorded console/page errors:`n$($ConsoleErrors -join [Environment]::NewLine)"
}

$FailedAssertions = @(
    $Evidence.PSObject.Properties |
        Where-Object { $_.Value -is [bool] -and $_.Name -ne 'passed' -and $_.Value -ne $true } |
        ForEach-Object { $_.Name }
)
if ($FailedAssertions.Count -gt 0) {
    throw "Browser acceptance contains failed assertions:`n$($FailedAssertions -join [Environment]::NewLine)"
}

$FinalChanges = @(Get-RepositoryChanges)
$UnexpectedFinalChanges = @($FinalChanges | Where-Object { -not (Test-GeneratedEvidencePath $_) })
if ($UnexpectedFinalChanges.Count -gt 0) {
    throw "Validation modified non-evidence files:`n$($UnexpectedFinalChanges -join [Environment]::NewLine)"
}

Write-Host ''
Write-Host 'Reliability candidate validation: PASS'
Write-Host "Tested-code SHA: $ActualHead"
Write-Host "Evidence assertions: $(@($Evidence.PSObject.Properties | Where-Object { $_.Value -is [bool] -and $_.Name -ne 'passed' }).Count)"
Write-Host 'Generated evidence files:'
git status --short
