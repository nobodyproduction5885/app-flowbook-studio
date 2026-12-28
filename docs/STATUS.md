# Flowbook Studio · Current scope

Build analytical workbooks with repeatable data transformations and an optional DuckDB desktop backend.

The browser application and optional DuckDB desktop build have separate dependencies. Use a sample workbook to check expected output before importing real data.

## Validation boundaries

Start with the [source instructions](../README.md) and the [example or implementation](../examples/accounts-payable.flowbook.json). Compare the observed result with the expected behavior before relying on it.

The optional desktop build uses Rust 1.88 or later and bundled DuckDB. Open only copies of existing databases until compatibility has been checked.

Run `python scripts/check-public-source.py` with Python 3.10 or later for an offline link and inventory check. It does not install dependencies, start a service or validate application behavior.

## Test references

- [`tests/browser-entry.test.mjs`](../tests/browser-entry.test.mjs)
- [`tests/csv.test.mjs`](../tests/csv.test.mjs)
- [`tests/examples.test.mjs`](../tests/examples.test.mjs)

## Reporting results

Record the commit, operating system, tool versions, exact command and observed output. Distinguish source checks from interactive use, installation and release qualification. Mark checks that require unavailable inputs as unverified.
