# Flowbook Studio · Current scope

Build analytical workbooks with repeatable data transformations and an optional DuckDB desktop backend.

The browser application and optional DuckDB desktop build have separate dependencies. Use a sample workbook to check expected output before importing real data.

## Validation boundaries

Start with the [source instructions](../README.md) and the [example or implementation](../examples/accounts-payable.flowbook.json). Compare the observed result with the expected behavior before relying on it.

The Windows build script checks for stable Rust and Cargo 1.97.1 or newer, based on the tested source toolchain. Rust 1.88 is the crate language floor only. The optional WebView2 check runs separately from the default source suite. Open only copies of existing databases until compatibility has been checked.

Run `python scripts/check-public-source.py` with Python 3.10 or later for an offline link and inventory check. It does not install dependencies, start a service or validate application behavior.

## Development status

The technical alpha supports recurring imports, Flow transformations, calculated columns, stable-key review, recovery and deterministic v2 export. See [architecture](ARCHITECTURE.md) for authority boundaries and [roadmap](ROADMAP.md) for outstanding qualification. Large projects can exhaust memory during serialization or backup. Fixed-precision accounting, native publication and signed installer distribution remain unqualified.

## Test references

- [`tests/browser-entry.test.mjs`](../tests/browser-entry.test.mjs)
- [`tests/csv.test.mjs`](../tests/csv.test.mjs)
- [`tests/examples.test.mjs`](../tests/examples.test.mjs)

## Reporting results

Record the commit, operating system, tool versions, exact command and observed output. Distinguish source checks from interactive use, installation and release qualification. Mark checks that require unavailable inputs as unverified.
