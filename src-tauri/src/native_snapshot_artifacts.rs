use duckdb::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

pub(crate) const SNAPSHOT_ARTIFACT_PROTOCOL_VERSION: u32 = 1;
pub(crate) const MAX_SNAPSHOT_SOURCE_FILE_BYTES: u64 = 512 * 1024 * 1024;
pub(crate) const MAX_SNAPSHOT_SOURCE_ROWS: usize = 5_000_000;
pub(crate) const MAX_SNAPSHOT_SOURCE_COLUMNS: usize = 256;
pub(crate) const SNAPSHOT_MANIFEST_VERSION: u32 = 1;
pub(crate) const MAX_SNAPSHOT_ARTIFACTS: usize = 32;
pub(crate) const MAX_SNAPSHOT_PARQUET_BYTES: u64 = 1024 * 1024 * 1024;
pub(crate) const MAX_SNAPSHOT_MANIFEST_BYTES: usize = 1024 * 1024;
pub(crate) const MAX_SNAPSHOT_PAGE_SIZE: usize = 1_000;
pub(crate) const MAX_SNAPSHOT_OFFSET: usize = 10_000_000;
pub(crate) const MAX_SNAPSHOT_SEARCH_LENGTH: usize = 512;

const INTERNAL_ORDER_COLUMN: &str = "__flowbook_snapshot_order";
const PARQUET_FILE_NAME: &str = "data.parquet";
const MANIFEST_FILE_NAME: &str = "manifest.json";
const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
const FNV_PRIME: u64 = 0x100000001b3;
static ROOT_SEQUENCE: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum NativeSnapshotColumnType {
    Text,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSnapshotColumnDescriptor {
    pub(crate) name: String,
    pub(crate) data_type: NativeSnapshotColumnType,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSnapshotSortRequest {
    pub(crate) column: String,
    pub(crate) direction: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryNativeSnapshotArtifactRequest {
    pub(crate) protocol_version: u32,
    pub(crate) snapshot_handle: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
    #[serde(default)]
    pub(crate) search: String,
    pub(crate) sort: Option<NativeSnapshotSortRequest>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReleaseNativeSnapshotArtifactRequest {
    pub(crate) protocol_version: u32,
    pub(crate) snapshot_handle: String,
    pub(crate) artifact_fingerprint: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MaterializeNativeCsvSnapshotResponse {
    pub(crate) protocol_version: u32,
    pub(crate) manifest_version: u32,
    pub(crate) snapshot_handle: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) source_fingerprint: String,
    pub(crate) file_name: String,
    pub(crate) parquet_bytes: u64,
    pub(crate) manifest_bytes: usize,
    pub(crate) row_count: usize,
    pub(crate) column_count: usize,
    pub(crate) columns: Vec<NativeSnapshotColumnDescriptor>,
    pub(crate) reused: bool,
    pub(crate) duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryNativeSnapshotArtifactResponse {
    pub(crate) protocol_version: u32,
    pub(crate) snapshot_handle: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) source_fingerprint: String,
    pub(crate) file_name: String,
    pub(crate) columns: Vec<NativeSnapshotColumnDescriptor>,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
    pub(crate) total_rows: usize,
    pub(crate) rows: Vec<Vec<JsonValue>>,
    pub(crate) duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReleaseNativeSnapshotArtifactResponse {
    pub(crate) protocol_version: u32,
    pub(crate) snapshot_handle: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) released: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSnapshotArtifactStatus {
    pub(crate) snapshot_handle: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) source_fingerprint: String,
    pub(crate) file_name: String,
    pub(crate) parquet_bytes: u64,
    pub(crate) manifest_bytes: usize,
    pub(crate) row_count: usize,
    pub(crate) column_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSnapshotArtifactStatusResponse {
    pub(crate) protocol_version: u32,
    pub(crate) snapshot_count: usize,
    pub(crate) snapshots: Vec<NativeSnapshotArtifactStatus>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSnapshotArtifactError {
    pub(crate) code: String,
    pub(crate) message: String,
}

impl NativeSnapshotArtifactError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

type NativeSnapshotResult<T> = Result<T, NativeSnapshotArtifactError>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct NativeSnapshotManifest {
    format_version: u32,
    protocol_version: u32,
    snapshot_handle: String,
    artifact_fingerprint: String,
    source_fingerprint: String,
    source_file_name: String,
    parquet_file_name: String,
    parquet_bytes: u64,
    row_count: usize,
    column_count: usize,
    columns: Vec<NativeSnapshotColumnDescriptor>,
}

#[derive(Debug, Clone)]
struct RegisteredSnapshotArtifact {
    snapshot_handle: String,
    artifact_fingerprint: String,
    source_fingerprint: String,
    canonical_source_path: PathBuf,
    file_name: String,
    directory_path: PathBuf,
    parquet_path: PathBuf,
    #[cfg(test)]
    manifest_path: PathBuf,
    parquet_bytes: u64,
    manifest_bytes: usize,
    row_count: usize,
    columns: Vec<NativeSnapshotColumnDescriptor>,
}

#[derive(Default)]
pub(crate) struct NativeSnapshotArtifactRegistry {
    connection: Option<Connection>,
    snapshots: HashMap<String, RegisteredSnapshotArtifact>,
    root_path: Option<PathBuf>,
    next_snapshot_id: u64,
}

#[derive(Default)]
pub(crate) struct NativeSnapshotArtifactState {
    registry: Mutex<NativeSnapshotArtifactRegistry>,
}

impl Drop for NativeSnapshotArtifactRegistry {
    fn drop(&mut self) {
        self.connection = None;
        if let Some(root_path) = self.root_path.take() {
            let _ = fs::remove_dir_all(root_path);
        }
    }
}

impl NativeSnapshotArtifactRegistry {
    fn materialize_path(
        &mut self,
        selected_path: PathBuf,
    ) -> NativeSnapshotResult<MaterializeNativeCsvSnapshotResponse> {
        let started = Instant::now();
        let canonical_path = fs::canonicalize(&selected_path).map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_source_unavailable",
                "Unable to resolve the selected CSV snapshot source.",
            )
        })?;
        validate_csv_path(&canonical_path)?;
        let metadata = fs::metadata(&canonical_path).map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_source_metadata_failed",
                "Unable to inspect the selected CSV snapshot source.",
            )
        })?;
        if !metadata.is_file() {
            return Err(NativeSnapshotArtifactError::new(
                "native_snapshot_source_not_file",
                "The selected CSV snapshot source is not a regular file.",
            ));
        }
        if metadata.len() > MAX_SNAPSHOT_SOURCE_FILE_BYTES {
            return Err(NativeSnapshotArtifactError::new(
                "native_snapshot_source_file_limit",
                format!(
                    "CSV snapshot sources must not exceed {MAX_SNAPSHOT_SOURCE_FILE_BYTES} bytes."
                ),
            ));
        }
        let source_fingerprint = fingerprint_file(&canonical_path)?;
        if let Some(existing) = self.snapshots.values().find(|snapshot| {
            snapshot.canonical_source_path == canonical_path
                && snapshot.source_fingerprint == source_fingerprint
        }) {
            return Ok(materialization_response(
                existing,
                true,
                elapsed_ms(started),
            ));
        }
        if self.snapshots.len() >= MAX_SNAPSHOT_ARTIFACTS {
            return Err(NativeSnapshotArtifactError::new(
                "native_snapshot_count_limit",
                format!(
                    "At most {MAX_SNAPSHOT_ARTIFACTS} native snapshot artifacts may be active."
                ),
            ));
        }

        let file_name = validated_file_name(&canonical_path)?;
        let snapshot_handle = self.allocate_snapshot_handle();
        let root_path = self.root_path()?;
        let temporary_directory = root_path.join(format!(".tmp-{snapshot_handle}"));
        let final_directory = root_path.join(&snapshot_handle);
        if temporary_directory.exists() {
            fs::remove_dir_all(&temporary_directory).map_err(|_| {
                NativeSnapshotArtifactError::new(
                    "native_snapshot_temp_cleanup_failed",
                    "Unable to reset temporary native snapshot storage.",
                )
            })?;
        }
        fs::create_dir_all(&temporary_directory).map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_temp_create_failed",
                "Unable to create temporary native snapshot storage.",
            )
        })?;

        let parquet_path = temporary_directory.join(PARQUET_FILE_NAME);
        let manifest_path = temporary_directory.join(MANIFEST_FILE_NAME);
        let result = self.write_artifact(
            &canonical_path,
            &file_name,
            &source_fingerprint,
            &snapshot_handle,
            &parquet_path,
            &manifest_path,
        );
        let prepared = match result {
            Ok(prepared) => prepared,
            Err(error) => {
                let _ = fs::remove_dir_all(&temporary_directory);
                return Err(error);
            }
        };

        fs::rename(&temporary_directory, &final_directory).map_err(|_| {
            let _ = fs::remove_dir_all(&temporary_directory);
            NativeSnapshotArtifactError::new(
                "native_snapshot_commit_failed",
                "Unable to atomically commit the generated native snapshot artifact.",
            )
        })?;

        let registered = RegisteredSnapshotArtifact {
            snapshot_handle: snapshot_handle.clone(),
            artifact_fingerprint: prepared.artifact_fingerprint,
            source_fingerprint,
            canonical_source_path: canonical_path,
            file_name,
            directory_path: final_directory.clone(),
            parquet_path: final_directory.join(PARQUET_FILE_NAME),
            #[cfg(test)]
            manifest_path: final_directory.join(MANIFEST_FILE_NAME),
            parquet_bytes: prepared.parquet_bytes,
            manifest_bytes: prepared.manifest_bytes,
            row_count: prepared.row_count,
            columns: prepared.columns,
        };
        let response = materialization_response(&registered, false, elapsed_ms(started));
        self.snapshots.insert(snapshot_handle, registered);
        Ok(response)
    }

    fn write_artifact(
        &mut self,
        canonical_source_path: &Path,
        file_name: &str,
        source_fingerprint: &str,
        snapshot_handle: &str,
        parquet_path: &Path,
        manifest_path: &Path,
    ) -> NativeSnapshotResult<PreparedSnapshotArtifact> {
        let source_literal = quote_sql_literal(canonical_source_path)?;
        let parquet_literal = quote_sql_literal(parquet_path)?;
        let bounded_rows = MAX_SNAPSHOT_SOURCE_ROWS + 1;
        let connection = self.connection()?;
        let copy_sql = format!(
            "COPY (\
             SELECT ROW_NUMBER() OVER () - 1 AS {INTERNAL_ORDER_COLUMN}, * \
             FROM read_csv(\
               {source_literal}, \
               auto_detect = true, \
               header = true, \
               all_varchar = true, \
               delim = ',', \
               quote = '\"', \
               nullstr = ['', 'null', 'NULL', 'N/A'], \
               strict_mode = true, \
               sample_size = 20480\
             ) \
             LIMIT {bounded_rows}\
             ) TO {parquet_literal} (FORMAT PARQUET, COMPRESSION ZSTD)"
        );
        connection.execute_batch(&copy_sql).map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_materialization_failed",
                "DuckDB could not materialize the selected CSV snapshot source.",
            )
        })?;

        let columns = read_snapshot_columns(connection, parquet_path)?;
        if columns.is_empty() || columns.len() > MAX_SNAPSHOT_SOURCE_COLUMNS {
            return Err(NativeSnapshotArtifactError::new(
                "native_snapshot_column_limit",
                format!("Snapshot artifacts must contain 1 to {MAX_SNAPSHOT_SOURCE_COLUMNS} visible columns."),
            ));
        }
        let row_count = snapshot_row_count(connection, parquet_path)?;
        if row_count > MAX_SNAPSHOT_SOURCE_ROWS {
            return Err(NativeSnapshotArtifactError::new(
                "native_snapshot_row_limit",
                format!("Snapshot artifacts must not exceed {MAX_SNAPSHOT_SOURCE_ROWS} rows."),
            ));
        }

        let parquet_bytes = fs::metadata(parquet_path)
            .map_err(|_| {
                NativeSnapshotArtifactError::new(
                    "native_snapshot_metadata_failed",
                    "Unable to inspect the generated Parquet artifact.",
                )
            })?
            .len();
        if parquet_bytes > MAX_SNAPSHOT_PARQUET_BYTES {
            return Err(NativeSnapshotArtifactError::new(
                "native_snapshot_parquet_limit",
                format!("Generated Parquet artifacts must not exceed {MAX_SNAPSHOT_PARQUET_BYTES} bytes."),
            ));
        }
        let artifact_fingerprint = fingerprint_file(parquet_path)?;
        let manifest = NativeSnapshotManifest {
            format_version: SNAPSHOT_MANIFEST_VERSION,
            protocol_version: SNAPSHOT_ARTIFACT_PROTOCOL_VERSION,
            snapshot_handle: snapshot_handle.to_string(),
            artifact_fingerprint: artifact_fingerprint.clone(),
            source_fingerprint: source_fingerprint.to_string(),
            source_file_name: file_name.to_string(),
            parquet_file_name: PARQUET_FILE_NAME.to_string(),
            parquet_bytes,
            row_count,
            column_count: columns.len(),
            columns: columns.clone(),
        };
        let manifest_json = serde_json::to_vec_pretty(&manifest).map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_manifest_encode_failed",
                "Unable to encode the native snapshot manifest.",
            )
        })?;
        if manifest_json.len() > MAX_SNAPSHOT_MANIFEST_BYTES {
            return Err(NativeSnapshotArtifactError::new(
                "native_snapshot_manifest_limit",
                format!("Snapshot manifests must not exceed {MAX_SNAPSHOT_MANIFEST_BYTES} bytes."),
            ));
        }
        let mut manifest_file = File::create(manifest_path).map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_manifest_create_failed",
                "Unable to create the native snapshot manifest.",
            )
        })?;
        manifest_file.write_all(&manifest_json).map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_manifest_write_failed",
                "Unable to write the native snapshot manifest.",
            )
        })?;
        manifest_file.sync_all().map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_manifest_sync_failed",
                "Unable to synchronize the native snapshot manifest.",
            )
        })?;

        Ok(PreparedSnapshotArtifact {
            artifact_fingerprint,
            parquet_bytes,
            manifest_bytes: manifest_json.len(),
            row_count,
            columns,
        })
    }

    fn query(
        &mut self,
        request: QueryNativeSnapshotArtifactRequest,
    ) -> NativeSnapshotResult<QueryNativeSnapshotArtifactResponse> {
        let started = Instant::now();
        validate_protocol(request.protocol_version)?;
        validate_stable_id(&request.snapshot_handle, "snapshotHandle")?;
        validate_fingerprint(&request.artifact_fingerprint)?;
        validate_page_request(request.offset, request.limit, &request.search)?;

        let snapshot = self
            .snapshots
            .get(&request.snapshot_handle)
            .cloned()
            .ok_or_else(|| {
                NativeSnapshotArtifactError::new(
                    "native_snapshot_not_found",
                    "The native snapshot artifact is not registered in this process.",
                )
            })?;
        if snapshot.artifact_fingerprint != request.artifact_fingerprint.to_ascii_lowercase() {
            return Err(NativeSnapshotArtifactError::new(
                "native_snapshot_fingerprint_mismatch",
                "The requested artifact fingerprint does not match the registered snapshot.",
            ));
        }

        let projected_columns = snapshot
            .columns
            .iter()
            .map(|column| quote_sql_identifier(&column.name))
            .collect::<Vec<_>>();
        let search_conditions = projected_columns
            .iter()
            .map(|column| format!("contains(lower(coalesce(s.{column}, '')), q.needle)"))
            .collect::<Vec<_>>()
            .join(" OR ");
        let where_sql = format!("WHERE q.needle = '' OR ({search_conditions})");
        let sort_sql = if let Some(sort) = &request.sort {
            let column = snapshot
                .columns
                .iter()
                .find(|column| column.name == sort.column)
                .ok_or_else(|| {
                    NativeSnapshotArtifactError::new(
                        "unknown_snapshot_sort_column",
                        format!(
                            "Sort column {:?} is not available in the snapshot artifact.",
                            sort.column
                        ),
                    )
                })?;
            let direction = match sort.direction.to_ascii_lowercase().as_str() {
                "asc" => "ASC",
                "desc" => "DESC",
                _ => {
                    return Err(NativeSnapshotArtifactError::new(
                        "invalid_snapshot_sort_direction",
                        "sort.direction must be asc or desc.",
                    ))
                }
            };
            format!(
                "s.{} {direction} NULLS LAST, s.{INTERNAL_ORDER_COLUMN} ASC",
                quote_sql_identifier(&column.name)
            )
        } else {
            format!("s.{INTERNAL_ORDER_COLUMN} ASC")
        };
        let needle = request.search.trim().to_lowercase();
        let select_list = projected_columns
            .iter()
            .map(|column| format!("s.{column}"))
            .collect::<Vec<_>>()
            .join(", ");
        let parquet_literal = quote_sql_literal(&snapshot.parquet_path)?;
        let connection = self.connection()?;
        let count_sql = format!(
            "WITH q(needle) AS (SELECT ?) \
             SELECT COUNT(*) FROM read_parquet({parquet_literal}) s CROSS JOIN q {where_sql}"
        );
        let total_rows: i64 = connection
            .query_row(&count_sql, params![needle.clone()], |row| row.get(0))
            .map_err(|_| {
                NativeSnapshotArtifactError::new(
                    "native_snapshot_count_query_failed",
                    "Unable to count the native snapshot page result.",
                )
            })?;
        let page_sql = format!(
            "WITH q(needle) AS (SELECT ?) \
             SELECT {select_list} FROM read_parquet({parquet_literal}) s CROSS JOIN q {where_sql} \
             ORDER BY {sort_sql} LIMIT {} OFFSET {}",
            request.limit, request.offset
        );
        let column_count = snapshot.columns.len();
        let mut statement = connection.prepare(&page_sql).map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_page_prepare_failed",
                "Unable to prepare the native snapshot page query.",
            )
        })?;
        let mapped = statement
            .query_map(params![needle], move |row| {
                let mut values = Vec::with_capacity(column_count);
                for index in 0..column_count {
                    let value: Option<String> = row.get(index)?;
                    values.push(value.map(JsonValue::String).unwrap_or(JsonValue::Null));
                }
                Ok(values)
            })
            .map_err(|_| {
                NativeSnapshotArtifactError::new(
                    "native_snapshot_page_query_failed",
                    "Unable to execute the native snapshot page query.",
                )
            })?;
        let mut rows = Vec::new();
        for item in mapped {
            rows.push(item.map_err(|_| {
                NativeSnapshotArtifactError::new(
                    "native_snapshot_page_read_failed",
                    "Unable to read a native snapshot page row.",
                )
            })?);
        }

        Ok(QueryNativeSnapshotArtifactResponse {
            protocol_version: SNAPSHOT_ARTIFACT_PROTOCOL_VERSION,
            snapshot_handle: snapshot.snapshot_handle,
            artifact_fingerprint: snapshot.artifact_fingerprint,
            source_fingerprint: snapshot.source_fingerprint,
            file_name: snapshot.file_name,
            columns: snapshot.columns,
            offset: request.offset,
            limit: request.limit,
            total_rows: total_rows as usize,
            rows,
            duration_ms: elapsed_ms(started),
        })
    }

    fn release(
        &mut self,
        request: ReleaseNativeSnapshotArtifactRequest,
    ) -> NativeSnapshotResult<ReleaseNativeSnapshotArtifactResponse> {
        validate_protocol(request.protocol_version)?;
        validate_stable_id(&request.snapshot_handle, "snapshotHandle")?;
        validate_fingerprint(&request.artifact_fingerprint)?;
        let Some(snapshot) = self.snapshots.get(&request.snapshot_handle).cloned() else {
            return Ok(ReleaseNativeSnapshotArtifactResponse {
                protocol_version: SNAPSHOT_ARTIFACT_PROTOCOL_VERSION,
                snapshot_handle: request.snapshot_handle,
                artifact_fingerprint: request.artifact_fingerprint.to_ascii_lowercase(),
                released: false,
            });
        };
        if snapshot.artifact_fingerprint != request.artifact_fingerprint.to_ascii_lowercase() {
            return Err(NativeSnapshotArtifactError::new(
                "native_snapshot_fingerprint_mismatch",
                "The release fingerprint does not match the registered snapshot artifact.",
            ));
        }
        fs::remove_dir_all(&snapshot.directory_path).map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_release_failed",
                "Unable to release the generated native snapshot artifact.",
            )
        })?;
        self.snapshots.remove(&request.snapshot_handle);
        if self.snapshots.is_empty() {
            if let Some(root_path) = self.root_path.take() {
                if let Err(error) = fs::remove_dir(&root_path) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        self.root_path = Some(root_path);
                        return Err(NativeSnapshotArtifactError::new(
                            "native_snapshot_release_failed",
                            "Unable to remove the empty native snapshot artifact root.",
                        ));
                    }
                }
            }
        }
        Ok(ReleaseNativeSnapshotArtifactResponse {
            protocol_version: SNAPSHOT_ARTIFACT_PROTOCOL_VERSION,
            snapshot_handle: request.snapshot_handle,
            artifact_fingerprint: snapshot.artifact_fingerprint,
            released: true,
        })
    }

    fn status(&self) -> NativeSnapshotArtifactStatusResponse {
        let mut snapshots = self
            .snapshots
            .values()
            .map(|snapshot| NativeSnapshotArtifactStatus {
                snapshot_handle: snapshot.snapshot_handle.clone(),
                artifact_fingerprint: snapshot.artifact_fingerprint.clone(),
                source_fingerprint: snapshot.source_fingerprint.clone(),
                file_name: snapshot.file_name.clone(),
                parquet_bytes: snapshot.parquet_bytes,
                manifest_bytes: snapshot.manifest_bytes,
                row_count: snapshot.row_count,
                column_count: snapshot.columns.len(),
            })
            .collect::<Vec<_>>();
        snapshots.sort_by(|left, right| left.snapshot_handle.cmp(&right.snapshot_handle));
        NativeSnapshotArtifactStatusResponse {
            protocol_version: SNAPSHOT_ARTIFACT_PROTOCOL_VERSION,
            snapshot_count: snapshots.len(),
            snapshots,
        }
    }

    fn connection(&mut self) -> NativeSnapshotResult<&mut Connection> {
        if self.connection.is_none() {
            self.connection = Some(crate::offline_database::open().map_err(|_| {
                NativeSnapshotArtifactError::new(
                    "native_snapshot_connection_failed",
                    "Unable to initialize the native snapshot artifact registry.",
                )
            })?);
        }
        self.connection.as_mut().ok_or_else(|| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_connection_failed",
                "The native snapshot artifact registry is unavailable.",
            )
        })
    }

    fn root_path(&mut self) -> NativeSnapshotResult<PathBuf> {
        if self.root_path.is_none() {
            let sequence = ROOT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let root_path = std::env::temp_dir().join(format!(
                "flowbook-native-snapshots-{}-{sequence:016x}",
                std::process::id()
            ));
            fs::create_dir_all(&root_path).map_err(|_| {
                NativeSnapshotArtifactError::new(
                    "native_snapshot_root_create_failed",
                    "Unable to create process-local native snapshot storage.",
                )
            })?;
            self.root_path = Some(root_path);
        }
        self.root_path.clone().ok_or_else(|| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_root_create_failed",
                "Process-local native snapshot storage is unavailable.",
            )
        })
    }

    fn allocate_snapshot_handle(&mut self) -> String {
        self.next_snapshot_id = self.next_snapshot_id.saturating_add(1);
        format!("native_snapshot_{:016x}", self.next_snapshot_id)
    }
}

struct PreparedSnapshotArtifact {
    artifact_fingerprint: String,
    parquet_bytes: u64,
    manifest_bytes: usize,
    row_count: usize,
    columns: Vec<NativeSnapshotColumnDescriptor>,
}

#[tauri::command]
pub(crate) fn materialize_native_csv_snapshot(
    app: AppHandle,
    state: State<'_, NativeSnapshotArtifactState>,
) -> NativeSnapshotResult<Option<MaterializeNativeCsvSnapshotResponse>> {
    let selected = app
        .dialog()
        .file()
        .add_filter("CSV", &["csv"])
        .set_title("Select CSV source for experimental snapshot materialization")
        .blocking_pick_file();
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected.into_path().map_err(|_| {
        NativeSnapshotArtifactError::new(
            "native_snapshot_source_path_unavailable",
            "The selected CSV snapshot source could not be converted to a local path.",
        )
    })?;
    let mut registry = state.registry.lock().map_err(|_| {
        NativeSnapshotArtifactError::new(
            "native_snapshot_registry_poisoned",
            "The native snapshot artifact registry lock is unavailable.",
        )
    })?;
    registry.materialize_path(path).map(Some)
}

#[tauri::command]
pub(crate) fn query_native_snapshot_artifact(
    state: State<'_, NativeSnapshotArtifactState>,
    request: QueryNativeSnapshotArtifactRequest,
) -> NativeSnapshotResult<QueryNativeSnapshotArtifactResponse> {
    let mut registry = state.registry.lock().map_err(|_| {
        NativeSnapshotArtifactError::new(
            "native_snapshot_registry_poisoned",
            "The native snapshot artifact registry lock is unavailable.",
        )
    })?;
    registry.query(request)
}

#[tauri::command]
pub(crate) fn release_native_snapshot_artifact(
    state: State<'_, NativeSnapshotArtifactState>,
    request: ReleaseNativeSnapshotArtifactRequest,
) -> NativeSnapshotResult<ReleaseNativeSnapshotArtifactResponse> {
    let mut registry = state.registry.lock().map_err(|_| {
        NativeSnapshotArtifactError::new(
            "native_snapshot_registry_poisoned",
            "The native snapshot artifact registry lock is unavailable.",
        )
    })?;
    registry.release(request)
}

#[tauri::command]
pub(crate) fn native_snapshot_artifact_status(
    state: State<'_, NativeSnapshotArtifactState>,
) -> NativeSnapshotResult<NativeSnapshotArtifactStatusResponse> {
    let registry = state.registry.lock().map_err(|_| {
        NativeSnapshotArtifactError::new(
            "native_snapshot_registry_poisoned",
            "The native snapshot artifact registry lock is unavailable.",
        )
    })?;
    Ok(registry.status())
}

fn materialization_response(
    snapshot: &RegisteredSnapshotArtifact,
    reused: bool,
    duration_ms: u64,
) -> MaterializeNativeCsvSnapshotResponse {
    MaterializeNativeCsvSnapshotResponse {
        protocol_version: SNAPSHOT_ARTIFACT_PROTOCOL_VERSION,
        manifest_version: SNAPSHOT_MANIFEST_VERSION,
        snapshot_handle: snapshot.snapshot_handle.clone(),
        artifact_fingerprint: snapshot.artifact_fingerprint.clone(),
        source_fingerprint: snapshot.source_fingerprint.clone(),
        file_name: snapshot.file_name.clone(),
        parquet_bytes: snapshot.parquet_bytes,
        manifest_bytes: snapshot.manifest_bytes,
        row_count: snapshot.row_count,
        column_count: snapshot.columns.len(),
        columns: snapshot.columns.clone(),
        reused,
        duration_ms,
    }
}

fn read_snapshot_columns(
    connection: &Connection,
    parquet_path: &Path,
) -> NativeSnapshotResult<Vec<NativeSnapshotColumnDescriptor>> {
    let parquet_literal = quote_sql_literal(parquet_path)?;
    let sql = format!("DESCRIBE SELECT * FROM read_parquet({parquet_literal})");
    let mut statement = connection.prepare(&sql).map_err(|_| {
        NativeSnapshotArtifactError::new(
            "native_snapshot_schema_prepare_failed",
            "Unable to prepare generated snapshot schema discovery.",
        )
    })?;
    let mapped = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_schema_query_failed",
                "Unable to inspect the generated snapshot schema.",
            )
        })?;
    let mut columns = Vec::new();
    for item in mapped {
        let name = item.map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_schema_read_failed",
                "Unable to read the generated snapshot schema.",
            )
        })?;
        if name == INTERNAL_ORDER_COLUMN {
            continue;
        }
        validate_column_name(&name, columns.len())?;
        columns.push(NativeSnapshotColumnDescriptor {
            name,
            data_type: NativeSnapshotColumnType::Text,
        });
    }
    Ok(columns)
}

fn snapshot_row_count(connection: &Connection, parquet_path: &Path) -> NativeSnapshotResult<usize> {
    let parquet_literal = quote_sql_literal(parquet_path)?;
    let sql = format!("SELECT COUNT(*) FROM read_parquet({parquet_literal})");
    let count: i64 = connection
        .query_row(&sql, [], |row| row.get(0))
        .map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_count_failed",
                "Unable to count the generated native snapshot rows.",
            )
        })?;
    if count < 0 {
        return Err(NativeSnapshotArtifactError::new(
            "native_snapshot_count_failed",
            "The generated native snapshot returned an invalid row count.",
        ));
    }
    Ok(count as usize)
}

fn validate_csv_path(path: &Path) -> NativeSnapshotResult<()> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    if !extension.eq_ignore_ascii_case("csv") {
        return Err(NativeSnapshotArtifactError::new(
            "unsupported_native_snapshot_source_format",
            "Phase C2 accepts only explicitly selected .csv files.",
        ));
    }
    Ok(())
}

fn validated_file_name(path: &Path) -> NativeSnapshotResult<String> {
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| {
            !name.is_empty() && name.chars().count() <= 255 && !name.chars().any(char::is_control)
        })
        .map(str::to_string)
        .ok_or_else(|| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_source_filename_invalid",
                "The selected CSV snapshot source does not have a valid file name.",
            )
        })
}

fn validate_protocol(protocol_version: u32) -> NativeSnapshotResult<()> {
    if protocol_version != SNAPSHOT_ARTIFACT_PROTOCOL_VERSION {
        return Err(NativeSnapshotArtifactError::new(
            "unsupported_snapshot_artifact_protocol",
            format!(
                "Snapshot artifact protocol {protocol_version} is unsupported; expected {SNAPSHOT_ARTIFACT_PROTOCOL_VERSION}."
            ),
        ));
    }
    Ok(())
}

fn validate_page_request(offset: usize, limit: usize, search: &str) -> NativeSnapshotResult<()> {
    if limit == 0 || limit > MAX_SNAPSHOT_PAGE_SIZE {
        return Err(NativeSnapshotArtifactError::new(
            "invalid_snapshot_limit",
            format!("limit must be from 1 to {MAX_SNAPSHOT_PAGE_SIZE}."),
        ));
    }
    if offset > MAX_SNAPSHOT_OFFSET {
        return Err(NativeSnapshotArtifactError::new(
            "invalid_snapshot_offset",
            format!("offset must not exceed {MAX_SNAPSHOT_OFFSET}."),
        ));
    }
    if search.chars().count() > MAX_SNAPSHOT_SEARCH_LENGTH {
        return Err(NativeSnapshotArtifactError::new(
            "snapshot_search_limit",
            format!("search must not exceed {MAX_SNAPSHOT_SEARCH_LENGTH} characters."),
        ));
    }
    Ok(())
}

fn validate_stable_id(value: &str, path: &str) -> NativeSnapshotResult<()> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value.chars().enumerate().all(|(index, character)| {
            character.is_ascii_alphanumeric()
                || (index > 0 && matches!(character, '.' | '_' | ':' | '-'))
        });
    if !valid {
        return Err(NativeSnapshotArtifactError::new(
            "invalid_snapshot_handle",
            format!("{path} must be a safe opaque snapshot handle."),
        ));
    }
    Ok(())
}

fn validate_fingerprint(value: &str) -> NativeSnapshotResult<()> {
    if value.len() < 16
        || value.len() > 128
        || !value.chars().all(|character| character.is_ascii_hexdigit())
    {
        return Err(NativeSnapshotArtifactError::new(
            "invalid_snapshot_fingerprint",
            "artifactFingerprint must contain 16 to 128 hexadecimal characters.",
        ));
    }
    Ok(())
}

fn validate_column_name(value: &str, index: usize) -> NativeSnapshotResult<()> {
    if value.is_empty() || value.chars().count() > 512 || value.chars().any(char::is_control) {
        return Err(NativeSnapshotArtifactError::new(
            "invalid_snapshot_column_name",
            format!(
                "Column {} must contain 1 to 512 printable characters.",
                index + 1
            ),
        ));
    }
    Ok(())
}

fn fingerprint_file(path: &Path) -> NativeSnapshotResult<String> {
    let file = File::open(path).map_err(|_| {
        NativeSnapshotArtifactError::new(
            "native_snapshot_read_failed",
            "Unable to read the generated native snapshot artifact.",
        )
    })?;
    let mut reader = BufReader::new(file);
    let mut buffer = [0u8; 64 * 1024];
    let mut hash = FNV_OFFSET_BASIS;
    loop {
        let read = reader.read(&mut buffer).map_err(|_| {
            NativeSnapshotArtifactError::new(
                "native_snapshot_read_failed",
                "Unable to fingerprint the native snapshot artifact.",
            )
        })?;
        if read == 0 {
            break;
        }
        for byte in &buffer[..read] {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(FNV_PRIME);
        }
    }
    Ok(format!("{hash:016x}"))
}

fn quote_sql_literal(path: &Path) -> NativeSnapshotResult<String> {
    let text = path.to_str().ok_or_else(|| {
        NativeSnapshotArtifactError::new(
            "native_snapshot_path_encoding",
            "A native snapshot path could not be represented safely for DuckDB.",
        )
    })?;
    if text.contains('\0') {
        return Err(NativeSnapshotArtifactError::new(
            "native_snapshot_path_encoding",
            "A native snapshot path contains an invalid null character.",
        ));
    }
    Ok(format!("'{}'", text.replace('\'', "''")))
}

fn quote_sql_identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn fixture_path(extension: &str, contents: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "flowbook-native-snapshot-source-{}-{stamp}.{extension}",
            std::process::id()
        ));
        fs::write(&path, contents).expect("write fixture");
        path
    }

    fn page_request(
        snapshot: &MaterializeNativeCsvSnapshotResponse,
    ) -> QueryNativeSnapshotArtifactRequest {
        QueryNativeSnapshotArtifactRequest {
            protocol_version: SNAPSHOT_ARTIFACT_PROTOCOL_VERSION,
            snapshot_handle: snapshot.snapshot_handle.clone(),
            artifact_fingerprint: snapshot.artifact_fingerprint.clone(),
            offset: 0,
            limit: 25,
            search: String::new(),
            sort: None,
        }
    }

    #[test]
    fn materialized_snapshot_is_atomic_queryable_and_path_safe() {
        let path = fixture_path(
            "csv",
            "record_id,category,amount\nR-001,Alpha,10.50\nR-002,Beta,2.00\nR-003,Alpha,\n",
        );
        let canonical = fs::canonicalize(&path).expect("canonical path");
        let mut registry = NativeSnapshotArtifactRegistry::default();
        let materialized = registry
            .materialize_path(path.clone())
            .expect("materialize");
        assert_eq!(materialized.row_count, 3);
        assert_eq!(materialized.column_count, 3);
        assert!(materialized.parquet_bytes > 0);
        assert!(materialized.manifest_bytes > 0);
        let serialized = serde_json::to_string(&materialized).expect("serialize response");
        assert!(!serialized.contains(&canonical.to_string_lossy().to_string()));

        let registered = registry
            .snapshots
            .get(&materialized.snapshot_handle)
            .expect("registered snapshot");
        assert!(registered.parquet_path.exists());
        assert!(registered.manifest_path.exists());
        let manifest: NativeSnapshotManifest =
            serde_json::from_slice(&fs::read(&registered.manifest_path).expect("read manifest"))
                .expect("decode manifest");
        assert_eq!(
            manifest.artifact_fingerprint,
            materialized.artifact_fingerprint
        );
        assert_eq!(manifest.row_count, 3);
        assert_eq!(manifest.parquet_file_name, PARQUET_FILE_NAME);

        let page = registry
            .query(page_request(&materialized))
            .expect("page snapshot");
        assert_eq!(page.total_rows, 3);
        assert_eq!(page.rows[0][0], JsonValue::String("R-001".to_string()));
        assert_eq!(page.rows[2][2], JsonValue::Null);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn unchanged_source_reuses_snapshot_and_changed_source_keeps_prior_artifact_immutable() {
        let path = fixture_path("csv", "id,value\nA,1\nB,2\n");
        let mut registry = NativeSnapshotArtifactRegistry::default();
        let first = registry
            .materialize_path(path.clone())
            .expect("first snapshot");
        let repeated = registry
            .materialize_path(path.clone())
            .expect("repeat snapshot");
        assert!(repeated.reused);
        assert_eq!(first.snapshot_handle, repeated.snapshot_handle);
        fs::write(&path, "id,value\nA,2\nB,3\nC,4\n").expect("change fixture");
        let changed = registry
            .materialize_path(path.clone())
            .expect("changed snapshot");
        assert_ne!(first.snapshot_handle, changed.snapshot_handle);
        assert_ne!(first.artifact_fingerprint, changed.artifact_fingerprint);
        assert_eq!(registry.status().snapshot_count, 2);
        let old_page = registry
            .query(page_request(&first))
            .expect("query old snapshot");
        assert_eq!(old_page.total_rows, 2);
        let new_page = registry
            .query(page_request(&changed))
            .expect("query changed snapshot");
        assert_eq!(new_page.total_rows, 3);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn unchanged_source_reuses_snapshot_at_artifact_limit() {
        let path = fixture_path("csv", "id,value\nA,1\nB,2\n");
        let mut registry = NativeSnapshotArtifactRegistry::default();
        let first = registry
            .materialize_path(path.clone())
            .expect("first snapshot");
        let template = registry
            .snapshots
            .get(&first.snapshot_handle)
            .expect("registered snapshot")
            .clone();
        for index in 1..MAX_SNAPSHOT_ARTIFACTS {
            let snapshot_handle = format!("native_snapshot_limit_{index:016x}");
            registry.snapshots.insert(
                snapshot_handle.clone(),
                RegisteredSnapshotArtifact {
                    snapshot_handle,
                    canonical_source_path: PathBuf::from(format!("synthetic-{index}.csv")),
                    ..template.clone()
                },
            );
        }
        assert_eq!(registry.status().snapshot_count, MAX_SNAPSHOT_ARTIFACTS);

        let repeated = registry
            .materialize_path(path.clone())
            .expect("reuse unchanged snapshot at limit");

        assert!(repeated.reused);
        assert_eq!(repeated.snapshot_handle, first.snapshot_handle);
        assert_eq!(repeated.artifact_fingerprint, first.artifact_fingerprint);
        assert_eq!(repeated.source_fingerprint, first.source_fingerprint);
        assert_eq!(registry.status().snapshot_count, MAX_SNAPSHOT_ARTIFACTS);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn snapshot_search_sort_release_and_status_are_bounded() {
        let path = fixture_path(
            "csv",
            "id,category,note\nA,Beta,\nB,Alpha,Second\nC,Alpha,First\n",
        );
        let mut registry = NativeSnapshotArtifactRegistry::default();
        let snapshot = registry.materialize_path(path.clone()).expect("snapshot");
        let searched = registry
            .query(QueryNativeSnapshotArtifactRequest {
                search: "alpha".to_string(),
                ..page_request(&snapshot)
            })
            .expect("search");
        assert_eq!(searched.total_rows, 2);
        let sorted = registry
            .query(QueryNativeSnapshotArtifactRequest {
                sort: Some(NativeSnapshotSortRequest {
                    column: "note".to_string(),
                    direction: "asc".to_string(),
                }),
                ..page_request(&snapshot)
            })
            .expect("sort");
        assert_eq!(sorted.rows[0][2], JsonValue::String("First".to_string()));
        assert_eq!(sorted.rows[1][2], JsonValue::String("Second".to_string()));
        assert_eq!(sorted.rows[2][2], JsonValue::Null);
        assert_eq!(registry.status().snapshot_count, 1);
        let root_path = registry.root_path.clone().expect("process-local root");
        let released = registry
            .release(ReleaseNativeSnapshotArtifactRequest {
                protocol_version: SNAPSHOT_ARTIFACT_PROTOCOL_VERSION,
                snapshot_handle: snapshot.snapshot_handle,
                artifact_fingerprint: snapshot.artifact_fingerprint,
            })
            .expect("release");
        assert!(released.released);
        assert_eq!(registry.status().snapshot_count, 0);
        assert!(registry.root_path.is_none());
        assert!(!root_path.exists(), "release left the empty process root");
        let _ = fs::remove_file(path);
    }

    #[test]
    fn malformed_and_invalid_snapshot_requests_fail_closed() {
        let malformed = fixture_path("csv", "id,value\nA,\"unterminated\n");
        let mut registry = NativeSnapshotArtifactRegistry::default();
        let error = registry
            .materialize_path(malformed.clone())
            .expect_err("reject malformed");
        assert_eq!(error.code, "native_snapshot_materialization_failed");
        assert_eq!(registry.status().snapshot_count, 0);
        let root_path = registry.root_path.clone().expect("process-local test root");
        let root_entries = fs::read_dir(&root_path)
            .expect("inspect process-local test root")
            .collect::<Result<Vec<_>, _>>()
            .expect("read process-local test root entries");
        assert!(
            root_entries.is_empty(),
            "failed materialization left a staged artifact"
        );
        let _ = fs::remove_file(malformed);

        let path = fixture_path("csv", "id,value\nA,1\nB,2\n");
        let snapshot = registry.materialize_path(path.clone()).expect("snapshot");
        let limit = registry
            .query(QueryNativeSnapshotArtifactRequest {
                limit: MAX_SNAPSHOT_PAGE_SIZE + 1,
                ..page_request(&snapshot)
            })
            .expect_err("reject limit");
        assert_eq!(limit.code, "invalid_snapshot_limit");
        let search = registry
            .query(QueryNativeSnapshotArtifactRequest {
                search: "x".repeat(MAX_SNAPSHOT_SEARCH_LENGTH + 1),
                ..page_request(&snapshot)
            })
            .expect_err("reject search");
        assert_eq!(search.code, "snapshot_search_limit");
        let sort = registry
            .query(QueryNativeSnapshotArtifactRequest {
                sort: Some(NativeSnapshotSortRequest {
                    column: "missing".to_string(),
                    direction: "asc".to_string(),
                }),
                ..page_request(&snapshot)
            })
            .expect_err("reject sort");
        assert_eq!(sort.code, "unknown_snapshot_sort_column");
        let _ = fs::remove_file(path);
    }
}
