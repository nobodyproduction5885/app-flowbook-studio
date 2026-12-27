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

$RustVersionText = (rustc --version)
if ($RustVersionText -notmatch 'rustc\s+(\d+\.\d+\.\d+)') { throw "Could not parse rustc version: $RustVersionText" }
if ([version]$Matches[1] -lt [version]'1.85.1') { throw "Rust 1.85.1 or newer is required; found $($Matches[1])." }

if (Get-Command rustup -ErrorAction SilentlyContinue) {
  $InstalledTargets = rustup target list --installed
  if ($InstalledTargets -notcontains 'x86_64-pc-windows-msvc') {
    throw 'The x86_64-pc-windows-msvc Rust target is required.'
  }
}

node scripts/verify.mjs
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check

$LockFile = Join-Path $Root 'src-tauri/Cargo.lock'
if (-not (Test-Path $LockFile)) {
  Write-Warning 'src-tauri/Cargo.lock is missing; generating it before native validation.'
  cargo generate-lockfile --manifest-path src-tauri/Cargo.toml
}

cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
npx --yes @tauri-apps/cli@2.11.2 build
