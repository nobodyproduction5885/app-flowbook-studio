use super::*;

pub(super) fn validate_binding_manifest(
    manifest: &DurableBindingManifest,
    directory_name: &str,
) -> DurableResult<()> {
    if manifest.format_version != DURABLE_BINDING_MANIFEST_VERSION
        || manifest.protocol_version != DURABLE_CATALOG_PROTOCOL_VERSION
        || manifest.binding_id != directory_name
    {
        return Err(DurableCatalogError::new(
            "durable_binding_manifest_mismatch",
            "A machine-local binding manifest does not match its directory.",
        ));
    }
    validate_stable_id(&manifest.binding_id, "bindingId")?;
    validate_file_name(&manifest.source_file_name)?;
    let source_path = Path::new(&manifest.canonical_source_path);
    if manifest.canonical_source_path.is_empty()
        || manifest.canonical_source_path.len() > 32_768
        || manifest.canonical_source_path.contains('\0')
        || !source_path.is_absolute()
        || validate_csv_path(source_path).is_err()
    {
        return Err(DurableCatalogError::new(
            "durable_binding_path_invalid",
            "A machine-local binding contains an invalid absolute CSV source path.",
        ));
    }
    Ok(())
}

pub(super) fn validate_snapshot_manifest(
    manifest: &DurableSnapshotManifest,
    directory_name: &str,
) -> DurableResult<()> {
    if manifest.format_version != DURABLE_SNAPSHOT_MANIFEST_VERSION
        || manifest.protocol_version != DURABLE_CATALOG_PROTOCOL_VERSION
        || manifest.snapshot_handle != directory_name
        || manifest.parquet_file_name != PARQUET_FILE_NAME
        || manifest.generation == 0
        || manifest.columns.len() != manifest.column_count
        || manifest.columns.is_empty()
        || manifest.columns.len() > MAX_DURABLE_SOURCE_COLUMNS
        || manifest.row_count > MAX_DURABLE_SOURCE_ROWS
        || manifest.parquet_bytes == 0
        || manifest.parquet_bytes > MAX_DURABLE_PARQUET_BYTES
    {
        return Err(DurableCatalogError::new(
            "durable_snapshot_manifest_mismatch",
            "A durable snapshot manifest violates the catalog contract.",
        ));
    }
    validate_stable_id(&manifest.binding_id, "bindingId")?;
    validate_stable_id(&manifest.snapshot_handle, "snapshotHandle")?;
    validate_fingerprint(&manifest.source_fingerprint, "sourceFingerprint")?;
    validate_fingerprint(&manifest.artifact_fingerprint, "artifactFingerprint")?;
    validate_file_name(&manifest.source_file_name)?;
    for (index, column) in manifest.columns.iter().enumerate() {
        validate_column_name(&column.name, index)?;
    }
    Ok(())
}

pub(super) fn read_snapshot_columns(
    connection: &Connection,
    parquet_path: &Path,
) -> DurableResult<Vec<DurableColumnDescriptor>> {
    let parquet_literal = quote_sql_literal(parquet_path)?;
    let sql = format!("DESCRIBE SELECT * FROM read_parquet({parquet_literal})");
    let mut statement = connection.prepare(&sql).map_err(|_| {
        DurableCatalogError::new(
            "durable_snapshot_schema_prepare_failed",
            "Unable to prepare durable snapshot schema discovery.",
        )
    })?;
    let mapped = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| {
            DurableCatalogError::new(
                "durable_snapshot_schema_query_failed",
                "Unable to inspect the durable snapshot schema.",
            )
        })?;
    let mut columns = Vec::new();
    for item in mapped {
        let name = item.map_err(|_| {
            DurableCatalogError::new(
                "durable_snapshot_schema_read_failed",
                "Unable to read the durable snapshot schema.",
            )
        })?;
        if name == INTERNAL_ORDER_COLUMN {
            continue;
        }
        validate_column_name(&name, columns.len())?;
        columns.push(DurableColumnDescriptor {
            name,
            data_type: DurableColumnType::Text,
        });
    }
    Ok(columns)
}

pub(super) fn snapshot_row_count(
    connection: &Connection,
    parquet_path: &Path,
) -> DurableResult<usize> {
    let parquet_literal = quote_sql_literal(parquet_path)?;
    let sql = format!("SELECT COUNT(*) FROM read_parquet({parquet_literal})");
    let count: i64 = connection
        .query_row(&sql, [], |row| row.get(0))
        .map_err(|_| {
            DurableCatalogError::new(
                "durable_snapshot_count_failed",
                "Unable to count durable snapshot rows.",
            )
        })?;
    if count < 0 || count as usize > MAX_DURABLE_SOURCE_ROWS {
        return Err(DurableCatalogError::new(
            "durable_snapshot_count_failed",
            "The durable snapshot returned an invalid row count.",
        ));
    }
    Ok(count as usize)
}

pub(super) fn write_json_file<T: Serialize>(path: &Path, value: &T) -> DurableResult<usize> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|_| {
        DurableCatalogError::new(
            "durable_manifest_encode_failed",
            "Unable to encode machine-local catalog metadata.",
        )
    })?;
    if bytes.len() > MAX_DURABLE_MANIFEST_BYTES {
        return Err(DurableCatalogError::new(
            "durable_manifest_size_limit",
            format!("Catalog manifests must not exceed {MAX_DURABLE_MANIFEST_BYTES} bytes."),
        ));
    }
    let mut file = File::create(path).map_err(|_| {
        DurableCatalogError::new(
            "durable_manifest_create_failed",
            "Unable to create machine-local catalog metadata.",
        )
    })?;
    file.write_all(&bytes).map_err(|_| {
        DurableCatalogError::new(
            "durable_manifest_write_failed",
            "Unable to write machine-local catalog metadata.",
        )
    })?;
    file.sync_all().map_err(|_| {
        DurableCatalogError::new(
            "durable_manifest_sync_failed",
            "Unable to synchronize machine-local catalog metadata.",
        )
    })?;
    Ok(bytes.len())
}

pub(super) fn read_bounded_file(path: &Path, max_bytes: usize) -> DurableResult<Vec<u8>> {
    let metadata = fs::metadata(path).map_err(|_| {
        DurableCatalogError::new(
            "durable_manifest_missing",
            "A machine-local catalog manifest is missing.",
        )
    })?;
    if metadata.len() > max_bytes as u64 {
        return Err(DurableCatalogError::new(
            "durable_manifest_size_limit",
            "A machine-local catalog manifest exceeds the accepted size.",
        ));
    }
    fs::read(path).map_err(|_| {
        DurableCatalogError::new(
            "durable_manifest_read_failed",
            "Unable to read machine-local catalog metadata.",
        )
    })
}

pub(super) fn validate_csv_path(path: &Path) -> DurableResult<()> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    if !extension.eq_ignore_ascii_case("csv") {
        return Err(DurableCatalogError::new(
            "unsupported_durable_binding_format",
            "Phase C3 accepts only explicitly bound .csv files.",
        ));
    }
    Ok(())
}

pub(super) fn validated_csv_file_name(path: &Path) -> DurableResult<String> {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| {
            DurableCatalogError::new(
                "durable_binding_file_name_invalid",
                "The selected CSV source has an invalid file name.",
            )
        })?;
    validate_file_name(name)?;
    if !name.to_ascii_lowercase().ends_with(".csv") {
        return Err(DurableCatalogError::new(
            "unsupported_durable_binding_format",
            "Phase C3 accepts only explicitly bound .csv files.",
        ));
    }
    Ok(name.to_string())
}

pub(super) fn validate_file_name(value: &str) -> DurableResult<()> {
    if value.is_empty()
        || value.chars().count() > 255
        || value.contains('/')
        || value.contains('\\')
        || value.chars().any(char::is_control)
    {
        return Err(DurableCatalogError::new(
            "durable_file_name_invalid",
            "A machine-local catalog entry contains an invalid file name.",
        ));
    }
    Ok(())
}

pub(super) fn validate_protocol(protocol_version: u32) -> DurableResult<()> {
    if protocol_version != DURABLE_CATALOG_PROTOCOL_VERSION {
        return Err(DurableCatalogError::new(
            "unsupported_durable_catalog_protocol",
            format!(
                "Durable catalog protocol {protocol_version} is unsupported; expected {DURABLE_CATALOG_PROTOCOL_VERSION}."
            ),
        ));
    }
    Ok(())
}

pub(super) fn validate_page_request(
    offset: usize,
    limit: usize,
    search: &str,
) -> DurableResult<()> {
    if limit == 0 || limit > MAX_DURABLE_PAGE_SIZE {
        return Err(DurableCatalogError::new(
            "invalid_durable_limit",
            format!("limit must be from 1 to {MAX_DURABLE_PAGE_SIZE}."),
        ));
    }
    if offset > MAX_DURABLE_OFFSET {
        return Err(DurableCatalogError::new(
            "invalid_durable_offset",
            format!("offset must not exceed {MAX_DURABLE_OFFSET}."),
        ));
    }
    if search.chars().count() > MAX_DURABLE_SEARCH_LENGTH {
        return Err(DurableCatalogError::new(
            "durable_search_limit",
            format!("search must not exceed {MAX_DURABLE_SEARCH_LENGTH} characters."),
        ));
    }
    Ok(())
}

pub(super) fn validate_stable_id(value: &str, path: &str) -> DurableResult<()> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value.chars().enumerate().all(|(index, character)| {
            character.is_ascii_alphanumeric()
                || (index > 0 && matches!(character, '.' | '_' | ':' | '-'))
        });
    if !valid {
        return Err(DurableCatalogError::new(
            "invalid_durable_stable_id",
            format!("{path} must be a safe opaque identifier."),
        ));
    }
    Ok(())
}

pub(super) fn validate_fingerprint(value: &str, path: &str) -> DurableResult<()> {
    if value.len() < 16
        || value.len() > 128
        || !value.chars().all(|character| character.is_ascii_hexdigit())
    {
        return Err(DurableCatalogError::new(
            "invalid_durable_fingerprint",
            format!("{path} must contain 16 to 128 hexadecimal characters."),
        ));
    }
    Ok(())
}

pub(super) fn validate_column_name(value: &str, index: usize) -> DurableResult<()> {
    if value.is_empty() || value.chars().count() > 512 || value.chars().any(char::is_control) {
        return Err(DurableCatalogError::new(
            "invalid_durable_column_name",
            format!(
                "Column {} must contain 1 to 512 printable characters.",
                index + 1
            ),
        ));
    }
    Ok(())
}

pub(super) fn fingerprint_file(path: &Path) -> DurableResult<String> {
    let file = File::open(path).map_err(|_| {
        DurableCatalogError::new(
            "durable_file_read_failed",
            "Unable to read a machine-local source or artifact.",
        )
    })?;
    let mut reader = BufReader::new(file);
    let mut buffer = [0u8; 64 * 1024];
    let mut hash = FNV_OFFSET_BASIS;
    loop {
        let read = reader.read(&mut buffer).map_err(|_| {
            DurableCatalogError::new(
                "durable_file_read_failed",
                "Unable to fingerprint a machine-local source or artifact.",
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

pub(super) fn fingerprint_bytes(bytes: &[u8]) -> u64 {
    let mut hash = FNV_OFFSET_BASIS;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash
}

pub(super) fn quote_sql_literal(path: &Path) -> DurableResult<String> {
    let text = path.to_str().ok_or_else(|| {
        DurableCatalogError::new(
            "durable_path_encoding",
            "A machine-local catalog path cannot be represented safely for DuckDB.",
        )
    })?;
    if text.contains('\0') {
        return Err(DurableCatalogError::new(
            "durable_path_encoding",
            "A machine-local catalog path contains an invalid null character.",
        ));
    }
    Ok(format!("'{}'", text.replace('\'', "''")))
}

pub(super) fn quote_sql_identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

pub(super) fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}
