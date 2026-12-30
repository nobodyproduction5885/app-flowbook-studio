# Workbook experiments

These modules live outside the shipped web directory. They are not used by application load, save, backup, calculation or publication.

## Disposable storage

Install the browser dependency in an isolated virtual environment from [requirements-browser.txt](../requirements-browser.txt). Select a Chromium executable with PLAYWRIGHT_CHROMIUM_EXECUTABLE or use the Playwright browser. Run `python -I scripts/check-disposable-storage.py` with that environment's Python.

The driver intercepts a reserved test origin, uses a fresh temporary browser profile, and reopens it in a second browser process. It tests synthetic data, row reuse across review edits, an aborted transaction, rejection of a second stale editor, portable comparisons after restart, explicit rollback and a damaged manifest pin. A failed pin must leave the earlier generation readable. The result is printed only after successful profile cleanup.

Staged generations and their chunks are retained for the lifetime of this disposable profile. There is no production garbage collector, capacity guarantee, crash or power-loss simulation, native integration or migration. Quota failures, reference reclamation, bounded memory, recovery adoption and full fault coverage need further work.

## Decimal choices

Run `node --test tests/decimal-experiment.test.mjs`. String inputs, a 38-digit experimental bound and an explicit output precision, scale and rounding choice keep the comparison reproducible. Percentage means left multiplied by right divided by 100. The tests compare tie handling and expose residual cents. No policy for allocating those cents is selected. The experiment does not parse locale formats, convert workbook fields or establish parity with DuckDB or spreadsheet applications.
