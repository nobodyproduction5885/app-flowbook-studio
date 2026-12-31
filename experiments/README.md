# Workbook experiments

These modules live outside the shipped web directory. They are not used by application load, save, backup, calculation or publication.

## Disposable storage

Install the browser dependency in an isolated virtual environment from [requirements-browser.txt](../requirements-browser.txt). Select a Chromium executable with PLAYWRIGHT_CHROMIUM_EXECUTABLE or use the Playwright browser. Run `python -I scripts/check-disposable-storage.py` with that environment's Python.

The driver intercepts a reserved test origin, uses a fresh temporary browser profile, and reopens it in a second browser process. It tests synthetic data, row reuse across review edits, an aborted transaction, rejection of a second stale editor, portable comparisons after restart, explicit rollback and a damaged manifest pin. A failed pin must leave the earlier generation readable. The result is printed only after successful profile cleanup.

Staged generations and their chunks are retained for the lifetime of this disposable profile. There is no production garbage collector, capacity guarantee, crash or power-loss simulation, native integration or migration. Quota failures, reference reclamation, bounded memory, recovery adoption and full fault coverage need further work.

## Decimal choices

Run `node --test tests/decimal-experiment.test.mjs`. Arithmetic uses decimal strings and an explicit output precision, scale and rounding choice. A fraction can use all 38 digits after the decimal point. Percentage means left multiplied by right divided by 100.

The allocation comparison requires a total that fits the requested precision and scale exactly. Each entry needs a unique nonblank string key and a nonnegative decimal string weight. At least one weight must be positive.

- `exact` rejects an indivisible split.
- `largest-remainder` works on the absolute total in the smallest requested units. It assigns remaining units to the largest fractional shares first. Ties use ascending UTF-16 key order. Credits reverse the sign of every share.

For example, dividing 10.00 equally among C, A and B at scale 2 gives C 3.33, A 3.34 and B 3.33 with the second method. The output follows input order and marks A with `adjusted: true` even if the rows are reordered. Neither method is a workbook default. The experiment does not parse locale formats, convert workbook fields or establish parity with DuckDB or spreadsheet applications.

Run `python -I tests/test_decimal_allocation.py` with Python 3.10+ and Node to compare both methods against Python fractions for 2,000 deterministic cases. The comparison uses synthetic ASCII keys, five scales, positive and negative totals, and reversed row orders.
