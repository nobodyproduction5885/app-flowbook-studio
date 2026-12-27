use super::*;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use tauri::{AppHandle, State};

pub(crate) const NATIVE_FLOW_PLAN_VERSION: u32 = 1;
pub(crate) const MAX_NATIVE_FLOW_STEPS: usize = 32;
pub(crate) const MAX_NATIVE_FLOW_PLAN_BYTES: usize = 64 * 1024;
const MAX_NATIVE_FLOW_TEXT_ARGUMENT: usize = 4 * 1024;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum NativeFlowStep {
    Select {
        columns: Vec<String>,
    },
    Remove {
        columns: Vec<String>,
    },
    Rename {
        from: String,
        to: String,
    },
    Trim {
        columns: Vec<String>,
    },
    Upper {
        columns: Vec<String>,
    },
    Lower {
        columns: Vec<String>,
    },
    Replace {
        column: String,
        search: String,
        replacement: String,
    },
    Limit {
        count: usize,
    },
    Distinct {
        columns: Vec<String>,
    },
    Key {
        columns: Vec<String>,
    },
    ValidateNotNull {
        column: String,
    },
    ValidateUnique {
        columns: Vec<String>,
    },
    RemoveBlankRows,
    RemoveRepeatedHeaders,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ExecuteDurableNativeFlowPlanRequest {
    pub(crate) protocol_version: u32,
    pub(crate) plan_version: u32,
    pub(crate) snapshot_handle: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) steps: Vec<NativeFlowStep>,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeFlowValidationResult {
    pub(crate) step_index: usize,
    pub(crate) validation_type: String,
    pub(crate) columns: Vec<String>,
    pub(crate) failures: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExecuteDurableNativeFlowPlanResponse {
    pub(crate) protocol_version: u32,
    pub(crate) plan_version: u32,
    pub(crate) snapshot_handle: String,
    pub(crate) artifact_fingerprint: String,
    pub(crate) plan_fingerprint: String,
    pub(crate) step_count: usize,
    pub(crate) input_row_count: usize,
    pub(crate) input_column_count: usize,
    pub(crate) output_row_count: usize,
    pub(crate) output_column_count: usize,
    pub(crate) columns: Vec<DurableColumnDescriptor>,
    pub(crate) key_columns: Vec<String>,
    pub(crate) validations: Vec<NativeFlowValidationResult>,
    pub(crate) offset: usize,
    pub(crate) limit: usize,
    pub(crate) rows: Vec<Vec<JsonValue>>,
    pub(crate) duration_ms: u64,
}

#[derive(Debug, Clone, Copy)]
enum ValidationKind {
    NotNull,
    Unique,
}

#[derive(Debug, Clone)]
struct ValidationSpec {
    step_index: usize,
    kind: ValidationKind,
    columns: Vec<String>,
    stage: String,
}

#[derive(Debug)]
struct CompiledFlowPlan {
    ctes: Vec<String>,
    final_stage: String,
    columns: Vec<String>,
    key_columns: Vec<String>,
    validations: Vec<ValidationSpec>,
}

#[tauri::command]
pub(crate) fn execute_durable_native_flow_plan(
    app: AppHandle,
    state: State<'_, NativeDurableCatalogState>,
    request: ExecuteDurableNativeFlowPlanRequest,
) -> DurableResult<ExecuteDurableNativeFlowPlanResponse> {
    let mut registry = state.registry.lock().map_err(|_| {
        DurableCatalogError::new(
            "durable_catalog_registry_poisoned",
            "The durable snapshot catalog lock is unavailable.",
        )
    })?;
    registry.ensure_initialized(&app)?;
    registry.execute_flow_plan(request)
}

impl NativeDurableCatalogRegistry {
    pub(super) fn execute_flow_plan(
        &mut self,
        request: ExecuteDurableNativeFlowPlanRequest,
    ) -> DurableResult<ExecuteDurableNativeFlowPlanResponse> {
        let started = Instant::now();
        validate_protocol(request.protocol_version)?;
        if request.plan_version != NATIVE_FLOW_PLAN_VERSION {
            return Err(DurableCatalogError::new(
                "unsupported_native_flow_plan_version",
                format!(
                    "Native Flow plan version {} is unsupported; expected {}.",
                    request.plan_version, NATIVE_FLOW_PLAN_VERSION
                ),
            ));
        }
        validate_stable_id(&request.snapshot_handle, "snapshotHandle")?;
        validate_fingerprint(&request.artifact_fingerprint, "artifactFingerprint")?;
        validate_page_request(request.offset, request.limit, "")?;
        validate_plan_bounds(&request.steps)?;

        let snapshot = self
            .snapshots
            .get(&request.snapshot_handle)
            .cloned()
            .ok_or_else(|| {
                DurableCatalogError::new(
                    "durable_snapshot_not_found",
                    "The durable snapshot is not available in this catalog.",
                )
            })?;
        if snapshot.artifact_fingerprint != request.artifact_fingerprint.to_ascii_lowercase() {
            return Err(DurableCatalogError::new(
                "durable_snapshot_fingerprint_mismatch",
                "The requested durable snapshot fingerprint does not match the catalog.",
            ));
        }

        let input_row_count = snapshot.row_count;
        let input_column_count = snapshot.columns.len();
        let response_snapshot_handle = snapshot.snapshot_handle.clone();
        let response_artifact_fingerprint = snapshot.artifact_fingerprint.clone();
        let plan_fingerprint = plan_fingerprint(&request.steps)?;
        let compiled = compile_plan(&snapshot, &request.steps)?;
        let with_clause = compiled.ctes.join(", ");
        let count_sql = format!(
            "WITH {with_clause} SELECT COUNT(*) FROM {}",
            compiled.final_stage
        );
        let output_row_count: i64 = self
            .connection()?
            .query_row(&count_sql, [], |row| row.get(0))
            .map_err(|_| {
                DurableCatalogError::new(
                    "native_flow_count_failed",
                    "Unable to count the native Flow result.",
                )
            })?;
        if output_row_count < 0 || output_row_count as usize > input_row_count {
            return Err(DurableCatalogError::new(
                "native_flow_count_invalid",
                "The native Flow result returned an invalid row count.",
            ));
        }
        let output_row_count = output_row_count as usize;

        let validations = self.execute_validations(&with_clause, &compiled.validations)?;
        let select_list = compiled
            .columns
            .iter()
            .map(|column| quote_sql_identifier(column))
            .collect::<Vec<_>>()
            .join(", ");
        let page_sql = format!(
            "WITH {with_clause} SELECT {select_list} FROM {} \
             ORDER BY {INTERNAL_ORDER_COLUMN} ASC LIMIT {} OFFSET {}",
            compiled.final_stage, request.limit, request.offset
        );
        let column_count = compiled.columns.len();
        let mut statement = self.connection()?.prepare(&page_sql).map_err(|_| {
            DurableCatalogError::new(
                "native_flow_page_prepare_failed",
                "Unable to prepare the native Flow page query.",
            )
        })?;
        let mapped = statement
            .query_map([], move |row| {
                let mut values = Vec::with_capacity(column_count);
                for index in 0..column_count {
                    let value: Option<String> = row.get(index)?;
                    values.push(value.map(JsonValue::String).unwrap_or(JsonValue::Null));
                }
                Ok(values)
            })
            .map_err(|_| {
                DurableCatalogError::new(
                    "native_flow_page_query_failed",
                    "Unable to execute the native Flow page query.",
                )
            })?;
        let mut rows = Vec::new();
        for item in mapped {
            rows.push(item.map_err(|_| {
                DurableCatalogError::new(
                    "native_flow_page_read_failed",
                    "Unable to read a native Flow page row.",
                )
            })?);
        }

        let output_columns = compiled
            .columns
            .iter()
            .map(|name| DurableColumnDescriptor {
                name: name.clone(),
                data_type: DurableColumnType::Text,
            })
            .collect::<Vec<_>>();

        Ok(ExecuteDurableNativeFlowPlanResponse {
            protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
            plan_version: NATIVE_FLOW_PLAN_VERSION,
            snapshot_handle: response_snapshot_handle,
            artifact_fingerprint: response_artifact_fingerprint,
            plan_fingerprint,
            step_count: request.steps.len(),
            input_row_count,
            input_column_count,
            output_row_count,
            output_column_count: output_columns.len(),
            columns: output_columns,
            key_columns: compiled.key_columns,
            validations,
            offset: request.offset,
            limit: request.limit,
            rows,
            duration_ms: elapsed_ms(started),
        })
    }

    fn execute_validations(
        &mut self,
        with_clause: &str,
        specs: &[ValidationSpec],
    ) -> DurableResult<Vec<NativeFlowValidationResult>> {
        let mut results = Vec::with_capacity(specs.len());
        for spec in specs {
            let failures = match spec.kind {
                ValidationKind::NotNull => {
                    let column = quote_sql_identifier(&spec.columns[0]);
                    let sql = format!(
                        "WITH {with_clause} SELECT COUNT(*) FROM {} \
                         WHERE {column} IS NULL OR {column} = ''",
                        spec.stage
                    );
                    query_nonnegative_count(
                        self.connection()?,
                        &sql,
                        "native_flow_validation_failed",
                        "Unable to evaluate native Flow not-null validation.",
                    )?
                }
                ValidationKind::Unique => {
                    let grouped = spec
                        .columns
                        .iter()
                        .map(|column| quote_sql_identifier(column))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let sql = format!(
                        "WITH {with_clause} SELECT CAST(COALESCE(SUM(duplicate_count), 0) AS BIGINT) \
                         FROM (SELECT COUNT(*) AS duplicate_count FROM {} \
                         GROUP BY {grouped} HAVING COUNT(*) > 1)",
                        spec.stage
                    );
                    query_nonnegative_count(
                        self.connection()?,
                        &sql,
                        "native_flow_validation_failed",
                        "Unable to evaluate native Flow uniqueness validation.",
                    )?
                }
            };
            results.push(NativeFlowValidationResult {
                step_index: spec.step_index,
                validation_type: match spec.kind {
                    ValidationKind::NotNull => "not_null".to_string(),
                    ValidationKind::Unique => "unique".to_string(),
                },
                columns: spec.columns.clone(),
                failures,
            });
        }
        Ok(results)
    }
}

fn compile_plan(
    snapshot: &DurableSnapshotEntry,
    steps: &[NativeFlowStep],
) -> DurableResult<CompiledFlowPlan> {
    let parquet_literal = quote_sql_literal(&snapshot.parquet_path)?;
    let mut ctes = vec![format!(
        "flow_0 AS (SELECT * FROM read_parquet({parquet_literal}))"
    )];
    let mut current_stage = "flow_0".to_string();
    let mut stage_index = 0usize;
    let mut columns = snapshot
        .columns
        .iter()
        .map(|column| column.name.clone())
        .collect::<Vec<_>>();
    let mut key_columns = Vec::new();
    let mut validations = Vec::new();

    for (zero_index, step) in steps.iter().enumerate() {
        let step_index = zero_index + 1;
        match step {
            NativeFlowStep::Select { columns: requested } => {
                let selected = require_columns(requested, &columns, false, step_index)?;
                let projection = projection(&selected);
                push_stage(&mut ctes, &mut current_stage, &mut stage_index, |stage| {
                    format!("SELECT {projection} FROM {stage}")
                });
                columns = selected;
            }
            NativeFlowStep::Remove { columns: requested } => {
                let removed = require_columns(requested, &columns, true, step_index)?;
                let removed = removed.into_iter().collect::<HashSet<_>>();
                let next_columns = columns
                    .iter()
                    .filter(|column| !removed.contains(*column))
                    .cloned()
                    .collect::<Vec<_>>();
                if next_columns.is_empty() {
                    return Err(DurableCatalogError::new(
                        "native_flow_empty_schema",
                        format!("Native Flow step {step_index} would remove every visible column."),
                    ));
                }
                if next_columns != columns {
                    let projection = projection(&next_columns);
                    push_stage(&mut ctes, &mut current_stage, &mut stage_index, |stage| {
                        format!("SELECT {projection} FROM {stage}")
                    });
                    columns = next_columns;
                }
            }
            NativeFlowStep::Rename { from, to } => {
                require_column(from, &columns, step_index)?;
                validate_column_name(to, 0)?;
                if from != to && columns.iter().any(|column| column == to) {
                    return Err(DurableCatalogError::new(
                        "native_flow_rename_collision",
                        format!("Native Flow step {step_index} would create a duplicate column."),
                    ));
                }
                let projection = columns
                    .iter()
                    .map(|column| {
                        if column == from {
                            format!(
                                "{} AS {}",
                                quote_sql_identifier(column),
                                quote_sql_identifier(to)
                            )
                        } else {
                            quote_sql_identifier(column)
                        }
                    })
                    .chain(std::iter::once(INTERNAL_ORDER_COLUMN.to_string()))
                    .collect::<Vec<_>>()
                    .join(", ");
                push_stage(&mut ctes, &mut current_stage, &mut stage_index, |stage| {
                    format!("SELECT {projection} FROM {stage}")
                });
                columns = columns
                    .into_iter()
                    .map(|column| {
                        if column.as_str() == from {
                            to.clone()
                        } else {
                            column
                        }
                    })
                    .collect();
            }
            NativeFlowStep::Trim { columns: requested }
            | NativeFlowStep::Upper { columns: requested }
            | NativeFlowStep::Lower { columns: requested } => {
                let selected = require_columns(requested, &columns, false, step_index)?;
                let selected = selected.into_iter().collect::<HashSet<_>>();
                let function = match step {
                    NativeFlowStep::Trim { .. } => "trim",
                    NativeFlowStep::Upper { .. } => "upper",
                    NativeFlowStep::Lower { .. } => "lower",
                    _ => unreachable!(),
                };
                let projection = columns
                    .iter()
                    .map(|column| {
                        let quoted = quote_sql_identifier(column);
                        if selected.contains(column) {
                            format!(
                                "CASE WHEN {quoted} IS NULL THEN NULL ELSE {function}({quoted}) END AS {quoted}"
                            )
                        } else {
                            quoted
                        }
                    })
                    .chain(std::iter::once(INTERNAL_ORDER_COLUMN.to_string()))
                    .collect::<Vec<_>>()
                    .join(", ");
                push_stage(&mut ctes, &mut current_stage, &mut stage_index, |stage| {
                    format!("SELECT {projection} FROM {stage}")
                });
            }
            NativeFlowStep::Replace {
                column,
                search,
                replacement,
            } => {
                require_column(column, &columns, step_index)?;
                if search.is_empty() {
                    return Err(DurableCatalogError::new(
                        "native_flow_replace_search_empty",
                        "Native Flow replace requires a non-empty search value.",
                    ));
                }
                let search = quote_text_literal(search, "replace.search")?;
                let replacement = quote_text_literal(replacement, "replace.replacement")?;
                let projection = columns
                    .iter()
                    .map(|name| {
                        let quoted = quote_sql_identifier(name);
                        if name == column {
                            format!("replace({quoted}, {search}, {replacement}) AS {quoted}")
                        } else {
                            quoted
                        }
                    })
                    .chain(std::iter::once(INTERNAL_ORDER_COLUMN.to_string()))
                    .collect::<Vec<_>>()
                    .join(", ");
                push_stage(&mut ctes, &mut current_stage, &mut stage_index, |stage| {
                    format!("SELECT {projection} FROM {stage}")
                });
            }
            NativeFlowStep::Limit { count } => {
                if *count > MAX_DURABLE_SOURCE_ROWS {
                    return Err(DurableCatalogError::new(
                        "native_flow_limit_invalid",
                        format!(
                            "Native Flow limit must not exceed {MAX_DURABLE_SOURCE_ROWS} rows."
                        ),
                    ));
                }
                let projection = projection(&columns);
                push_stage(&mut ctes, &mut current_stage, &mut stage_index, |stage| {
                    format!(
                        "SELECT {projection} FROM {stage} \
                             ORDER BY {INTERNAL_ORDER_COLUMN} ASC LIMIT {count}"
                    )
                });
            }
            NativeFlowStep::Distinct { columns: requested } => {
                let distinct_columns = if requested.is_empty() {
                    columns.clone()
                } else {
                    require_columns(requested, &columns, false, step_index)?
                };
                let partition = distinct_columns
                    .iter()
                    .map(|column| quote_sql_identifier(column))
                    .collect::<Vec<_>>()
                    .join(", ");
                let projection = projection(&columns);
                push_stage(&mut ctes, &mut current_stage, &mut stage_index, |stage| {
                    format!(
                        "SELECT {projection} FROM {stage} QUALIFY \
                             ROW_NUMBER() OVER (PARTITION BY {partition} \
                             ORDER BY {INTERNAL_ORDER_COLUMN} ASC) = 1"
                    )
                });
            }
            NativeFlowStep::Key { columns: requested } => {
                key_columns = require_columns(requested, &columns, false, step_index)?;
            }
            NativeFlowStep::ValidateNotNull { column } => {
                require_column(column, &columns, step_index)?;
                validations.push(ValidationSpec {
                    step_index,
                    kind: ValidationKind::NotNull,
                    columns: vec![column.clone()],
                    stage: current_stage.clone(),
                });
            }
            NativeFlowStep::ValidateUnique { columns: requested } => {
                let validation_columns = require_columns(requested, &columns, false, step_index)?;
                validations.push(ValidationSpec {
                    step_index,
                    kind: ValidationKind::Unique,
                    columns: validation_columns,
                    stage: current_stage.clone(),
                });
            }
            NativeFlowStep::RemoveBlankRows => {
                let predicate = columns
                    .iter()
                    .map(|column| {
                        let quoted = quote_sql_identifier(column);
                        format!("({quoted} IS NOT NULL AND trim({quoted}) <> '')")
                    })
                    .collect::<Vec<_>>()
                    .join(" OR ");
                let projection = projection(&columns);
                push_stage(&mut ctes, &mut current_stage, &mut stage_index, |stage| {
                    format!("SELECT {projection} FROM {stage} WHERE {predicate}")
                });
            }
            NativeFlowStep::RemoveRepeatedHeaders => {
                let threshold = std::cmp::max(2, columns.len().div_ceil(2));
                let mut match_parts = Vec::with_capacity(columns.len());
                for column in &columns {
                    let quoted = quote_sql_identifier(column);
                    let name = quote_text_literal(&column.trim().to_lowercase(), "column")?;
                    match_parts.push(format!(
                        "CASE WHEN lower(trim(coalesce({quoted}, ''))) = {name} THEN 1 ELSE 0 END"
                    ));
                }
                let matches = match_parts.join(" + ");
                let projection = projection(&columns);
                push_stage(&mut ctes, &mut current_stage, &mut stage_index, |stage| {
                    format!("SELECT {projection} FROM {stage} WHERE ({matches}) < {threshold}")
                });
            }
        }
    }

    Ok(CompiledFlowPlan {
        ctes,
        final_stage: current_stage,
        columns,
        key_columns,
        validations,
    })
}

fn validate_plan_bounds(steps: &[NativeFlowStep]) -> DurableResult<()> {
    if steps.len() > MAX_NATIVE_FLOW_STEPS {
        return Err(DurableCatalogError::new(
            "native_flow_step_limit",
            format!("Native Flow plans may contain at most {MAX_NATIVE_FLOW_STEPS} steps."),
        ));
    }
    let bytes = serde_json::to_vec(steps).map_err(|_| {
        DurableCatalogError::new(
            "native_flow_plan_encode_failed",
            "Unable to validate the native Flow plan.",
        )
    })?;
    if bytes.len() > MAX_NATIVE_FLOW_PLAN_BYTES {
        return Err(DurableCatalogError::new(
            "native_flow_plan_size_limit",
            format!("Native Flow plans may not exceed {MAX_NATIVE_FLOW_PLAN_BYTES} bytes."),
        ));
    }
    Ok(())
}

fn plan_fingerprint(steps: &[NativeFlowStep]) -> DurableResult<String> {
    let mut bytes = NATIVE_FLOW_PLAN_VERSION.to_le_bytes().to_vec();
    bytes.extend(serde_json::to_vec(steps).map_err(|_| {
        DurableCatalogError::new(
            "native_flow_plan_encode_failed",
            "Unable to fingerprint the native Flow plan.",
        )
    })?);
    Ok(format!("{:016x}", fingerprint_bytes(&bytes)))
}

fn require_columns(
    requested: &[String],
    available: &[String],
    allow_empty: bool,
    step_index: usize,
) -> DurableResult<Vec<String>> {
    if (!allow_empty && requested.is_empty()) || requested.len() > MAX_DURABLE_SOURCE_COLUMNS {
        return Err(DurableCatalogError::new(
            "native_flow_column_list_invalid",
            format!("Native Flow step {step_index} has an invalid column list."),
        ));
    }
    let mut seen = HashSet::new();
    let mut result = Vec::with_capacity(requested.len());
    for (index, column) in requested.iter().enumerate() {
        validate_column_name(column, index)?;
        if !seen.insert(column.clone()) {
            return Err(DurableCatalogError::new(
                "native_flow_duplicate_column",
                format!("Native Flow step {step_index} repeats a column."),
            ));
        }
        require_column(column, available, step_index)?;
        result.push(column.clone());
    }
    Ok(result)
}

fn require_column(column: &str, available: &[String], step_index: usize) -> DurableResult<()> {
    validate_column_name(column, 0)?;
    if !available.iter().any(|candidate| candidate == column) {
        return Err(DurableCatalogError::new(
            "native_flow_column_missing",
            format!("Native Flow step {step_index} references an unavailable column."),
        ));
    }
    Ok(())
}

fn quote_text_literal(value: &str, field: &str) -> DurableResult<String> {
    if value.chars().count() > MAX_NATIVE_FLOW_TEXT_ARGUMENT || value.contains('\0') {
        return Err(DurableCatalogError::new(
            "native_flow_text_argument_invalid",
            format!(
                "{field} must not exceed {MAX_NATIVE_FLOW_TEXT_ARGUMENT} characters or contain null bytes."
            ),
        ));
    }
    Ok(format!("'{}'", value.replace('\'', "''")))
}

fn projection(columns: &[String]) -> String {
    columns
        .iter()
        .map(|column| quote_sql_identifier(column))
        .chain(std::iter::once(INTERNAL_ORDER_COLUMN.to_string()))
        .collect::<Vec<_>>()
        .join(", ")
}

fn push_stage<F>(
    ctes: &mut Vec<String>,
    current_stage: &mut String,
    stage_index: &mut usize,
    build_body: F,
) where
    F: FnOnce(&str) -> String,
{
    let previous_stage = current_stage.clone();
    let body = build_body(&previous_stage);
    *stage_index += 1;
    let next_stage = format!("flow_{stage_index}");
    ctes.push(format!("{next_stage} AS ({body})"));
    *current_stage = next_stage;
}

fn query_nonnegative_count(
    connection: &Connection,
    sql: &str,
    code: &str,
    message: &str,
) -> DurableResult<usize> {
    let count: i64 = connection
        .query_row(sql, [], |row| row.get(0))
        .map_err(|_| DurableCatalogError::new(code, message))?;
    if count < 0 || count as usize > MAX_DURABLE_SOURCE_ROWS {
        return Err(DurableCatalogError::new(code, message));
    }
    Ok(count as usize)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn test_root() -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "flowbook-native-flow-test-{}-{stamp}",
            std::process::id()
        ))
    }

    fn fixture_path(root: &Path, contents: &str) -> PathBuf {
        fs::create_dir_all(root).expect("fixture root");
        let path = root.join("source.csv");
        fs::write(&path, contents).expect("write fixture");
        path
    }

    fn prepared_registry(
        contents: &str,
    ) -> (
        PathBuf,
        NativeDurableCatalogRegistry,
        RefreshDurableBindingResponse,
    ) {
        let root = test_root();
        let source = fixture_path(&root.join("fixtures"), contents);
        let mut registry = NativeDurableCatalogRegistry::default();
        registry
            .initialize_root(root.join("catalog"))
            .expect("initialize catalog");
        let binding = registry.bind_path(source).expect("bind source");
        let snapshot = registry
            .refresh_binding(RefreshDurableBindingRequest {
                protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
                binding_id: binding.binding_id,
            })
            .expect("refresh source");
        (root, registry, snapshot)
    }

    fn request(
        snapshot: &RefreshDurableBindingResponse,
        steps: Vec<NativeFlowStep>,
    ) -> ExecuteDurableNativeFlowPlanRequest {
        ExecuteDurableNativeFlowPlanRequest {
            protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
            plan_version: NATIVE_FLOW_PLAN_VERSION,
            snapshot_handle: snapshot.snapshot_handle.clone(),
            artifact_fingerprint: snapshot.artifact_fingerprint.clone(),
            steps,
            offset: 0,
            limit: 25,
        }
    }

    #[test]
    fn structural_and_text_steps_execute_without_path_or_sql_disclosure() {
        let (root, mut registry, snapshot) = prepared_registry(
            "id,name,category,note\n1, Alice ,A,old value\n2,Bob,A,\n3, Alice ,A,old value\n",
        );
        let response = registry
            .execute_flow_plan(request(
                &snapshot,
                vec![
                    NativeFlowStep::Trim {
                        columns: vec!["name".to_string()],
                    },
                    NativeFlowStep::Lower {
                        columns: vec!["name".to_string()],
                    },
                    NativeFlowStep::Upper {
                        columns: vec!["name".to_string()],
                    },
                    NativeFlowStep::Replace {
                        column: "note".to_string(),
                        search: "old".to_string(),
                        replacement: "new".to_string(),
                    },
                    NativeFlowStep::Remove {
                        columns: vec!["category".to_string()],
                    },
                    NativeFlowStep::Rename {
                        from: "note".to_string(),
                        to: "memo".to_string(),
                    },
                    NativeFlowStep::Distinct {
                        columns: vec!["name".to_string(), "memo".to_string()],
                    },
                    NativeFlowStep::Limit { count: 2 },
                ],
            ))
            .expect("execute flow");
        assert_eq!(response.output_row_count, 2);
        assert_eq!(
            response
                .columns
                .iter()
                .map(|column| column.name.as_str())
                .collect::<Vec<_>>(),
            vec!["id", "name", "memo"]
        );
        assert_eq!(response.rows[0][1], JsonValue::String("ALICE".to_string()));
        assert_eq!(
            response.rows[0][2],
            JsonValue::String("new value".to_string())
        );
        assert_eq!(response.rows[1][2], JsonValue::Null);
        let serialized = serde_json::to_string(&response).expect("serialize response");
        assert!(!serialized.contains(&root.to_string_lossy().to_string()));
        assert!(!serialized.to_ascii_lowercase().contains("sql"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn blank_and_repeated_header_rows_match_the_bounded_cleanup_contract() {
        let (root, mut registry, snapshot) = prepared_registry("id,value\nid,value\nA,1\n,\nB,2\n");
        let response = registry
            .execute_flow_plan(request(
                &snapshot,
                vec![
                    NativeFlowStep::RemoveRepeatedHeaders,
                    NativeFlowStep::RemoveBlankRows,
                ],
            ))
            .expect("execute cleanup");
        assert_eq!(response.output_row_count, 2);
        assert_eq!(response.rows[0][0], JsonValue::String("A".to_string()));
        assert_eq!(response.rows[1][0], JsonValue::String("B".to_string()));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn key_and_validation_results_are_evaluated_at_their_flow_stage() {
        let (root, mut registry, snapshot) = prepared_registry("id,value\nA,x\nA,\nB,y\n");
        let response = registry
            .execute_flow_plan(request(
                &snapshot,
                vec![
                    NativeFlowStep::Key {
                        columns: vec!["id".to_string()],
                    },
                    NativeFlowStep::ValidateNotNull {
                        column: "value".to_string(),
                    },
                    NativeFlowStep::ValidateUnique {
                        columns: vec!["id".to_string()],
                    },
                    NativeFlowStep::Limit { count: 1 },
                ],
            ))
            .expect("execute validations");
        assert_eq!(response.key_columns, vec!["id"]);
        assert_eq!(response.validations.len(), 2);
        assert_eq!(response.validations[0].failures, 1);
        assert_eq!(response.validations[1].failures, 2);
        assert_eq!(response.output_row_count, 1);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn plan_fingerprint_is_deterministic_and_page_windows_are_bounded() {
        let (root, mut registry, snapshot) = prepared_registry("id,value\nA,1\nB,2\nC,3\n");
        let steps = vec![NativeFlowStep::Select {
            columns: vec!["value".to_string()],
        }];
        let first = registry
            .execute_flow_plan(request(&snapshot, steps.clone()))
            .expect("first execution");
        let mut second_request = request(&snapshot, steps);
        second_request.offset = 1;
        second_request.limit = 1;
        let second = registry
            .execute_flow_plan(second_request)
            .expect("second execution");
        assert_eq!(first.plan_fingerprint, second.plan_fingerprint);
        assert_eq!(second.rows.len(), 1);
        assert_eq!(second.rows[0][0], JsonValue::String("2".to_string()));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn invalid_columns_replace_values_and_plan_bounds_fail_closed() {
        let (root, mut registry, snapshot) = prepared_registry("id,value\nA,1\n");
        let missing = registry
            .execute_flow_plan(request(
                &snapshot,
                vec![NativeFlowStep::Select {
                    columns: vec!["missing".to_string()],
                }],
            ))
            .expect_err("missing column");
        assert_eq!(missing.code, "native_flow_column_missing");

        let empty_replace = registry
            .execute_flow_plan(request(
                &snapshot,
                vec![NativeFlowStep::Replace {
                    column: "value".to_string(),
                    search: String::new(),
                    replacement: "x".to_string(),
                }],
            ))
            .expect_err("empty search");
        assert_eq!(empty_replace.code, "native_flow_replace_search_empty");

        let too_many = registry
            .execute_flow_plan(request(
                &snapshot,
                (0..=MAX_NATIVE_FLOW_STEPS)
                    .map(|_| NativeFlowStep::Limit { count: 1 })
                    .collect(),
            ))
            .expect_err("step limit");
        assert_eq!(too_many.code, "native_flow_step_limit");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn changed_snapshot_fingerprint_and_zero_column_plans_are_rejected() {
        let (root, mut registry, snapshot) = prepared_registry("id,value\nA,1\n");
        let mut mismatch_request = request(&snapshot, Vec::new());
        mismatch_request.artifact_fingerprint = "0".repeat(16);
        let mismatch = registry
            .execute_flow_plan(mismatch_request)
            .expect_err("fingerprint mismatch");
        assert_eq!(mismatch.code, "durable_snapshot_fingerprint_mismatch");

        let empty = registry
            .execute_flow_plan(request(
                &snapshot,
                vec![NativeFlowStep::Remove {
                    columns: vec!["id".to_string(), "value".to_string()],
                }],
            ))
            .expect_err("empty schema");
        assert_eq!(empty.code, "native_flow_empty_schema");
        let _ = fs::remove_dir_all(root);
    }
}
