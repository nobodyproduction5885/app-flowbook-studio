$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Parent = Split-Path -Parent $Root
$Name = 'app-flowbook-studio'
$Destination = Join-Path $Parent "$Name.zip"
$ChecksumPath = "$Destination.sha256"
Set-Location $Root

if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'Git is required to create a clean source archive.' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js 22 or newer is required.' }
$WorkingTreeChanges = @(git status --porcelain)
if ($WorkingTreeChanges.Count -gt 0) { throw 'Commit or discard working-tree changes before packaging.' }

git rev-parse --verify HEAD | Out-Null
node scripts/verify.mjs
if (Test-Path $Destination) { Remove-Item $Destination -Force }
if (Test-Path $ChecksumPath) { Remove-Item $ChecksumPath -Force }

git archive --format=zip "--output=$Destination" "--prefix=$Name/" HEAD
$Hash = (Get-FileHash -Algorithm SHA256 $Destination).Hash.ToLowerInvariant()
"$Hash  $(Split-Path -Leaf $Destination)" | Set-Content -Path $ChecksumPath -Encoding ascii
Write-Host "Created $Destination"
Write-Host "Created $ChecksumPath"
