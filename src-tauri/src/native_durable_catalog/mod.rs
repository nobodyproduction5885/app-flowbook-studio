use duckdb::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

pub(crate) const DURABLE_CATALOG_PROTOCOL_VERSION: u32 = 1;
pub(crate) const DURABLE_BINDING_MANIFEST_VERSION: u32 = 1;
pub(crate) const DURABLE_SNAPSHOT_MANIFEST_VERSION: u32 = 1;
pub(crate) const MAX_DURABLE_BINDINGS: usize = 64;
pub(crate) const MAX_DURABLE_SNAPSHOTS: usize = 128;
pub(crate) const MAX_DURABLE_SNAPSHOTS_PER_BINDING: usize = 8;
pub(crate) const MAX_DURABLE_SOURCE_FILE_BYTES: u64 = 512 * 1024 * 1024;
pub(crate) const MAX_DURABLE_SOURCE_ROWS: usize = 5_000_000;
pub(crate) const MAX_DURABLE_SOURCE_COLUMNS: usize = 256;
pub(crate) const MAX_DURABLE_PARQUET_BYTES: u64 = 1024 * 1024 * 1024;
pub(crate) const MAX_DURABLE_MANIFEST_BYTES: usize = 1024 * 1024;
pub(crate) const MAX_DURABLE_PAGE_SIZE: usize = 1_000;
pub(crate) const MAX_DURABLE_OFFSET: usize = 10_000_000;
pub(crate) const MAX_DURABLE_SEARCH_LENGTH: usize = 512;

const ROOT_DIRECTORY_NAME: &str = "native-refresh-catalog-v1";
const BINDINGS_DIRECTORY_NAME: &str = "bindings";
const SNAPSHOTS_DIRECTORY_NAME: &str = "snapshots";
const BINDING_FILE_NAME: &str = "binding.json";
const PARQUET_FILE_NAME: &str = "data.parquet";
const SNAPSHOT_MANIFEST_FILE_NAME: &str = "manifest.json";
const INTERNAL_ORDER_COLUMN: &str = "__flowbook_durable_order";
const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
const FNV_PRIME: u64 = 0x100000001b3;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum DurableColumnType {
    Text,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DurableColumnDescriptor {
    pub(crate) name: String,
    pub(crate) data_type: DurableColumnType,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DurableSortRequest {
    pub(crate) column: String,
    pub(crate) direction: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RefreshDurableBindingRequest {
    pub(crate) protocol_version: u32,
    pub(crate) binding_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryDurableSnapshotRequest {
    pub(crate) protocol_version: u32,
    pub(crate) snapshot_handle: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
    #[serde(default)]
    pub(crate) search: String,
    pub(crate) sort: Option<DurableSortRequest>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReleaseDurableSnapshotRequest {
    pub(crate) protocol_version: u32,
    pub(crate) snapshot_handle: String,
    pub(crate) artifact_fingerprint: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoveDurableBindingRequest {
    pub(crate) protocol_version: u32,
    pub(crate) binding_id: String,
    #[serde(default)]
    pub(crate) delete_snapshots: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BindDurableCsvSourceResponse {
    pub(crate) protocol_version: u32,
    pub(crate) binding_id: String,
    pub(crate) file_name: String,
    pub(crate) snapshot_count: usize,
    pub(crate) source_available: bool,
    pub(crate) reused: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RefreshDurableBindingResponse {
    pub(crate) protocol_version: u32,
    pub(crate) manifest_version: u32,
    pub(crate) binding_id: String,
    pub(crate) snapshot_handle: String,
    pub(crate) source_fingerprint: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) file_name: String,
    pub(crate) generation: u64,
    pub(crate) parquet_bytes: u64,
    pub(crate) manifest_bytes: usize,
    pub(crate) row_count: usize,
    pub(crate) column_count: usize,
    pub(crate) columns: Vec<DurableColumnDescriptor>,
    pub(crate) reused: bool,
    pub(crate) pruned_snapshot_count: usize,
    pub(crate) duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryDurableSnapshotResponse {
    pub(crate) protocol_version: u32,
    pub(crate) binding_id: String,
    pub(crate) snapshot_handle: String,
    pub(crate) source_fingerprint: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) file_name: String,
    pub(crate) generation: u64,
    pub(crate) columns: Vec<DurableColumnDescriptor>,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
    pub(crate) total_rows: usize,
    pub(crate) rows: Vec<Vec<JsonValue>>,
    pub(crate) duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReleaseDurableSnapshotResponse {
    pub(crate) protocol_version: u32,
    pub(crate) snapshot_handle: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) released: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoveDurableBindingResponse {
    pub(crate) protocol_version: u32,
    pub(crate) binding_id: String,
    pub(crate) removed: bool,
    pub(crate) deleted_snapshot_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClearDurableCacheResponse {
    pub(crate) protocol_version: u32,
    pub(crate) deleted_snapshot_count: usize,
    pub(crate) remaining_binding_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DurableBindingStatus {
    pub(crate) binding_id: String,
    pub(crate) file_name: String,
    pub(crate) source_available: bool,
    pub(crate) snapshot_count: usize,
    pub(crate) latest_snapshot_handle: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DurableSnapshotStatus {
    pub(crate) binding_id: String,
    pub(crate) snapshot_handle: String,
    pub(crate) source_fingerprint: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) file_name: String,
    pub(crate) generation: u64,
    pub(crate) parquet_bytes: u64,
    pub(crate) manifest_bytes: usize,
    pub(crate) row_count: usize,
    pub(crate) column_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DurableCatalogStatusResponse {
    pub(crate) protocol_version: u32,
    pub(crate) binding_count: usize,
    pub(crate) snapshot_count: usize,
    pub(crate) invalid_binding_count: usize,
    pub(crate) discarded_snapshot_count: usize,
    pub(crate) bindings: Vec<DurableBindingStatus>,
    pub(crate) snapshots: Vec<DurableSnapshotStatus>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DurableCatalogError {
    pub(crate) code: String,
    pub(crate) message: String,
}

impl DurableCatalogError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

type DurableResult<T> = Result<T, DurableCatalogError>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct DurableBindingManifest {
    format_version: u32,
    protocol_version: u32,
    binding_id: String,
    source_file_name: String,
    canonical_source_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct DurableSnapshotManifest {
    format_version: u32,
    protocol_version: u32,
    binding_id: String,
    snapshot_handle: String,
    generation: u64,
    source_fingerprint: String,
    artifact_fingerprint: String,
    source_file_name: String,
    parquet_file_name: String,
    parquet_bytes: u64,
    row_count: usize,
    column_count: usize,
    columns: Vec<DurableColumnDescriptor>,
}

#[derive(Debug, Clone)]
struct DurableBindingEntry {
    binding_id: String,
    source_file_name: String,
    canonical_source_path: PathBuf,
    directory_path: PathBuf,
}

#[derive(Debug, Clone)]
struct DurableSnapshotEntry {
    binding_id: String,
    snapshot_handle: String,
    generation: u64,
    source_fingerprint: String,
    artifact_fingerprint: String,
    source_file_name: String,
    directory_path: PathBuf,
    parquet_path: PathBuf,
    parquet_bytes: u64,
    manifest_bytes: usize,
    row_count: usize,
    columns: Vec<DurableColumnDescriptor>,
}

#[derive(Default)]
pub(crate) struct NativeDurableCatalogRegistry {
    root_path: Option<PathBuf>,
    connection: Option<Connection>,
    bindings: HashMap<String, DurableBindingEntry>,
    snapshots: HashMap<String, DurableSnapshotEntry>,
    invalid_binding_count: usize,
    discarded_snapshot_count: usize,
}

#[derive(Default)]
pub(crate) struct NativeDurableCatalogState {
    registry: Mutex<NativeDurableCatalogRegistry>,
}

struct PreparedDurableSnapshot {
    artifact_fingerprint: String,
    parquet_bytes: u64,
    manifest_bytes: usize,
    row_count: usize,
    columns: Vec<DurableColumnDescriptor>,
}

#[cfg(all(test, windows, feature = "custom-protocol"))]
impl NativeDurableCatalogState {
    pub(crate) fn disposable(root: PathBuf) -> Self {
        fs::create_dir(&root).expect("require a new catalog");
        let mut registry = NativeDurableCatalogRegistry::default();
        registry
            .initialize_root(root)
            .expect("initialize disposable catalog");
        Self {
            registry: Mutex::new(registry),
        }
    }
}

mod bindings;
mod commands;
mod flow;
mod recovery;
mod snapshots;
mod validation;

use commands::{binding_response, refresh_response, snapshot_status};
use validation::*;

#[cfg(test)]
mod tests;

pub(crate) use commands::{
    bind_durable_native_csv_source, clear_durable_native_snapshot_cache,
    durable_native_catalog_status, query_durable_native_snapshot,
    refresh_durable_native_csv_binding, release_durable_native_snapshot,
    remove_durable_native_csv_binding,
};
pub(crate) use flow::{
    execute_durable_native_flow_plan, MAX_NATIVE_FLOW_PLAN_BYTES, MAX_NATIVE_FLOW_STEPS,
    NATIVE_FLOW_PLAN_VERSION,
};
