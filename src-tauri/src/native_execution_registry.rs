use duckdb::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::{hash_map::DefaultHasher, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::Mutex;
use std::time::Instant;
use tauri::State;

pub(crate) const EXECUTION_PROTOCOL_VERSION: u32 = 1;
pub(crate) const MAX_EXECUTION_PAGE_SIZE: usize = 1_000;
pub(crate) const MAX_EXECUTION_OFFSET: usize = 10_000_000;
pub(crate) const MAX_EXECUTION_SEARCH_LENGTH: usize = 512;
pub(crate) const MAX_NATIVE_COLUMNS: usize = 256;
pub(crate) const MAX_NATIVE_ROWS: usize = 250_000;
pub(crate) const MAX_NATIVE_CELLS: usize = 10_000_000;
pub(crate) const MAX_NATIVE_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;
const INTERNAL_ROW_KEY_COLUMN: &str = "__row_key";

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub(crate) enum NativeColumnType {
    Text,
    Number,
    Boolean,
    Date,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeColumnDescriptor {
    pub(crate) name: String,
    pub(crate) data_type: NativeColumnType,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegisterNativeTableRequest {
    pub(crate) protocol_version: u32,
    pub(crate) table_id: String,
    pub(crate) fingerprint: String,
    pub(crate) columns: Vec<NativeColumnDescriptor>,
    pub(crate) rows: Vec<Vec<JsonValue>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegisterNativeTableResponse {
    pub(crate) protocol_version: u32,
    pub(crate) table_id: String,
    pub(crate) fingerprint: String,
    pub(crate) row_count: usize,
    pub(crate) column_count: usize,
    pub(crate) payload_bytes: usize,
    pub(crate) reused: bool,
    pub(crate) replaced: bool,
    pub(crate) duration_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSortRequest {
    pub(crate) column: String,
    pub(crate) direction: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryNativeTableRequest {
    pub(crate) protocol_version: u32,
    pub(crate) table_id: String,
    pub(crate) fingerprint: String,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
    #[serde(default)]
    pub(crate) search: String,
    pub(crate) sort: Option<NativeSortRequest>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QueryNativeTableResponse {
    pub(crate) protocol_version: u32,
    pub(crate) table_id: String,
    pub(crate) fingerprint: String,
    pub(crate) columns: Vec<NativeColumnDescriptor>,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
    pub(crate) total_rows: usize,
    pub(crate) rows: Vec<Vec<JsonValue>>,
    pub(crate) duration_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReleaseNativeTableRequest {
    pub(crate) protocol_version: u32,
    pub(crate) table_id: String,
    pub(crate) fingerprint: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReleaseNativeTableResponse {
    pub(crate) protocol_version: u32,
    pub(crate) table_id: String,
    pub(crate) fingerprint: String,
    pub(crate) released: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeRegisteredTableStatus {
    pub(crate) table_id: String,
    pub(crate) fingerprint: String,
    pub(crate) row_count: usize,
    pub(crate) column_count: usize,
    pub(crate) payload_bytes: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeExecutionStatusResponse {
    pub(crate) protocol_version: u32,
    pub(crate) table_count: usize,
    pub(crate) tables: Vec<NativeRegisteredTableStatus>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeExecutionError {
    pub(crate) code: String,
    pub(crate) message: String,
}

impl NativeExecutionError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

type NativeResult<T> = Result<T, NativeExecutionError>;

#[derive(Debug, Clone)]
struct RegisteredTable {
    physical_name: String,
    fingerprint: String,
    columns: Vec<NativeColumnDescriptor>,
    row_count: usize,
    payload_bytes: usize,
    content_signature: u64,
}

#[derive(Default)]
pub(crate) struct NativeExecutionRegistry {
    connection: Option<Connection>,
    tables: HashMap<String, RegisteredTable>,
    next_physical_id: u64,
}

#[derive(Default)]
pub(crate) struct NativeExecutionState {
    registry: Mutex<NativeExecutionRegistry>,
}

struct PreparedRegistration {
    table_id: String,
    fingerprint: String,
    columns: Vec<NativeColumnDescriptor>,
    row_json: Vec<String>,
    row_count: usize,
    payload_bytes: usize,
    content_signature: u64,
}

impl NativeExecutionRegistry {
    fn register(
        &mut self,
        request: RegisterNativeTableRequest,
    ) -> NativeResult<RegisterNativeTableResponse> {
        let started = Instant::now();
        let prepared = prepare_registration(request)?;

        if let Some(existing) = self.tables.get(&prepared.table_id) {
            if existing.fingerprint == prepared.fingerprint {
                if existing.content_signature != prepared.content_signature
                    || existing.columns != prepared.columns
                    || existing.row_count != prepared.row_count
                    || existing.payload_bytes != prepared.payload_bytes
                {
                    return Err(NativeExecutionError::new(
                        "fingerprint_contract_mismatch",
                        "The same fingerprint was supplied with different registration content.",
                    ));
                }
                return Ok(RegisterNativeTableResponse {
                    protocol_version: EXECUTION_PROTOCOL_VERSION,
                    table_id: prepared.table_id,
                    fingerprint: prepared.fingerprint,
                    row_count: prepared.row_count,
                    column_count: prepared.columns.len(),
                    payload_bytes: prepared.payload_bytes,
                    reused: true,
                    replaced: false,
                    duration_ms: elapsed_ms(started),
                });
            }
        }

        let previous = self.tables.get(&prepared.table_id).cloned();
        let physical_name = self.allocate_physical_name();
        let connection = self.connection()?;
        let transaction = connection.transaction().map_err(|error| {
            NativeExecutionError::new(
                "native_transaction_failed",
                format!("Unable to start native registration: {error}"),
            )
        })?;

        transaction
            .execute_batch(&format!(
                "CREATE TEMP TABLE {physical_name} (\
                 _flowbook_order BIGINT NOT NULL, \
                 _flowbook_row_json VARCHAR NOT NULL\
                 )"
            ))
            .map_err(|error| {
                NativeExecutionError::new(
                    "native_table_create_failed",
                    format!("Unable to create the native execution table: {error}"),
                )
            })?;

        {
            let mut statement = transaction
                .prepare(&format!(
                    "INSERT INTO {physical_name} \
                     (_flowbook_order, _flowbook_row_json) VALUES (?, ?)"
                ))
                .map_err(|error| {
                    NativeExecutionError::new(
                        "native_insert_prepare_failed",
                        format!("Unable to prepare native registration: {error}"),
                    )
                })?;

            for (index, row_json) in prepared.row_json.iter().enumerate() {
                statement
                    .execute(params![index as i64, row_json])
                    .map_err(|error| {
                        NativeExecutionError::new(
                            "native_row_insert_failed",
                            format!("Unable to register row {}: {error}", index + 1),
                        )
                    })?;
            }
        }

        if let Some(existing) = &previous {
            transaction
                .execute_batch(&format!("DROP TABLE {}", existing.physical_name))
                .map_err(|error| {
                    NativeExecutionError::new(
                        "native_replacement_cleanup_failed",
                        format!("Unable to replace the prior native table: {error}"),
                    )
                })?;
        }

        transaction.commit().map_err(|error| {
            NativeExecutionError::new(
                "native_registration_commit_failed",
                format!("Unable to commit native registration: {error}"),
            )
        })?;

        self.tables.insert(
            prepared.table_id.clone(),
            RegisteredTable {
                physical_name,
                fingerprint: prepared.fingerprint.clone(),
                columns: prepared.columns.clone(),
                row_count: prepared.row_count,
                payload_bytes: prepared.payload_bytes,
                content_signature: prepared.content_signature,
            },
        );

        Ok(RegisterNativeTableResponse {
            protocol_version: EXECUTION_PROTOCOL_VERSION,
            table_id: prepared.table_id,
            fingerprint: prepared.fingerprint,
            row_count: prepared.row_count,
            column_count: prepared.columns.len(),
            payload_bytes: prepared.payload_bytes,
            reused: false,
            replaced: previous.is_some(),
            duration_ms: elapsed_ms(started),
        })
    }

    fn query(
        &mut self,
        request: QueryNativeTableRequest,
    ) -> NativeResult<QueryNativeTableResponse> {
        let started = Instant::now();
        validate_protocol(request.protocol_version)?;
        validate_stable_id(&request.table_id, "tableId")?;
        validate_fingerprint(&request.fingerprint)?;
        if request.limit == 0 || request.limit > MAX_EXECUTION_PAGE_SIZE {
            return Err(NativeExecutionError::new(
                "invalid_limit",
                format!("limit must be from 1 to {MAX_EXECUTION_PAGE_SIZE}."),
            ));
        }
        if request.offset > MAX_EXECUTION_OFFSET {
            return Err(NativeExecutionError::new(
                "invalid_offset",
                format!("offset must not exceed {MAX_EXECUTION_OFFSET}."),
            ));
        }
        if request.search.chars().count() > MAX_EXECUTION_SEARCH_LENGTH {
            return Err(NativeExecutionError::new(
                "search_limit",
                format!("search must not exceed {MAX_EXECUTION_SEARCH_LENGTH} characters."),
            ));
        }

        let registered = self.tables.get(&request.table_id).cloned().ok_or_else(|| {
            NativeExecutionError::new(
                "native_table_not_found",
                format!("Native table {} is not registered.", request.table_id),
            )
        })?;
        if registered.fingerprint != request.fingerprint {
            return Err(NativeExecutionError::new(
                "fingerprint_mismatch",
                "The requested fingerprint does not match the registered table.",
            ));
        }

        let sort_sql = if let Some(sort) = &request.sort {
            if sort.column == INTERNAL_ROW_KEY_COLUMN {
                return Err(NativeExecutionError::new(
                    "unknown_sort_column",
                    "The internal row key is not available for user sorting.",
                ));
            }
            let column_index = registered
                .columns
                .iter()
                .position(|column| column.name == sort.column)
                .ok_or_else(|| {
                    NativeExecutionError::new(
                        "unknown_sort_column",
                        format!("Sort column {:?} is not registered.", sort.column),
                    )
                })?;
            let direction = match sort.direction.to_ascii_lowercase().as_str() {
                "asc" => "ASC",
                "desc" => "DESC",
                _ => {
                    return Err(NativeExecutionError::new(
                        "invalid_sort_direction",
                        "sort.direction must be asc or desc.",
                    ))
                }
            };
            let expression =
                sort_expression(column_index, &registered.columns[column_index].data_type);
            format!("{expression} {direction} NULLS LAST, t._flowbook_order ASC")
        } else {
            "t._flowbook_order ASC".to_string()
        };

        let search_conditions = registered
            .columns
            .iter()
            .enumerate()
            .filter(|(_, column)| column.name.as_str() != INTERNAL_ROW_KEY_COLUMN)
            .map(|(index, _)| {
                format!(
                    "contains(lower(coalesce(json_extract_string(\
                     t._flowbook_row_json, '$[{index}]'), '')), q.needle)"
                )
            })
            .collect::<Vec<_>>()
            .join(" OR ");
        let where_sql = if search_conditions.is_empty() {
            "WHERE q.needle = ''".to_string()
        } else {
            format!("WHERE q.needle = '' OR ({search_conditions})")
        };
        let needle = request.search.trim().to_lowercase();
        let connection = self.connection()?;

        let count_sql = format!(
            "WITH q(needle) AS (SELECT ?) \
             SELECT COUNT(*) \
             FROM {} t CROSS JOIN q {where_sql}",
            registered.physical_name
        );
        let total_rows: i64 = connection
            .query_row(&count_sql, params![needle], |row| row.get(0))
            .map_err(|error| {
                NativeExecutionError::new(
                    "native_count_failed",
                    format!("Unable to count the native page result: {error}"),
                )
            })?;

        let page_sql = format!(
            "WITH q(needle) AS (SELECT ?) \
             SELECT t._flowbook_row_json \
             FROM {} t CROSS JOIN q {where_sql} \
             ORDER BY {sort_sql} \
             LIMIT {} OFFSET {}",
            registered.physical_name, request.limit, request.offset
        );
        let mut statement = connection.prepare(&page_sql).map_err(|error| {
            NativeExecutionError::new(
                "native_page_prepare_failed",
                format!("Unable to prepare the native page query: {error}"),
            )
        })?;
        let mapped = statement
            .query_map(params![request.search.trim().to_lowercase()], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|error| {
                NativeExecutionError::new(
                    "native_page_query_failed",
                    format!("Unable to execute the native page query: {error}"),
                )
            })?;

        let mut rows = Vec::new();
        for item in mapped {
            let row_json = item.map_err(|error| {
                NativeExecutionError::new(
                    "native_page_read_failed",
                    format!("Unable to read a native page row: {error}"),
                )
            })?;
            let values = serde_json::from_str::<Vec<JsonValue>>(&row_json).map_err(|error| {
                NativeExecutionError::new(
                    "native_page_decode_failed",
                    format!("Unable to decode a registered native row: {error}"),
                )
            })?;
            if values.len() != registered.columns.len() {
                return Err(NativeExecutionError::new(
                    "native_row_shape_mismatch",
                    "A registered native row no longer matches its column contract.",
                ));
            }
            rows.push(values);
        }

        Ok(QueryNativeTableResponse {
            protocol_version: EXECUTION_PROTOCOL_VERSION,
            table_id: request.table_id,
            fingerprint: request.fingerprint,
            columns: registered.columns,
            offset: request.offset,
            limit: request.limit,
            total_rows: total_rows as usize,
            rows,
            duration_ms: elapsed_ms(started),
        })
    }

    fn release(
        &mut self,
        request: ReleaseNativeTableRequest,
    ) -> NativeResult<ReleaseNativeTableResponse> {
        validate_protocol(request.protocol_version)?;
        validate_stable_id(&request.table_id, "tableId")?;
        validate_fingerprint(&request.fingerprint)?;

        let Some(registered) = self.tables.get(&request.table_id).cloned() else {
            return Ok(ReleaseNativeTableResponse {
                protocol_version: EXECUTION_PROTOCOL_VERSION,
                table_id: request.table_id,
                fingerprint: request.fingerprint,
                released: false,
            });
        };
        if registered.fingerprint != request.fingerprint {
            return Err(NativeExecutionError::new(
                "fingerprint_mismatch",
                "The release fingerprint does not match the registered table.",
            ));
        }

        self.connection()?
            .execute_batch(&format!("DROP TABLE {}", registered.physical_name))
            .map_err(|error| {
                NativeExecutionError::new(
                    "native_release_failed",
                    format!("Unable to release the native table: {error}"),
                )
            })?;
        self.tables.remove(&request.table_id);

        Ok(ReleaseNativeTableResponse {
            protocol_version: EXECUTION_PROTOCOL_VERSION,
            table_id: request.table_id,
            fingerprint: request.fingerprint,
            released: true,
        })
    }

    fn status(&self) -> NativeExecutionStatusResponse {
        let mut tables = self
            .tables
            .iter()
            .map(|(table_id, table)| NativeRegisteredTableStatus {
                table_id: table_id.clone(),
                fingerprint: table.fingerprint.clone(),
                row_count: table.row_count,
                column_count: table.columns.len(),
                payload_bytes: table.payload_bytes,
            })
            .collect::<Vec<_>>();
        tables.sort_by(|left, right| left.table_id.cmp(&right.table_id));
        NativeExecutionStatusResponse {
            protocol_version: EXECUTION_PROTOCOL_VERSION,
            table_count: tables.len(),
            tables,
        }
    }

    fn connection(&mut self) -> NativeResult<&mut Connection> {
        if self.connection.is_none() {
            self.connection = Some(Connection::open_in_memory().map_err(|error| {
                NativeExecutionError::new(
                    "native_connection_failed",
                    format!("Unable to initialize the native execution registry: {error}"),
                )
            })?);
        }
        self.connection.as_mut().ok_or_else(|| {
            NativeExecutionError::new(
                "native_connection_failed",
                "The native execution registry is unavailable.",
            )
        })
    }

    fn allocate_physical_name(&mut self) -> String {
        self.next_physical_id = self.next_physical_id.saturating_add(1);
        format!("flowbook_native_{:016x}", self.next_physical_id)
    }
}

#[tauri::command]
pub(crate) fn register_native_table(
    state: State<'_, NativeExecutionState>,
    request: RegisterNativeTableRequest,
) -> NativeResult<RegisterNativeTableResponse> {
    let mut registry = state.registry.lock().map_err(|_| {
        NativeExecutionError::new(
            "native_registry_poisoned",
            "The native execution registry lock is unavailable.",
        )
    })?;
    registry.register(request)
}

#[tauri::command]
pub(crate) fn query_native_table(
    state: State<'_, NativeExecutionState>,
    request: QueryNativeTableRequest,
) -> NativeResult<QueryNativeTableResponse> {
    let mut registry = state.registry.lock().map_err(|_| {
        NativeExecutionError::new(
            "native_registry_poisoned",
            "The native execution registry lock is unavailable.",
        )
    })?;
    registry.query(request)
}

#[tauri::command]
pub(crate) fn release_native_table(
    state: State<'_, NativeExecutionState>,
    request: ReleaseNativeTableRequest,
) -> NativeResult<ReleaseNativeTableResponse> {
    let mut registry = state.registry.lock().map_err(|_| {
        NativeExecutionError::new(
            "native_registry_poisoned",
            "The native execution registry lock is unavailable.",
        )
    })?;
    registry.release(request)
}

#[tauri::command]
pub(crate) fn native_execution_status(
    state: State<'_, NativeExecutionState>,
) -> NativeResult<NativeExecutionStatusResponse> {
    let registry = state.registry.lock().map_err(|_| {
        NativeExecutionError::new(
            "native_registry_poisoned",
            "The native execution registry lock is unavailable.",
        )
    })?;
    Ok(registry.status())
}

fn prepare_registration(request: RegisterNativeTableRequest) -> NativeResult<PreparedRegistration> {
    validate_protocol(request.protocol_version)?;
    validate_stable_id(&request.table_id, "tableId")?;
    validate_fingerprint(&request.fingerprint)?;
    if request.columns.is_empty() || request.columns.len() > MAX_NATIVE_COLUMNS {
        return Err(NativeExecutionError::new(
            "invalid_column_count",
            format!("A registration must contain 1 to {MAX_NATIVE_COLUMNS} columns."),
        ));
    }
    if request.rows.len() > MAX_NATIVE_ROWS {
        return Err(NativeExecutionError::new(
            "native_row_limit",
            format!("A registration must not exceed {MAX_NATIVE_ROWS} rows."),
        ));
    }
    let cell_count = request
        .rows
        .len()
        .checked_mul(request.columns.len())
        .ok_or_else(|| NativeExecutionError::new("native_cell_limit", "Cell count overflow."))?;
    if cell_count > MAX_NATIVE_CELLS {
        return Err(NativeExecutionError::new(
            "native_cell_limit",
            format!("A registration must not exceed {MAX_NATIVE_CELLS} cells."),
        ));
    }

    let mut names = HashSet::new();
    for (index, column) in request.columns.iter().enumerate() {
        validate_column_name(&column.name, index)?;
        if !names.insert(column.name.clone()) {
            return Err(NativeExecutionError::new(
                "duplicate_column",
                format!("Duplicate column {:?}.", column.name),
            ));
        }
    }

    let mut payload_bytes = 0usize;
    let mut row_json = Vec::with_capacity(request.rows.len());
    for (row_index, row) in request.rows.iter().enumerate() {
        if row.len() != request.columns.len() {
            return Err(NativeExecutionError::new(
                "invalid_row_shape",
                format!(
                    "Row {} contains {} values; {} were required.",
                    row_index + 1,
                    row.len(),
                    request.columns.len()
                ),
            ));
        }
        for (column_index, value) in row.iter().enumerate() {
            validate_cell(
                value,
                &request.columns[column_index],
                row_index,
                column_index,
            )?;
        }
        let encoded = serde_json::to_string(row).map_err(|error| {
            NativeExecutionError::new(
                "native_row_encode_failed",
                format!("Unable to encode row {}: {error}", row_index + 1),
            )
        })?;
        payload_bytes = payload_bytes.checked_add(encoded.len()).ok_or_else(|| {
            NativeExecutionError::new("native_payload_limit", "Payload size overflow.")
        })?;
        if payload_bytes > MAX_NATIVE_PAYLOAD_BYTES {
            return Err(NativeExecutionError::new(
                "native_payload_limit",
                format!("A registration must not exceed {MAX_NATIVE_PAYLOAD_BYTES} encoded bytes."),
            ));
        }
        row_json.push(encoded);
    }

    let content_signature = registration_signature(&request.columns, &row_json);
    Ok(PreparedRegistration {
        table_id: request.table_id,
        fingerprint: request.fingerprint.to_ascii_lowercase(),
        columns: request.columns,
        row_count: row_json.len(),
        payload_bytes,
        row_json,
        content_signature,
    })
}

fn validate_protocol(protocol_version: u32) -> NativeResult<()> {
    if protocol_version != EXECUTION_PROTOCOL_VERSION {
        return Err(NativeExecutionError::new(
            "unsupported_execution_protocol",
            format!(
                "Protocol {protocol_version} is unsupported; expected {EXECUTION_PROTOCOL_VERSION}."
            ),
        ));
    }
    Ok(())
}

fn validate_stable_id(value: &str, path: &str) -> NativeResult<()> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value.chars().enumerate().all(|(index, character)| {
            character.is_ascii_alphanumeric()
                || (index > 0 && matches!(character, '.' | '_' | ':' | '-'))
        });
    if !valid {
        return Err(NativeExecutionError::new(
            "invalid_stable_id",
            format!("{path} must be a safe stable identifier."),
        ));
    }
    Ok(())
}

fn validate_fingerprint(value: &str) -> NativeResult<()> {
    if value.len() < 16
        || value.len() > 128
        || !value.chars().all(|character| character.is_ascii_hexdigit())
    {
        return Err(NativeExecutionError::new(
            "invalid_fingerprint",
            "fingerprint must contain 16 to 128 hexadecimal characters.",
        ));
    }
    Ok(())
}

fn validate_column_name(value: &str, index: usize) -> NativeResult<()> {
    if value.is_empty() || value.chars().count() > 512 || value.chars().any(char::is_control) {
        return Err(NativeExecutionError::new(
            "invalid_column_name",
            format!(
                "Column {} must contain 1 to 512 printable characters.",
                index + 1
            ),
        ));
    }
    Ok(())
}

fn validate_cell(
    value: &JsonValue,
    column: &NativeColumnDescriptor,
    row_index: usize,
    column_index: usize,
) -> NativeResult<()> {
    if value.is_null() {
        return Ok(());
    }
    let valid = match column.data_type {
        NativeColumnType::Text => value.is_string(),
        NativeColumnType::Number => value.as_f64().is_some(),
        NativeColumnType::Boolean => value.is_boolean(),
        NativeColumnType::Date => value.as_str().is_some_and(is_valid_iso_date),
    };
    if !valid {
        return Err(NativeExecutionError::new(
            "invalid_cell_type",
            format!(
                "Row {}, column {} ({:?}) does not match {:?}.",
                row_index + 1,
                column_index + 1,
                column.name,
                column.data_type
            ),
        ));
    }
    Ok(())
}

fn is_valid_iso_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    if bytes
        .iter()
        .enumerate()
        .any(|(index, byte)| !matches!(index, 4 | 7) && !byte.is_ascii_digit())
    {
        return false;
    }
    let year = value[0..4].parse::<u32>().ok();
    let month = value[5..7].parse::<u32>().ok();
    let day = value[8..10].parse::<u32>().ok();
    let (Some(year), Some(month), Some(day)) = (year, month, day) else {
        return false;
    };
    if year == 0 || !(1..=12).contains(&month) || day == 0 {
        return false;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let maximum = match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    day <= maximum
}

fn registration_signature(columns: &[NativeColumnDescriptor], rows: &[String]) -> u64 {
    let mut hasher = DefaultHasher::new();
    columns.hash(&mut hasher);
    rows.hash(&mut hasher);
    hasher.finish()
}

fn sort_expression(index: usize, data_type: &NativeColumnType) -> String {
    let extracted = format!("json_extract_string(t._flowbook_row_json, '$[{index}]')");
    match data_type {
        NativeColumnType::Number => format!("try_cast({extracted} AS DOUBLE)"),
        NativeColumnType::Boolean => format!("try_cast({extracted} AS BOOLEAN)"),
        NativeColumnType::Text | NativeColumnType::Date => extracted,
    }
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis().try_into().unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn columns() -> Vec<NativeColumnDescriptor> {
        vec![
            NativeColumnDescriptor {
                name: "id".into(),
                data_type: NativeColumnType::Text,
            },
            NativeColumnDescriptor {
                name: "amount".into(),
                data_type: NativeColumnType::Number,
            },
            NativeColumnDescriptor {
                name: "approved".into(),
                data_type: NativeColumnType::Boolean,
            },
            NativeColumnDescriptor {
                name: "invoice_date".into(),
                data_type: NativeColumnType::Date,
            },
        ]
    }

    fn registration(fingerprint: &str) -> RegisterNativeTableRequest {
        RegisterNativeTableRequest {
            protocol_version: 1,
            table_id: "project:query".into(),
            fingerprint: fingerprint.into(),
            columns: columns(),
            rows: vec![
                vec![
                    json!("A"),
                    JsonValue::Null,
                    json!(false),
                    json!("2026-01-02"),
                ],
                vec![json!("B"), json!(20), json!(true), json!("2026-01-03")],
                vec![json!("C"), json!(20), json!(false), json!("2026-01-04")],
            ],
        }
    }

    fn query(search: &str, sort: Option<NativeSortRequest>) -> QueryNativeTableRequest {
        QueryNativeTableRequest {
            protocol_version: 1,
            table_id: "project:query".into(),
            fingerprint: "a".repeat(64),
            offset: 0,
            limit: 100,
            search: search.into(),
            sort,
        }
    }

    #[test]
    fn registration_reuses_identical_content_and_exposes_status() {
        let mut registry = NativeExecutionRegistry::default();
        let first = registry.register(registration(&"a".repeat(64))).unwrap();
        let second = registry.register(registration(&"a".repeat(64))).unwrap();
        assert!(!first.reused);
        assert!(second.reused);
        assert_eq!(registry.status().table_count, 1);
        assert_eq!(registry.status().tables[0].row_count, 3);
    }

    #[test]
    fn same_fingerprint_with_different_content_fails_closed() {
        let mut registry = NativeExecutionRegistry::default();
        registry.register(registration(&"a".repeat(64))).unwrap();
        let mut changed = registration(&"a".repeat(64));
        changed.rows[0][0] = json!("changed");
        let error = registry.register(changed).unwrap_err();
        assert_eq!(error.code, "fingerprint_contract_mismatch");
    }

    #[test]
    fn changed_fingerprint_atomically_replaces_the_table() {
        let mut registry = NativeExecutionRegistry::default();
        registry.register(registration(&"a".repeat(64))).unwrap();
        let mut changed = registration(&"b".repeat(64));
        changed.rows = vec![vec![
            json!("replacement"),
            json!(5),
            json!(true),
            json!("2026-02-01"),
        ]];
        let response = registry.register(changed).unwrap();
        assert!(response.replaced);
        assert_eq!(response.row_count, 1);
        assert_eq!(registry.status().table_count, 1);
    }

    #[test]
    fn paging_search_and_stable_nulls_last_sort_are_bounded() {
        let mut registry = NativeExecutionRegistry::default();
        registry.register(registration(&"a".repeat(64))).unwrap();
        let sorted = registry
            .query(query(
                "",
                Some(NativeSortRequest {
                    column: "amount".into(),
                    direction: "desc".into(),
                }),
            ))
            .unwrap();
        assert_eq!(sorted.rows[0][0], json!("B"));
        assert_eq!(sorted.rows[1][0], json!("C"));
        assert_eq!(sorted.rows[2][0], json!("A"));

        let searched = registry.query(query("c", None)).unwrap();
        assert_eq!(searched.total_rows, 1);
        assert_eq!(searched.rows[0][0], json!("C"));
    }

    #[test]
    fn internal_row_key_is_returned_but_not_searchable_or_sortable() {
        let mut registry = NativeExecutionRegistry::default();
        let mut keyed = registration(&"a".repeat(64));
        keyed.columns.push(NativeColumnDescriptor {
            name: INTERNAL_ROW_KEY_COLUMN.into(),
            data_type: NativeColumnType::Text,
        });
        for (index, row) in keyed.rows.iter_mut().enumerate() {
            row.push(json!(format!("private-key-{}", index + 1)));
        }
        registry.register(keyed).unwrap();

        let page = registry.query(query("", None)).unwrap();
        assert_eq!(page.columns[4].name, INTERNAL_ROW_KEY_COLUMN);
        assert_eq!(page.rows[0][4], json!("private-key-1"));

        let searched = registry.query(query("private-key-1", None)).unwrap();
        assert_eq!(searched.total_rows, 0);
        assert!(searched.rows.is_empty());

        let row_key_sort = query(
            "",
            Some(NativeSortRequest {
                column: INTERNAL_ROW_KEY_COLUMN.into(),
                direction: "asc".into(),
            }),
        );
        assert_eq!(
            registry.query(row_key_sort).unwrap_err().code,
            "unknown_sort_column"
        );
    }

    #[test]
    fn fingerprint_mismatch_fails_query_and_release() {
        let mut registry = NativeExecutionRegistry::default();
        registry.register(registration(&"a".repeat(64))).unwrap();
        let mut wrong_query = query("", None);
        wrong_query.fingerprint = "b".repeat(64);
        assert_eq!(
            registry.query(wrong_query).unwrap_err().code,
            "fingerprint_mismatch"
        );
        assert_eq!(
            registry
                .release(ReleaseNativeTableRequest {
                    protocol_version: 1,
                    table_id: "project:query".into(),
                    fingerprint: "b".repeat(64),
                })
                .unwrap_err()
                .code,
            "fingerprint_mismatch"
        );
    }

    #[test]
    fn release_removes_only_the_expected_registration() {
        let mut registry = NativeExecutionRegistry::default();
        registry.register(registration(&"a".repeat(64))).unwrap();
        let response = registry
            .release(ReleaseNativeTableRequest {
                protocol_version: 1,
                table_id: "project:query".into(),
                fingerprint: "a".repeat(64),
            })
            .unwrap();
        assert!(response.released);
        assert_eq!(registry.status().table_count, 0);
    }

    #[test]
    fn invalid_dates_and_row_shapes_fail_before_duckdb_mutation() {
        let mut registry = NativeExecutionRegistry::default();
        let mut invalid_date = registration(&"a".repeat(64));
        invalid_date.rows[0][3] = json!("2026-02-30");
        assert_eq!(
            registry.register(invalid_date).unwrap_err().code,
            "invalid_cell_type"
        );
        let mut invalid_shape = registration(&"b".repeat(64));
        invalid_shape.rows[0].pop();
        assert_eq!(
            registry.register(invalid_shape).unwrap_err().code,
            "invalid_row_shape"
        );
        assert_eq!(registry.status().table_count, 0);
    }

    #[test]
    fn unsafe_ids_limits_and_unknown_sort_columns_fail_closed() {
        let mut registry = NativeExecutionRegistry::default();
        let mut unsafe_registration = registration(&"a".repeat(64));
        unsafe_registration.table_id = "unsafe id".into();
        assert_eq!(
            registry.register(unsafe_registration).unwrap_err().code,
            "invalid_stable_id"
        );
        registry.register(registration(&"a".repeat(64))).unwrap();
        let mut oversized = query("", None);
        oversized.limit = MAX_EXECUTION_PAGE_SIZE + 1;
        assert_eq!(registry.query(oversized).unwrap_err().code, "invalid_limit");
        let unknown_sort = query(
            "",
            Some(NativeSortRequest {
                column: "missing".into(),
                direction: "asc".into(),
            }),
        );
        assert_eq!(
            registry.query(unknown_sort).unwrap_err().code,
            "unknown_sort_column"
        );
    }
}
