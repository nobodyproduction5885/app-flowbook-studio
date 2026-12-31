# Flowbook Studio

**Application** · Source under review

Build analytical workbooks with repeatable data transformations and an optional DuckDB desktop backend.

[Architecture](docs/ARCHITECTURE.md) · [Roadmap](docs/ROADMAP.md) · [Current scope](docs/STATUS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Notices](THIRD_PARTY_NOTICES.md)

## Try a small example

Start with [`examples/accounts-payable.flowbook.json`](examples/accounts-payable.flowbook.json).

Run the checks below to prepare synthetic examples, then run `npm run dev` and open [the local application](http://127.0.0.1:1420). Add a note to INV-24001, replace the source with `ap-aging-v2.csv` and look for the retained orphan. Replace it again with `ap-aging-v1.csv` to recover the note. One fixture intentionally contains malformed JSON. Check how the browser reports that input before trying the optional desktop backend.

## Scope and data

The browser application and optional DuckDB desktop build have separate dependencies. Use a sample workbook to check expected output before importing real data.

Use fictional inputs in a separate workspace. Keep credentials, personal data, exports and backups outside the checkout.

## Check the source

Use Node 24.18 or a compatible later 24.x release and npm. See [package scripts](package.json) for the available checks. From the parent of a clean app-flowbook-studio/ checkout, run the commands below. `npm test` creates missing sample files in the examples directory and preserves existing files.

```sh
cd app-flowbook-studio
npm test
node scripts/verify.mjs
```

The Windows build script requires stable Rust and Cargo 1.97.1 or newer and the committed lockfile. Check the prerequisites with `pwsh -NoProfile -File scripts/build-windows.ps1 -CheckToolchainOnly`. Native connections use bundled DuckDB, JSON and Parquet with automatic extension installation disabled. Open only copies of existing databases until compatibility has been checked.

These checks cover selected components. See [validation boundaries](docs/STATUS.md) before using the results to assess a release.

## Windows native source checks

Use a clean checkout with Python 3.10+, Git, Rust, rustfmt, MSVC and the Windows SDK. Run the following from the repository root. The first command downloads the locked crates for Windows if needed. The remaining commands run offline.

```powershell
cargo fetch --locked --manifest-path src-tauri/Cargo.toml --target x86_64-pc-windows-msvc
python -I tests/test_native_qualification.py
python -I scripts/qualify-native.py --head (git rev-parse HEAD) --evidence "../flowbook-native-$([guid]::NewGuid())"
```

The [native check](scripts/qualify-native.py) runs rustfmt, locked Cargo check and locked Cargo tests. Start it directly from a fresh process after source inspection. Compiling bundled DuckDB can take much longer than ten minutes. The check has a two-hour total deadline and uses two build workers by default. Use `--jobs 1` to reduce resource use. A private Windows job closes the process tree on exit. If job assignment fails the build cannot start.

Keep the new evidence folder private. It contains per-stage output, errors, and a result file with the revision, commands, versions and durations. Only a final PASS counts. A RUNNING record after interruption is inconclusive. Inspect any live build before retrying in a fresh evidence directory. These checks do not launch WebView2 or produce installers.

### Optional automated desktop bridge check

With WebView2 installed, add `--webview2` to the native check in a fresh evidence directory. This runs the source suite first, then launches one hidden test window with the embedded frontend and the desktop command handlers. No development server or remote debugging port is needed.

```powershell
python -I scripts/qualify-native.py --head (git rev-parse HEAD) --webview2 --evidence "../flowbook-bridge-$([guid]::NewGuid())"
```

The test creates a new catalog and browser profile under the private evidence directory. It checks application startup, engine metadata, an empty catalog, synthetic table registration, stale fingerprint rejection, sorted paging, search and release. A pass requires both the runtime marker and one successful Rust bridge test. The recorded Edge version comes from the user agent and may be reduced. Keep the profile private. This check does not exercise the file picker, real imports, installer lifecycle or release signing.

## License

[MIT](LICENSE) applies to the original project material. Third-party components retain their own terms.
