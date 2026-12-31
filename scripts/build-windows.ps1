param([switch]$CheckToolchainOnly)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

if ($env:OS -ne 'Windows_NT') { throw 'The desktop package must be built on Windows.' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js 22 or newer is required.' }
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) { throw 'Rust/Cargo is required. Install the stable MSVC Rust toolchain first.' }
if (-not (Get-Command rustc -ErrorAction SilentlyContinue)) { throw 'rustc is required.' }

$NodeVersionText = (node --version).TrimStart('v')
if ([version]$NodeVersionText -lt [version]'22.0.0') { throw "Node.js 22 or newer is required; found $NodeVersionText." }

foreach ($Tool in 'rustc', 'cargo') {
  $VersionText = & $Tool --version
  if ($VersionText -notmatch "^$Tool\s+(\d+\.\d+\.\d+)(?:\s|$)" -or [version]$Matches[1] -lt [version]'1.97.1') {
    throw "The Windows build requires stable $Tool 1.97.1 or newer. Found $VersionText."
  }
}

if (Get-Command rustup -ErrorAction SilentlyContinue) {
  $InstalledTargets = rustup target list --installed
  if ($InstalledTargets -notcontains 'x86_64-pc-windows-msvc') {
    throw 'The x86_64-pc-windows-msvc Rust target is required.'
  }
}

$LockFile = Join-Path $Root 'src-tauri/Cargo.lock'
if (-not (Test-Path -LiteralPath $LockFile -PathType Leaf)) {
  throw 'Restore the committed src-tauri/Cargo.lock before building.'
}
if ($CheckToolchainOnly) { return }

node scripts/verify.mjs
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
npx --yes @tauri-apps/cli@2.11.2 build
