# Flowbook Studio

**Application** · Source under review

Build analytical workbooks with repeatable data transformations and an optional DuckDB desktop backend.

[Current scope](docs/STATUS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Notices](THIRD_PARTY_NOTICES.md)

## Try a small example

Start with [`examples/accounts-payable.flowbook.json`](examples/accounts-payable.flowbook.json).

Inspect a workbook before importing the monthly batch. One fixture intentionally contains malformed JSON. Check how the browser reports that input before trying the optional desktop backend.

## Scope and data

The browser application and optional DuckDB desktop build have separate dependencies. Use a sample workbook to check expected output before importing real data.

Use fictional inputs in a separate workspace. Keep credentials, personal data, exports and backups outside the checkout.

## Check the source

Use Node 24.18 or a compatible later 24.x release and npm. See [package scripts](package.json) for the available checks. From the parent of a clean app-flowbook-studio/ checkout, run the commands below. The test command creates missing sample files in the examples directory and preserves existing files.

```sh
cd app-flowbook-studio
npm test
```

Use Rust 1.99 for the optional desktop build with bundled DuckDB. The locked dependencies require newer tools than the crate’s language minimum. Open only copies of existing databases until compatibility has been checked.

These checks cover selected components. See [validation boundaries](docs/STATUS.md) before using the results to assess a release.

## License

[MIT](LICENSE) applies to the original project material. Third-party components retain their own terms.
