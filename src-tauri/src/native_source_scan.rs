use duckdb::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

pub(crate) const SOURCE_SCAN_PROTOCOL_VERSION: u32 = 1;
pub(crate) const MAX_SOURCE_PAGE_SIZE: usize = 1_000;
pub(crate) const MAX_SOURCE_OFFSET: usize = 10_000_000;
pub(crate) const MAX_SOURCE_SEARCH_LENGTH: usize = 512;
pub(crate) const MAX_SOURCE_COLUMNS: usize = 256;
pub(crate) const MAX_SOURCE_ROWS: usize = 5_000_000;
pub(crate) const MAX_SOURCE_FILE_BYTES: u64 = 512 * 1024 * 1024;

const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
const FNV_PRIME: u64 = 0x100000001b3;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum NativeSourceColumnType {
    Text,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSourceColumnDescriptor {
    pub(crate) name: String,
    pub(crate) data_type: NativeSourceColumnType,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSourceSortRequest {
    pub(crate) column: String,
    pub(crate) direction: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryNativeCsvSourceRequest {
    pub(crate) protocol_version: u32,
    pub(crate) source_handle: String,
    pub(crate) fingerprint: String,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
    #[serde(default)]
    pub(crate) search: String,
    pub(crate) sort: Option<NativeSourceSortRequest>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SelectNativeCsvSourceResponse {
    pub(crate) protocol_version: u32,
    pub(crate) source_handle: String,
    pub(crate) fingerprint: String,
    pub(crate) file_name: String,
    pub(crate) file_size_bytes: u64,
    pub(crate) row_count: usize,
    pub(crate) column_count: usize,
    pub(crate) columns: Vec<NativeSourceColumnDescriptor>,
    pub(crate) reused: bool,
    pub(crate) duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryNativeCsvSourceResponse {
    pub(crate) protocol_version: u32,
    pub(crate) source_handle: String,
    pub(crate) fingerprint: String,
    pub(crate) file_name: String,
    pub(crate) file_size_bytes: u64,
    pub(crate) columns: Vec<NativeSourceColumnDescriptor>,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
    pub(crate) total_rows: usize,
    pub(crate) rows: Vec<Vec<JsonValue>>,
    pub(crate) duration_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReleaseNativeCsvSourceRequest {
    pub(crate) protocol_version: u32,
    pub(crate) source_handle: String,
    pub(crate) fingerprint: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReleaseNativeCsvSourceResponse {
    pub(crate) protocol_version: u32,
    pub(crate) source_handle: String,
    pub(crate) fingerprint: String,
    pub(crate) released: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeCsvSourceStatus {
    pub(crate) source_handle: String,
    pub(crate) fingerprint: String,
    pub(crate) file_name: String,
    pub(crate) file_size_bytes: u64,
    pub(crate) row_count: usize,
    pub(crate) column_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeCsvSourceStatusResponse {
    pub(crate) protocol_version: u32,
    pub(crate) source_count: usize,
    pub(crate) sources: Vec<NativeCsvSourceStatus>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSourceScanError {
    pub(crate) code: String,
    pub(crate) message: String,
}

impl NativeSourceScanError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

type NativeSourceResult<T> = Result<T, NativeSourceScanError>;

#[derive(Debug, Clone)]
struct RegisteredCsvSource {
    source_handle: String,
    physical_name: String,
    order_column: String,
    canonical_path: PathBuf,
    fingerprint: String,
    file_name: String,
    file_size_bytes: u64,
    columns: Vec<NativeSourceColumnDescriptor>,
    row_count: usize,
}

#[derive(Default)]
pub(crate) struct NativeCsvSourceRegistry {
    connection: Option<Connection>,
    sources: HashMap<String, RegisteredCsvSource>,
    next_source_id: u64,
}

#[derive(Default)]
pub(crate) struct NativeCsvSourceState {
    registry: Mutex<NativeCsvSourceRegistry>,
}

impl NativeCsvSourceRegistry {
    fn register_path(
        &mut self,
        selected_path: PathBuf,
    ) -> NativeSourceResult<SelectNativeCsvSourceResponse> {
        let started = Instant::now();
        let canonical_path = fs::canonicalize(&selected_path).map_err(|_| {
            NativeSourceScanError::new(
                "native_source_unavailable",
                "Unable to resolve the selected CSV source.",
            )
        })?;
        validate_csv_path(&canonical_path)?;
        let metadata = fs::metadata(&canonical_path).map_err(|_| {
            NativeSourceScanError::new(
                "native_source_metadata_failed",
                "Unable to inspect the selected CSV source.",
            )
        })?;
        if !metadata.is_file() {
            return Err(NativeSourceScanError::new(
                "native_source_not_file",
                "The selected CSV source is not a regular file.",
            ));
        }
        if metadata.len() > MAX_SOURCE_FILE_BYTES {
            return Err(NativeSourceScanError::new(
                "native_source_file_limit",
                format!("CSV sources must not exceed {MAX_SOURCE_FILE_BYTES} bytes in this phase."),
            ));
        }

        let fingerprint = fingerprint_file(&canonical_path)?;
        if let Some(existing) = self.sources.values().find(|source| {
            source.canonical_path == canonical_path && source.fingerprint == fingerprint
        }) {
            return Ok(selection_response(existing, true, elapsed_ms(started)));
        }
        let prior_for_path = self
            .sources
            .values()
            .find(|source| source.canonical_path == canonical_path)
            .cloned();

        let file_name = canonical_path
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| {
                !name.is_empty()
                    && name.chars().count() <= 255
                    && !name.chars().any(char::is_control)
            })
            .ok_or_else(|| {
                NativeSourceScanError::new(
                    "native_source_filename_invalid",
                    "The selected CSV source does not have a valid file name.",
                )
            })?
            .to_string();
        let source_handle = self.allocate_source_handle();
        let physical_name = format!("flowbook_csv_{:016x}", self.next_source_id);
        let order_column = format!("__flowbook_order_{:016x}", self.next_source_id);
        let path_literal = quote_sql_literal(&canonical_path)?;
        let bounded_rows = MAX_SOURCE_ROWS + 1;

        let (columns, row_count) = {
            let connection = self.connection()?;
            let create_sql = format!(
                "CREATE TEMP TABLE {physical_name} AS \
                 SELECT ROW_NUMBER() OVER () - 1 AS {order_column}, * \
                 FROM read_csv(\
                   {path_literal}, \
                   auto_detect = true, \
                   header = true, \
                   all_varchar = true, \
                   delim = ',', \
                   quote = '\"', \
                   nullstr = ['', 'null', 'NULL', 'N/A'], \
                   strict_mode = true, \
                   sample_size = 20480\
                 ) \
                 LIMIT {bounded_rows}"
            );
            connection.execute_batch(&create_sql).map_err(|_| {
                NativeSourceScanError::new(
                    "native_csv_scan_failed",
                    "DuckDB could not scan the selected CSV source.",
                )
            })?;

            let columns = match read_source_columns(connection, &physical_name, &order_column) {
                Ok(columns) => columns,
                Err(error) => {
                    let _ = drop_physical_table(connection, &physical_name);
                    return Err(error);
                }
            };
            if columns.is_empty() || columns.len() > MAX_SOURCE_COLUMNS {
                let _ = drop_physical_table(connection, &physical_name);
                return Err(NativeSourceScanError::new(
                    "native_source_column_limit",
                    format!("CSV sources must contain 1 to {MAX_SOURCE_COLUMNS} columns."),
                ));
            }

            let count_sql = format!("SELECT COUNT(*) FROM {physical_name}");
            let row_count: i64 = connection
                .query_row(&count_sql, [], |row| row.get(0))
                .map_err(|_| {
                    NativeSourceScanError::new(
                        "native_source_count_failed",
                        "Unable to count the selected CSV source.",
                    )
                })?;
            if row_count < 0 || row_count as usize > MAX_SOURCE_ROWS {
                let _ = drop_physical_table(connection, &physical_name);
                return Err(NativeSourceScanError::new(
                    "native_source_row_limit",
                    format!("CSV sources must not exceed {MAX_SOURCE_ROWS} rows in this phase."),
                ));
            }
            (columns, row_count as usize)
        };

        if let Some(previous) = prior_for_path {
            let connection = self.connection()?;
            if let Err(error) = drop_physical_table(connection, &previous.physical_name) {
                let _ = drop_physical_table(connection, &physical_name);
                return Err(error);
            }
            self.sources.remove(&previous.source_handle);
        }

        let registered = RegisteredCsvSource {
            source_handle: source_handle.clone(),
            physical_name,
            order_column,
            canonical_path,
            fingerprint: fingerprint.clone(),
            file_name,
            file_size_bytes: metadata.len(),
            columns,
            row_count,
        };
        let response = selection_response(&registered, false, elapsed_ms(started));
        self.sources.insert(source_handle, registered);
        Ok(response)
    }

    fn query(
        &mut self,
        request: QueryNativeCsvSourceRequest,
    ) -> NativeSourceResult<QueryNativeCsvSourceResponse> {
        let started = Instant::now();
        validate_protocol(request.protocol_version)?;
        validate_stable_id(&request.source_handle, "sourceHandle")?;
        validate_fingerprint(&request.fingerprint)?;
        validate_page_request(request.offset, request.limit, &request.search)?;

        let source = self
            .sources
            .get(&request.source_handle)
            .cloned()
            .ok_or_else(|| {
                NativeSourceScanError::new(
                    "native_source_handle_not_found",
                    "The selected CSV source handle is no longer registered.",
                )
            })?;
        if source.fingerprint != request.fingerprint.to_ascii_lowercase() {
            return Err(NativeSourceScanError::new(
                "native_source_fingerprint_mismatch",
                "The requested CSV fingerprint does not match the selected source.",
            ));
        }

        let projected_columns = source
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
            let column = source
                .columns
                .iter()
                .find(|column| column.name == sort.column)
                .ok_or_else(|| {
                    NativeSourceScanError::new(
                        "unknown_source_sort_column",
                        format!(
                            "Sort column {:?} is not available in the selected CSV source.",
                            sort.column
                        ),
                    )
                })?;
            let direction = match sort.direction.to_ascii_lowercase().as_str() {
                "asc" => "ASC",
                "desc" => "DESC",
                _ => {
                    return Err(NativeSourceScanError::new(
                        "invalid_source_sort_direction",
                        "sort.direction must be asc or desc.",
                    ))
                }
            };
            format!(
                "s.{} {direction} NULLS LAST, s.{} ASC",
                quote_sql_identifier(&column.name),
                source.order_column
            )
        } else {
            format!("s.{} ASC", source.order_column)
        };
        let needle = request.search.trim().to_lowercase();
        let select_list = projected_columns
            .iter()
            .map(|column| format!("s.{column}"))
            .collect::<Vec<_>>()
            .join(", ");
        let connection = self.connection()?;

        let count_sql = format!(
            "WITH q(needle) AS (SELECT ?) \
             SELECT COUNT(*) FROM {} s CROSS JOIN q {where_sql}",
            source.physical_name
        );
        let total_rows: i64 = connection
            .query_row(&count_sql, params![needle.clone()], |row| row.get(0))
            .map_err(|_| {
                NativeSourceScanError::new(
                    "native_source_count_query_failed",
                    "Unable to count the native CSV page result.",
                )
            })?;

        let page_sql = format!(
            "WITH q(needle) AS (SELECT ?) \
             SELECT {select_list} \
             FROM {} s CROSS JOIN q {where_sql} \
             ORDER BY {sort_sql} \
             LIMIT {} OFFSET {}",
            source.physical_name, request.limit, request.offset
        );
        let column_count = source.columns.len();
        let mut statement = connection.prepare(&page_sql).map_err(|_| {
            NativeSourceScanError::new(
                "native_source_page_prepare_failed",
                "Unable to prepare the native CSV page query.",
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
                NativeSourceScanError::new(
                    "native_source_page_query_failed",
                    "Unable to execute the native CSV page query.",
                )
            })?;

        let mut rows = Vec::new();
        for item in mapped {
            rows.push(item.map_err(|_| {
                NativeSourceScanError::new(
                    "native_source_page_read_failed",
                    "Unable to read a native CSV page row.",
                )
            })?);
        }

        Ok(QueryNativeCsvSourceResponse {
            protocol_version: SOURCE_SCAN_PROTOCOL_VERSION,
            source_handle: source.source_handle,
            fingerprint: source.fingerprint,
            file_name: source.file_name,
            file_size_bytes: source.file_size_bytes,
            columns: source.columns,
            offset: request.offset,
            limit: request.limit,
            total_rows: total_rows as usize,
            rows,
            duration_ms: elapsed_ms(started),
        })
    }

    fn release(
        &mut self,
        request: ReleaseNativeCsvSourceRequest,
    ) -> NativeSourceResult<ReleaseNativeCsvSourceResponse> {
        validate_protocol(request.protocol_version)?;
        validate_stable_id(&request.source_handle, "sourceHandle")?;
        validate_fingerprint(&request.fingerprint)?;

        let Some(source) = self.sources.get(&request.source_handle).cloned() else {
            return Ok(ReleaseNativeCsvSourceResponse {
                protocol_version: SOURCE_SCAN_PROTOCOL_VERSION,
                source_handle: request.source_handle,
                fingerprint: request.fingerprint.to_ascii_lowercase(),
                released: false,
            });
        };
        if source.fingerprint != request.fingerprint.to_ascii_lowercase() {
            return Err(NativeSourceScanError::new(
                "native_source_fingerprint_mismatch",
                "The release fingerprint does not match the selected CSV source.",
            ));
        }

        drop_physical_table(self.connection()?, &source.physical_name)?;
        self.sources.remove(&request.source_handle);
        Ok(ReleaseNativeCsvSourceResponse {
            protocol_version: SOURCE_SCAN_PROTOCOL_VERSION,
            source_handle: request.source_handle,
            fingerprint: source.fingerprint,
            released: true,
        })
    }

    fn status(&self) -> NativeCsvSourceStatusResponse {
        let mut sources = self
            .sources
            .values()
            .map(|source| NativeCsvSourceStatus {
                source_handle: source.source_handle.clone(),
                fingerprint: source.fingerprint.clone(),
                file_name: source.file_name.clone(),
                file_size_bytes: source.file_size_bytes,
                row_count: source.row_count,
                column_count: source.columns.len(),
            })
            .collect::<Vec<_>>();
        sources.sort_by(|left, right| left.source_handle.cmp(&right.source_handle));
        NativeCsvSourceStatusResponse {
            protocol_version: SOURCE_SCAN_PROTOCOL_VERSION,
            source_count: sources.len(),
            sources,
        }
    }

    fn connection(&mut self) -> NativeSourceResult<&mut Connection> {
        if self.connection.is_none() {
            self.connection = Some(crate::offline_database::open().map_err(|_| {
                NativeSourceScanError::new(
                    "native_source_connection_failed",
                    "Unable to initialize the native CSV source registry.",
                )
            })?);
        }
        self.connection.as_mut().ok_or_else(|| {
            NativeSourceScanError::new(
                "native_source_connection_failed",
                "The native CSV source registry is unavailable.",
            )
        })
    }

    fn allocate_source_handle(&mut self) -> String {
        self.next_source_id = self.next_source_id.saturating_add(1);
        format!("csv_source_{:016x}", self.next_source_id)
    }
}

#[tauri::command]
pub(crate) fn select_native_csv_source(
    app: AppHandle,
    state: State<'_, NativeCsvSourceState>,
) -> NativeSourceResult<Option<SelectNativeCsvSourceResponse>> {
    let selected = app
        .dialog()
        .file()
        .add_filter("CSV", &["csv"])
        .set_title("Select CSV source for experimental native scanning")
        .blocking_pick_file();
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected.into_path().map_err(|_| {
        NativeSourceScanError::new(
            "native_source_path_unavailable",
            "The selected CSV source could not be converted to a local path.",
        )
    })?;
    let mut registry = state.registry.lock().map_err(|_| {
        NativeSourceScanError::new(
            "native_source_registry_poisoned",
            "The native CSV source registry lock is unavailable.",
        )
    })?;
    registry.register_path(path).map(Some)
}

#[tauri::command]
pub(crate) fn query_native_csv_source(
    state: State<'_, NativeCsvSourceState>,
    request: QueryNativeCsvSourceRequest,
) -> NativeSourceResult<QueryNativeCsvSourceResponse> {
    let mut registry = state.registry.lock().map_err(|_| {
        NativeSourceScanError::new(
            "native_source_registry_poisoned",
            "The native CSV source registry lock is unavailable.",
        )
    })?;
    registry.query(request)
}

#[tauri::command]
pub(crate) fn release_native_csv_source(
    state: State<'_, NativeCsvSourceState>,
    request: ReleaseNativeCsvSourceRequest,
) -> NativeSourceResult<ReleaseNativeCsvSourceResponse> {
    let mut registry = state.registry.lock().map_err(|_| {
        NativeSourceScanError::new(
            "native_source_registry_poisoned",
            "The native CSV source registry lock is unavailable.",
        )
    })?;
    registry.release(request)
}

#[tauri::command]
pub(crate) fn native_csv_source_status(
    state: State<'_, NativeCsvSourceState>,
) -> NativeSourceResult<NativeCsvSourceStatusResponse> {
    let registry = state.registry.lock().map_err(|_| {
        NativeSourceScanError::new(
            "native_source_registry_poisoned",
            "The native CSV source registry lock is unavailable.",
        )
    })?;
    Ok(registry.status())
}

fn selection_response(
    source: &RegisteredCsvSource,
    reused: bool,
    duration_ms: u64,
) -> SelectNativeCsvSourceResponse {
    SelectNativeCsvSourceResponse {
        protocol_version: SOURCE_SCAN_PROTOCOL_VERSION,
        source_handle: source.source_handle.clone(),
        fingerprint: source.fingerprint.clone(),
        file_name: source.file_name.clone(),
        file_size_bytes: source.file_size_bytes,
        row_count: source.row_count,
        column_count: source.columns.len(),
        columns: source.columns.clone(),
        reused,
        duration_ms,
    }
}

fn read_source_columns(
    connection: &Connection,
    physical_name: &str,
    order_column: &str,
) -> NativeSourceResult<Vec<NativeSourceColumnDescriptor>> {
    let sql = format!("PRAGMA table_info('{physical_name}')");
    let mut statement = connection.prepare(&sql).map_err(|_| {
        NativeSourceScanError::new(
            "native_source_schema_prepare_failed",
            "Unable to prepare CSV schema discovery.",
        )
    })?;
    let mapped = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|_| {
            NativeSourceScanError::new(
                "native_source_schema_query_failed",
                "Unable to inspect the selected CSV schema.",
            )
        })?;
    let mut columns = Vec::new();
    for item in mapped {
        let name = item.map_err(|_| {
            NativeSourceScanError::new(
                "native_source_schema_read_failed",
                "Unable to read the selected CSV schema.",
            )
        })?;
        if name == order_column {
            continue;
        }
        validate_column_name(&name, columns.len())?;
        columns.push(NativeSourceColumnDescriptor {
            name,
            data_type: NativeSourceColumnType::Text,
        });
    }
    Ok(columns)
}

fn validate_csv_path(path: &Path) -> NativeSourceResult<()> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    if !extension.eq_ignore_ascii_case("csv") {
        return Err(NativeSourceScanError::new(
            "unsupported_native_source_format",
            "Phase C1 accepts only explicitly selected .csv files.",
        ));
    }
    Ok(())
}

fn validate_protocol(protocol_version: u32) -> NativeSourceResult<()> {
    if protocol_version != SOURCE_SCAN_PROTOCOL_VERSION {
        return Err(NativeSourceScanError::new(
            "unsupported_source_scan_protocol",
            format!(
                "Source-scan protocol {protocol_version} is unsupported; expected {SOURCE_SCAN_PROTOCOL_VERSION}."
            ),
        ));
    }
    Ok(())
}

fn validate_page_request(offset: usize, limit: usize, search: &str) -> NativeSourceResult<()> {
    if limit == 0 || limit > MAX_SOURCE_PAGE_SIZE {
        return Err(NativeSourceScanError::new(
            "invalid_source_limit",
            format!("limit must be from 1 to {MAX_SOURCE_PAGE_SIZE}."),
        ));
    }
    if offset > MAX_SOURCE_OFFSET {
        return Err(NativeSourceScanError::new(
            "invalid_source_offset",
            format!("offset must not exceed {MAX_SOURCE_OFFSET}."),
        ));
    }
    if search.chars().count() > MAX_SOURCE_SEARCH_LENGTH {
        return Err(NativeSourceScanError::new(
            "source_search_limit",
            format!("search must not exceed {MAX_SOURCE_SEARCH_LENGTH} characters."),
        ));
    }
    Ok(())
}

fn validate_stable_id(value: &str, path: &str) -> NativeSourceResult<()> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value.chars().enumerate().all(|(index, character)| {
            character.is_ascii_alphanumeric()
                || (index > 0 && matches!(character, '.' | '_' | ':' | '-'))
        });
    if !valid {
        return Err(NativeSourceScanError::new(
            "invalid_source_handle",
            format!("{path} must be a safe opaque source handle."),
        ));
    }
    Ok(())
}

fn validate_fingerprint(value: &str) -> NativeSourceResult<()> {
    if value.len() < 16
        || value.len() > 128
        || !value.chars().all(|character| character.is_ascii_hexdigit())
    {
        return Err(NativeSourceScanError::new(
            "invalid_source_fingerprint",
            "fingerprint must contain 16 to 128 hexadecimal characters.",
        ));
    }
    Ok(())
}

fn validate_column_name(value: &str, index: usize) -> NativeSourceResult<()> {
    if value.is_empty() || value.chars().count() > 512 || value.chars().any(char::is_control) {
        return Err(NativeSourceScanError::new(
            "invalid_source_column_name",
            format!(
                "Column {} must contain 1 to 512 printable characters.",
                index + 1
            ),
        ));
    }
    Ok(())
}

fn fingerprint_file(path: &Path) -> NativeSourceResult<String> {
    let file = File::open(path).map_err(|_| {
        NativeSourceScanError::new(
            "native_source_read_failed",
            "Unable to read the selected CSV source.",
        )
    })?;
    let mut reader = BufReader::new(file);
    let mut buffer = [0u8; 64 * 1024];
    let mut hash = FNV_OFFSET_BASIS;
    loop {
        let read = reader.read(&mut buffer).map_err(|_| {
            NativeSourceScanError::new(
                "native_source_read_failed",
                "Unable to fingerprint the selected CSV source.",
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

fn quote_sql_literal(path: &Path) -> NativeSourceResult<String> {
    let text = path.to_str().ok_or_else(|| {
        NativeSourceScanError::new(
            "native_source_path_encoding",
            "The selected CSV path cannot be represented as UTF-8 for DuckDB.",
        )
    })?;
    if text.contains('\0') {
        return Err(NativeSourceScanError::new(
            "native_source_path_encoding",
            "The selected CSV path contains an invalid null character.",
        ));
    }
    Ok(format!("'{}'", text.replace('\'', "''")))
}

fn quote_sql_identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn drop_physical_table(connection: &Connection, physical_name: &str) -> NativeSourceResult<()> {
    connection
        .execute_batch(&format!("DROP TABLE IF EXISTS {physical_name}"))
        .map_err(|_| {
            NativeSourceScanError::new(
                "native_source_release_failed",
                "Unable to release the selected CSV source.",
            )
        })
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
            "flowbook-native-source-{}-{stamp}.{extension}",
            std::process::id()
        ));
        fs::write(&path, contents).expect("write fixture");
        path
    }

    fn query_request(selection: &SelectNativeCsvSourceResponse) -> QueryNativeCsvSourceRequest {
        QueryNativeCsvSourceRequest {
            protocol_version: SOURCE_SCAN_PROTOCOL_VERSION,
            source_handle: selection.source_handle.clone(),
            fingerprint: selection.fingerprint.clone(),
            offset: 0,
            limit: 25,
            search: String::new(),
            sort: None,
        }
    }

    #[test]
    fn selected_csv_registers_queries_and_releases_without_path_disclosure() {
        let path = fixture_path(
            "csv",
            "record_id,category,amount\nR-001,Alpha,10.50\nR-002,Beta,2.00\nR-003,Alpha,\n",
        );
        let canonical = fs::canonicalize(&path).expect("canonical path");
        let mut registry = NativeCsvSourceRegistry::default();
        let selected = registry
            .register_path(path.clone())
            .expect("register source");
        assert_eq!(selected.row_count, 3);
        assert_eq!(selected.column_count, 3);
        assert_eq!(selected.columns[0].name, "record_id");
        assert_eq!(selected.fingerprint.len(), 16);
        let serialized = serde_json::to_string(&selected).expect("serialize selection");
        assert!(!serialized.contains(&canonical.to_string_lossy().to_string()));

        let page = registry
            .query(query_request(&selected))
            .expect("query source");
        assert_eq!(page.total_rows, 3);
        assert_eq!(page.rows[0][0], JsonValue::String("R-001".to_string()));
        assert_eq!(page.rows[2][2], JsonValue::Null);

        let searched = registry
            .query(QueryNativeCsvSourceRequest {
                search: "beta".to_string(),
                ..query_request(&selected)
            })
            .expect("search source");
        assert_eq!(searched.total_rows, 1);
        assert_eq!(searched.rows[0][0], JsonValue::String("R-002".to_string()));

        let sorted = registry
            .query(QueryNativeCsvSourceRequest {
                sort: Some(NativeSourceSortRequest {
                    column: "amount".to_string(),
                    direction: "desc".to_string(),
                }),
                ..query_request(&selected)
            })
            .expect("sort source");
        assert_eq!(sorted.rows[0][2], JsonValue::String("2.00".to_string()));
        assert_eq!(sorted.rows[1][2], JsonValue::String("10.50".to_string()));
        assert_eq!(sorted.rows[2][2], JsonValue::Null);

        assert_eq!(registry.status().source_count, 1);
        let released = registry
            .release(ReleaseNativeCsvSourceRequest {
                protocol_version: SOURCE_SCAN_PROTOCOL_VERSION,
                source_handle: selected.source_handle,
                fingerprint: selected.fingerprint,
            })
            .expect("release source");
        assert!(released.released);
        assert_eq!(registry.status().source_count, 0);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn selecting_unchanged_csv_reuses_process_local_handle() {
        let path = fixture_path("csv", "id,value\nA,1\nB,2\n");
        let mut registry = NativeCsvSourceRegistry::default();
        let first = registry
            .register_path(path.clone())
            .expect("first registration");
        let second = registry
            .register_path(path.clone())
            .expect("second registration");
        assert!(!first.reused);
        assert!(second.reused);
        assert_eq!(first.source_handle, second.source_handle);
        assert_eq!(registry.status().source_count, 1);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn changed_csv_replaces_the_prior_handle_for_the_same_path() {
        let path = fixture_path("csv", "id,value\nA,1\n");
        let mut registry = NativeCsvSourceRegistry::default();
        let first = registry
            .register_path(path.clone())
            .expect("first registration");
        fs::write(&path, "id,value\nA,2\nB,3\n").expect("replace fixture");
        let second = registry
            .register_path(path.clone())
            .expect("changed registration");
        assert_ne!(first.source_handle, second.source_handle);
        assert_eq!(registry.status().source_count, 1);
        let stale = registry
            .query(query_request(&first))
            .expect_err("old handle must be stale");
        assert_eq!(stale.code, "native_source_handle_not_found");
        let _ = fs::remove_file(path);
    }

    #[test]
    fn source_scan_fails_closed_for_unsupported_files_and_stale_handles() {
        let text_path = fixture_path("txt", "id,value\nA,1\n");
        let mut registry = NativeCsvSourceRegistry::default();
        let error = registry
            .register_path(text_path.clone())
            .expect_err("reject text");
        assert_eq!(error.code, "unsupported_native_source_format");
        let _ = fs::remove_file(text_path);

        let csv_path = fixture_path("csv", "id,value\nA,1\n");
        let selected = registry
            .register_path(csv_path.clone())
            .expect("register csv");
        let stale = registry
            .query(QueryNativeCsvSourceRequest {
                source_handle: "csv_source_deadbeef".to_string(),
                ..query_request(&selected)
            })
            .expect_err("reject stale handle");
        assert_eq!(stale.code, "native_source_handle_not_found");

        let mismatch = registry
            .query(QueryNativeCsvSourceRequest {
                fingerprint: "0".repeat(16),
                ..query_request(&selected)
            })
            .expect_err("reject fingerprint mismatch");
        assert_eq!(mismatch.code, "native_source_fingerprint_mismatch");
        let _ = fs::remove_file(csv_path);
    }

    #[test]
    fn source_scan_enforces_bounded_page_search_and_sort_contracts() {
        let path = fixture_path("csv", "id,value\nA,1\nB,2\n");
        let mut registry = NativeCsvSourceRegistry::default();
        let selected = registry.register_path(path.clone()).expect("register csv");

        let limit = registry
            .query(QueryNativeCsvSourceRequest {
                limit: MAX_SOURCE_PAGE_SIZE + 1,
                ..query_request(&selected)
            })
            .expect_err("reject limit");
        assert_eq!(limit.code, "invalid_source_limit");

        let search = registry
            .query(QueryNativeCsvSourceRequest {
                search: "x".repeat(MAX_SOURCE_SEARCH_LENGTH + 1),
                ..query_request(&selected)
            })
            .expect_err("reject search");
        assert_eq!(search.code, "source_search_limit");

        let sort = registry
            .query(QueryNativeCsvSourceRequest {
                sort: Some(NativeSourceSortRequest {
                    column: "missing".to_string(),
                    direction: "asc".to_string(),
                }),
                ..query_request(&selected)
            })
            .expect_err("reject sort");
        assert_eq!(sort.code, "unknown_source_sort_column");
        let _ = fs::remove_file(path);
    }

    #[test]
    fn scan_errors_do_not_disclose_selected_absolute_paths() {
        let path = fixture_path("csv", "id,value\nA,\"unterminated\n");
        let canonical = fs::canonicalize(&path).expect("canonical path");
        let mut registry = NativeCsvSourceRegistry::default();
        let error = registry
            .register_path(path.clone())
            .expect_err("reject malformed csv");
        assert_eq!(error.code, "native_csv_scan_failed");
        assert!(!error
            .message
            .contains(&canonical.to_string_lossy().to_string()));
        assert_eq!(registry.status().source_count, 0);
        let _ = fs::remove_file(path);
    }
}
