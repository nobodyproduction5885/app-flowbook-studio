# Development roadmap

The working example is a monthly invoice report. A reviewer should be able to replace a source, find exactly which invoices disappeared, recover previous notes when they return, and export the result safely.

## Current priorities

- Reproduce source verification from a clean checkout with only public dependencies.
- Exercise refresh, exact keyed review, failed replacement, recovery and portable round trips. Qualify the browser and Windows desktop separately.
- Measure immutable row reuse and atomic generation changes in disposable storage. Require corruption tests, interrupted writes, concurrent editors, rollback, process restart and byte-identical v2 export before considering adoption.
- Compare exact arithmetic policies with explicit precision, scale and rounding. Test ties, credits, percentages, allocations, invalid input and overflow. Require compatibility across formulas, imports, exports and native execution before any change to workbook values.

## Later decisions

Use measured recurring workloads to prioritize native execution, cancellation and progress. Improve formula diagnostics and recalculation before expanding connectors, sheet references and reporting. Keep credentials outside portable files. Public Windows distribution also requires installer lifecycle tests, display scaling, signing and artifact verification.

Track work in [Flowbook issues](https://github.com/nobodyproduction5885/app-flowbook-studio/issues). Each result applies to the tested revision and environment.
