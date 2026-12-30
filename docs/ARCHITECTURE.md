# Workbook architecture

The browser owns a local workbook. A recurring report travels through these steps.

1. Parse files, folders or pasted rows with a declared schema policy. Retain lineage and distinguish unsupported files from parsing failures.
2. Parse and validate Flow, transform candidate rows and evaluate calculated columns in the refresh date context.
3. Validate stable keys before reconciling sparse review fields. Move missing keys to the orphan map and restore their values only when the exact keys return. A failed replacement keeps the published snapshot.
4. Save projects and recovery points locally. Preserve damaged records, distinguish memory-only sessions from durable saves and ask before adopting staged recovery.
5. Export tabular results, audit information or a deterministic portable v2 workbook. Local navigation and machine-specific bindings stay outside the file.

## Implementation map

| Responsibility | Source |
| --- | --- |
| Ingestion | [Importers](../web/core/importers.js), CSV and XLSX modules |
| Analysis | [Flow](../web/core/flow.js), transforms and formulas |
| Publication | [Workbook](../web/core/workbook.js) and [review reconciliation](../web/core/reconcile.js) |
| Persistence | [Storage](../web/core/storage.js), [save checks](../web/core/project-save-integrity.js) and [portable format](../web/core/project-format.js) |
| Desktop | [Native entry](../src-tauri/src/lib.rs), [refresh routing](../web/core/native-auto-refresh.js) and [result comparison](../web/core/native-flow-publication.js) |

The optional Tauri application uses DuckDB for bounded CSV bindings, Parquet snapshots, paged reads and selected Flow operations. The native catalog and comparison results are derived. Browser fallback is permitted before native execution claims a refresh. Once claimed, failure must stop that attempt.

Current saves use whole projects. Optimistic stale-write checks and readback cannot guarantee atomic replacement across windows. The [chunk codec](../web/core/local-project-artifacts.js) remains outside production saves. Arithmetic uses JavaScript numbers. Verify decimal-sensitive results independently.
