mod native_durable_catalog;
mod native_execution_registry;
mod native_snapshot_artifacts;
mod native_source_scan;
mod offline_database;

use native_durable_catalog::{
    bind_durable_native_csv_source, clear_durable_native_snapshot_cache,
    durable_native_catalog_status, execute_durable_native_flow_plan, query_durable_native_snapshot,
    refresh_durable_native_csv_binding, release_durable_native_snapshot,
    remove_durable_native_csv_binding, NativeDurableCatalogState, MAX_DURABLE_BINDINGS,
    MAX_DURABLE_SNAPSHOTS, MAX_DURABLE_SNAPSHOTS_PER_BINDING, MAX_NATIVE_FLOW_PLAN_BYTES,
    MAX_NATIVE_FLOW_STEPS, NATIVE_FLOW_PLAN_VERSION,
};
use native_execution_registry::{
    native_execution_status, query_native_table, register_native_table, release_native_table,
    NativeExecutionState,
};
use native_snapshot_artifacts::{
    materialize_native_csv_snapshot, native_snapshot_artifact_status,
    query_native_snapshot_artifact, release_native_snapshot_artifact, NativeSnapshotArtifactState,
    MAX_SNAPSHOT_ARTIFACTS, MAX_SNAPSHOT_MANIFEST_BYTES, MAX_SNAPSHOT_PARQUET_BYTES,
};
use native_source_scan::{
    native_csv_source_status, query_native_csv_source, release_native_csv_source,
    select_native_csv_source, NativeCsvSourceState, MAX_SOURCE_COLUMNS, MAX_SOURCE_FILE_BYTES,
    MAX_SOURCE_ROWS,
};
use serde::Serialize;

const EXECUTION_PROTOCOL_VERSION: u32 = 1;
const MAX_EXECUTION_PAGE_SIZE: usize = 1_000;
const MAX_EXECUTION_OFFSET: usize = 10_000_000;
const MAX_EXECUTION_SEARCH_LENGTH: usize = 512;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct NativeExecutionFeatures {
    snapshot_registration: bool,
    paged_read: bool,
    search: bool,
    sorting: bool,
    release: bool,
    execution_status: bool,
    source_scan: bool,
    immutable_snapshots: bool,
    durable_snapshots: bool,
    flow_execution: bool,
    cancellation: bool,
    fixed_precision_decimals: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct NativeExecutionLimits {
    max_page_size: usize,
    max_offset: usize,
    max_search_length: usize,
    max_source_file_bytes: u64,
    max_source_rows: usize,
    max_source_columns: usize,
    max_snapshot_artifacts: usize,
    max_snapshot_parquet_bytes: u64,
    max_snapshot_manifest_bytes: usize,
    max_durable_bindings: usize,
    max_durable_snapshots: usize,
    max_durable_snapshots_per_binding: usize,
    native_flow_plan_version: u32,
    max_flow_steps: usize,
    max_flow_plan_bytes: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeEngineInfo {
    application: &'static str,
    application_version: &'static str,
    duckdb_version: String,
    engine: &'static str,
    execution_mode: &'static str,
    protocol_version: u32,
    authoritative: bool,
    features: NativeExecutionFeatures,
    limits: NativeExecutionLimits,
}

fn native_execution_features() -> NativeExecutionFeatures {
    NativeExecutionFeatures {
        snapshot_registration: true,
        paged_read: true,
        search: true,
        sorting: true,
        release: true,
        execution_status: true,
        source_scan: true,
        immutable_snapshots: true,
        durable_snapshots: true,
        flow_execution: true,
        cancellation: false,
        fixed_precision_decimals: false,
    }
}

fn native_execution_limits() -> NativeExecutionLimits {
    NativeExecutionLimits {
        max_page_size: MAX_EXECUTION_PAGE_SIZE,
        max_offset: MAX_EXECUTION_OFFSET,
        max_search_length: MAX_EXECUTION_SEARCH_LENGTH,
        max_source_file_bytes: MAX_SOURCE_FILE_BYTES,
        max_source_rows: MAX_SOURCE_ROWS,
        max_source_columns: MAX_SOURCE_COLUMNS,
        max_snapshot_artifacts: MAX_SNAPSHOT_ARTIFACTS,
        max_snapshot_parquet_bytes: MAX_SNAPSHOT_PARQUET_BYTES,
        max_snapshot_manifest_bytes: MAX_SNAPSHOT_MANIFEST_BYTES,
        max_durable_bindings: MAX_DURABLE_BINDINGS,
        max_durable_snapshots: MAX_DURABLE_SNAPSHOTS,
        max_durable_snapshots_per_binding: MAX_DURABLE_SNAPSHOTS_PER_BINDING,
        native_flow_plan_version: NATIVE_FLOW_PLAN_VERSION,
        max_flow_steps: MAX_NATIVE_FLOW_STEPS,
        max_flow_plan_bytes: MAX_NATIVE_FLOW_PLAN_BYTES,
    }
}

#[tauri::command]
fn native_engine_info() -> Result<NativeEngineInfo, String> {
    let connection = crate::offline_database::open()
        .map_err(|_| "Unable to initialize the native engine.".to_string())?;
    let version: String = connection
        .query_row("select version()", [], |row| row.get(0))
        .map_err(|_| "Unable to read the native engine version.".to_string())?;

    Ok(NativeEngineInfo {
        application: "Flowbook Studio",
        application_version: env!("CARGO_PKG_VERSION"),
        duckdb_version: version,
        engine: "duckdb",
        execution_mode: "native-durable-catalog-experimental",
        protocol_version: EXECUTION_PROTOCOL_VERSION,
        authoritative: false,
        features: native_execution_features(),
        limits: native_execution_limits(),
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    desktop_builder(NativeDurableCatalogState::default())
        .run(tauri::generate_context!())
        .expect("error while running Flowbook Studio");
}

fn desktop_builder(catalog: NativeDurableCatalogState) -> tauri::Builder<tauri::Wry> {
    tauri::Builder::default()
        .manage(NativeExecutionState::default())
        .manage(NativeCsvSourceState::default())
        .manage(NativeSnapshotArtifactState::default())
        .manage(catalog)
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            native_engine_info,
            native_execution_status,
            query_native_table,
            register_native_table,
            release_native_table,
            select_native_csv_source,
            query_native_csv_source,
            release_native_csv_source,
            native_csv_source_status,
            materialize_native_csv_snapshot,
            query_native_snapshot_artifact,
            release_native_snapshot_artifact,
            native_snapshot_artifact_status,
            bind_durable_native_csv_source,
            refresh_durable_native_csv_binding,
            query_durable_native_snapshot,
            execute_durable_native_flow_plan,
            release_durable_native_snapshot,
            remove_durable_native_csv_binding,
            clear_durable_native_snapshot_cache,
            durable_native_catalog_status,
        ])
}

#[cfg(all(test, windows, feature = "custom-protocol"))]
mod bridge_test;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_features_work_without_extension_installation() {
        let db = crate::offline_database::open().expect("offline connection");
        let enabled: bool = db
            .query_row(
                "SELECT current_setting('autoinstall_known_extensions')",
                [],
                |row| row.get(0),
            )
            .expect("extension setting");
        assert!(!enabled);
        let built_in: i64 = db
            .query_row(
                "SELECT count(*) FROM duckdb_extensions() WHERE extension_name IN ('json','parquet') AND install_mode = 'STATICALLY_LINKED'",
                [],
                |row| row.get(0),
            )
            .expect("linked extension inventory");
        assert_eq!(built_in, 2);
    }

    #[test]
    fn capability_probe_is_versioned_and_bounded() {
        let features = native_execution_features();
        let limits = native_execution_limits();

        assert_eq!(EXECUTION_PROTOCOL_VERSION, 1);
        assert!(features.snapshot_registration);
        assert!(features.paged_read);
        assert!(features.search);
        assert!(features.sorting);
        assert!(features.release);
        assert!(features.execution_status);
        assert!(features.source_scan);
        assert!(features.immutable_snapshots);
        assert!(features.durable_snapshots);
        assert!(features.flow_execution);
        assert!(!features.cancellation);
        assert!(!features.fixed_precision_decimals);
        assert_eq!(limits.max_page_size, 1_000);
        assert_eq!(limits.max_offset, 10_000_000);
        assert_eq!(limits.max_search_length, 512);
        assert_eq!(limits.max_source_file_bytes, 512 * 1024 * 1024);
        assert_eq!(limits.max_source_rows, 5_000_000);
        assert_eq!(limits.max_source_columns, 256);
        assert_eq!(limits.max_snapshot_artifacts, 32);
        assert_eq!(limits.max_snapshot_parquet_bytes, 1024 * 1024 * 1024);
        assert_eq!(limits.max_snapshot_manifest_bytes, 1024 * 1024);
        assert_eq!(limits.max_durable_bindings, 64);
        assert_eq!(limits.max_durable_snapshots, 128);
        assert_eq!(limits.max_durable_snapshots_per_binding, 8);
        assert_eq!(limits.native_flow_plan_version, 1);
        assert_eq!(limits.max_flow_steps, 32);
        assert_eq!(limits.max_flow_plan_bytes, 64 * 1024);
    }
}
