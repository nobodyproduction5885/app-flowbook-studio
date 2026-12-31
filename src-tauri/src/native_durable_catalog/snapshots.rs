use super::*;
use duckdb::params;

impl NativeDurableCatalogRegistry {
    pub(super) fn refresh_binding(
        &mut self,
        request: RefreshDurableBindingRequest,
    ) -> DurableResult<RefreshDurableBindingResponse> {
        let started = Instant::now();
        validate_protocol(request.protocol_version)?;
        validate_stable_id(&request.binding_id, "bindingId")?;
        let binding = self
            .bindings
            .get(&request.binding_id)
            .cloned()
            .ok_or_else(|| {
                DurableCatalogError::new(
                    "durable_binding_not_found",
                    "The machine-local source binding is not available.",
                )
            })?;
        let metadata = fs::metadata(&binding.canonical_source_path).map_err(|_| {
            DurableCatalogError::new(
                "durable_binding_source_offline",
                "The bound CSV source is unavailable on this machine.",
            )
        })?;
        if !metadata.is_file() || metadata.len() > MAX_DURABLE_SOURCE_FILE_BYTES {
            return Err(DurableCatalogError::new(
                "durable_binding_source_offline",
                "The bound CSV source is unavailable or outside the accepted size limit.",
            ));
        }
        let source_fingerprint = fingerprint_file(&binding.canonical_source_path)?;
        if let Some(existing) = self
            .snapshots
            .values()
            .filter(|snapshot| {
                snapshot.binding_id == binding.binding_id
                    && snapshot.source_fingerprint == source_fingerprint
            })
            .max_by_key(|snapshot| snapshot.generation)
        {
            return Ok(refresh_response(existing, true, 0, elapsed_ms(started)));
        }
        if self.snapshots.len() >= MAX_DURABLE_SNAPSHOTS
            && self.snapshot_count_for_binding(&binding.binding_id)
                < MAX_DURABLE_SNAPSHOTS_PER_BINDING
        {
            return Err(DurableCatalogError::new(
                "durable_snapshot_count_limit",
                format!("At most {MAX_DURABLE_SNAPSHOTS} durable snapshots may be active."),
            ));
        }

        let generation = self.next_generation(&binding.binding_id)?;
        let snapshot_handle = format!("{}_snapshot_{generation:016x}", binding.binding_id);
        validate_stable_id(&snapshot_handle, "snapshotHandle")?;
        let root = self.snapshots_root()?;
        let temporary_directory = root.join(format!(".tmp-{snapshot_handle}"));
        let final_directory = root.join(&snapshot_handle);
        if temporary_directory.exists() {
            fs::remove_dir_all(&temporary_directory).map_err(|_| {
                DurableCatalogError::new(
                    "durable_snapshot_temp_cleanup_failed",
                    "Unable to reset temporary durable snapshot storage.",
                )
            })?;
        }
        fs::create_dir_all(&temporary_directory).map_err(|_| {
            DurableCatalogError::new(
                "durable_snapshot_temp_create_failed",
                "Unable to create temporary durable snapshot storage.",
            )
        })?;
        let parquet_path = temporary_directory.join(PARQUET_FILE_NAME);
        let manifest_path = temporary_directory.join(SNAPSHOT_MANIFEST_FILE_NAME);
        let prepared = match self.write_snapshot(
            &binding,
            &snapshot_handle,
            generation,
            &source_fingerprint,
            &parquet_path,
            &manifest_path,
        ) {
            Ok(prepared) => prepared,
            Err(error) => {
                let _ = fs::remove_dir_all(&temporary_directory);
                return Err(error);
            }
        };
        fs::rename(&temporary_directory, &final_directory).map_err(|_| {
            let _ = fs::remove_dir_all(&temporary_directory);
            DurableCatalogError::new(
                "durable_snapshot_commit_failed",
                "Unable to atomically commit the durable snapshot artifact.",
            )
        })?;
        let snapshot = DurableSnapshotEntry {
            binding_id: binding.binding_id.clone(),
            snapshot_handle: snapshot_handle.clone(),
            generation,
            source_fingerprint,
            artifact_fingerprint: prepared.artifact_fingerprint,
            source_file_name: binding.source_file_name,
            directory_path: final_directory.clone(),
            parquet_path: final_directory.join(PARQUET_FILE_NAME),
            parquet_bytes: prepared.parquet_bytes,
            manifest_bytes: prepared.manifest_bytes,
            row_count: prepared.row_count,
            columns: prepared.columns,
        };

        let prune_candidates = self.prune_candidates_for_binding(&snapshot.binding_id);
        let mut pruned_snapshot_count = 0usize;
        for candidate in &prune_candidates {
            if fs::remove_dir_all(&candidate.directory_path).is_err() {
                let _ = fs::remove_dir_all(&snapshot.directory_path);
                return Err(DurableCatalogError::new(
                    "durable_snapshot_prune_failed",
                    "Unable to prune an older durable snapshot.",
                ));
            }
            self.snapshots.remove(&candidate.snapshot_handle);
            pruned_snapshot_count = pruned_snapshot_count.saturating_add(1);
        }
        let response =
            refresh_response(&snapshot, false, pruned_snapshot_count, elapsed_ms(started));
        self.snapshots.insert(snapshot_handle, snapshot);
        Ok(response)
    }

    pub(super) fn write_snapshot(
        &mut self,
        binding: &DurableBindingEntry,
        snapshot_handle: &str,
        generation: u64,
        source_fingerprint: &str,
        parquet_path: &Path,
        manifest_path: &Path,
    ) -> DurableResult<PreparedDurableSnapshot> {
        let source_literal = quote_sql_literal(&binding.canonical_source_path)?;
        let parquet_literal = quote_sql_literal(parquet_path)?;
        let bounded_rows = MAX_DURABLE_SOURCE_ROWS + 1;
        let sql = format!(
            "COPY (SELECT ROW_NUMBER() OVER () - 1 AS {INTERNAL_ORDER_COLUMN}, * \
             FROM read_csv({source_literal}, auto_detect = true, header = true, \
             all_varchar = true, delim = ',', quote = '\"', \
             nullstr = ['', 'null', 'NULL', 'N/A'], strict_mode = true, \
             sample_size = 20480) LIMIT {bounded_rows}) \
             TO {parquet_literal} (FORMAT PARQUET, COMPRESSION ZSTD)"
        );
        self.connection()?.execute_batch(&sql).map_err(|_| {
            DurableCatalogError::new(
                "durable_snapshot_materialization_failed",
                "DuckDB could not materialize the bound CSV source.",
            )
        })?;
        let columns = read_snapshot_columns(self.connection()?, parquet_path)?;
        if columns.is_empty() || columns.len() > MAX_DURABLE_SOURCE_COLUMNS {
            return Err(DurableCatalogError::new(
                "durable_snapshot_column_limit",
                format!(
                    "Durable snapshots must contain 1 to {MAX_DURABLE_SOURCE_COLUMNS} visible columns."
                ),
            ));
        }
        let row_count = snapshot_row_count(self.connection()?, parquet_path)?;
        if row_count > MAX_DURABLE_SOURCE_ROWS {
            return Err(DurableCatalogError::new(
                "durable_snapshot_row_limit",
                format!("Durable snapshots must not exceed {MAX_DURABLE_SOURCE_ROWS} rows."),
            ));
        }
        let parquet_bytes = fs::metadata(parquet_path)
            .map_err(|_| {
                DurableCatalogError::new(
                    "durable_snapshot_metadata_failed",
                    "Unable to inspect the durable Parquet artifact.",
                )
            })?
            .len();
        if parquet_bytes > MAX_DURABLE_PARQUET_BYTES {
            return Err(DurableCatalogError::new(
                "durable_snapshot_parquet_limit",
                format!(
                    "Durable Parquet artifacts must not exceed {MAX_DURABLE_PARQUET_BYTES} bytes."
                ),
            ));
        }
        let artifact_fingerprint = fingerprint_file(parquet_path)?;
        let manifest = DurableSnapshotManifest {
            format_version: DURABLE_SNAPSHOT_MANIFEST_VERSION,
            protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
            binding_id: binding.binding_id.clone(),
            snapshot_handle: snapshot_handle.to_string(),
            generation,
            source_fingerprint: source_fingerprint.to_string(),
            artifact_fingerprint: artifact_fingerprint.clone(),
            source_file_name: binding.source_file_name.clone(),
            parquet_file_name: PARQUET_FILE_NAME.to_string(),
            parquet_bytes,
            row_count,
            column_count: columns.len(),
            columns: columns.clone(),
        };
        let manifest_bytes = write_json_file(manifest_path, &manifest)?;
        Ok(PreparedDurableSnapshot {
            artifact_fingerprint,
            parquet_bytes,
            manifest_bytes,
            row_count,
            columns,
        })
    }

    pub(super) fn query_snapshot(
        &mut self,
        request: QueryDurableSnapshotRequest,
    ) -> DurableResult<QueryDurableSnapshotResponse> {
        let started = Instant::now();
        validate_protocol(request.protocol_version)?;
        validate_stable_id(&request.snapshot_handle, "snapshotHandle")?;
        validate_fingerprint(&request.artifact_fingerprint, "artifactFingerprint")?;
        validate_page_request(request.offset, request.limit, &request.search)?;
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
                    DurableCatalogError::new(
                        "unknown_durable_sort_column",
                        "The requested sort column is not available in the durable snapshot.",
                    )
                })?;
            let direction = match sort.direction.to_ascii_lowercase().as_str() {
                "asc" => "ASC",
                "desc" => "DESC",
                _ => {
                    return Err(DurableCatalogError::new(
                        "invalid_durable_sort_direction",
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
        let count_sql = format!(
            "WITH q(needle) AS (SELECT ?) SELECT COUNT(*) \
             FROM read_parquet({parquet_literal}) s CROSS JOIN q {where_sql}"
        );
        let total_rows: i64 = self
            .connection()?
            .query_row(&count_sql, params![needle.clone()], |row| row.get(0))
            .map_err(|_| {
                DurableCatalogError::new(
                    "durable_snapshot_count_query_failed",
                    "Unable to count the durable snapshot page result.",
                )
            })?;
        let page_sql = format!(
            "WITH q(needle) AS (SELECT ?) SELECT {select_list} \
             FROM read_parquet({parquet_literal}) s CROSS JOIN q {where_sql} \
             ORDER BY {sort_sql} LIMIT {} OFFSET {}",
            request.limit, request.offset
        );
        let column_count = snapshot.columns.len();
        let mut statement = self.connection()?.prepare(&page_sql).map_err(|_| {
            DurableCatalogError::new(
                "durable_snapshot_page_prepare_failed",
                "Unable to prepare the durable snapshot page query.",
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
                DurableCatalogError::new(
                    "durable_snapshot_page_query_failed",
                    "Unable to execute the durable snapshot page query.",
                )
            })?;
        let mut rows = Vec::new();
        for item in mapped {
            rows.push(item.map_err(|_| {
                DurableCatalogError::new(
                    "durable_snapshot_page_read_failed",
                    "Unable to read a durable snapshot page row.",
                )
            })?);
        }
        Ok(QueryDurableSnapshotResponse {
            protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
            binding_id: snapshot.binding_id,
            snapshot_handle: snapshot.snapshot_handle,
            source_fingerprint: snapshot.source_fingerprint,
            artifact_fingerprint: snapshot.artifact_fingerprint,
            file_name: snapshot.source_file_name,
            generation: snapshot.generation,
            columns: snapshot.columns,
            offset: request.offset,
            limit: request.limit,
            total_rows: total_rows as usize,
            rows,
            duration_ms: elapsed_ms(started),
        })
    }

    pub(super) fn release_snapshot(
        &mut self,
        request: ReleaseDurableSnapshotRequest,
    ) -> DurableResult<ReleaseDurableSnapshotResponse> {
        validate_protocol(request.protocol_version)?;
        validate_stable_id(&request.snapshot_handle, "snapshotHandle")?;
        validate_fingerprint(&request.artifact_fingerprint, "artifactFingerprint")?;
        let Some(snapshot) = self.snapshots.get(&request.snapshot_handle).cloned() else {
            return Ok(ReleaseDurableSnapshotResponse {
                protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
                snapshot_handle: request.snapshot_handle,
                artifact_fingerprint: request.artifact_fingerprint.to_ascii_lowercase(),
                released: false,
            });
        };
        if snapshot.artifact_fingerprint != request.artifact_fingerprint.to_ascii_lowercase() {
            return Err(DurableCatalogError::new(
                "durable_snapshot_fingerprint_mismatch",
                "The release fingerprint does not match the durable snapshot.",
            ));
        }
        fs::remove_dir_all(&snapshot.directory_path).map_err(|_| {
            DurableCatalogError::new(
                "durable_snapshot_release_failed",
                "Unable to remove the durable snapshot artifact.",
            )
        })?;
        self.snapshots.remove(&request.snapshot_handle);
        Ok(ReleaseDurableSnapshotResponse {
            protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
            snapshot_handle: request.snapshot_handle,
            artifact_fingerprint: snapshot.artifact_fingerprint,
            released: true,
        })
    }

    pub(super) fn next_generation(&self, binding_id: &str) -> DurableResult<u64> {
        self.snapshots
            .values()
            .filter(|snapshot| snapshot.binding_id == binding_id)
            .map(|snapshot| snapshot.generation)
            .max()
            .unwrap_or(0)
            .checked_add(1)
            .ok_or_else(|| {
                DurableCatalogError::new(
                    "durable_snapshot_generation_exhausted",
                    "The durable snapshot generation counter is exhausted.",
                )
            })
    }

    pub(super) fn prune_candidates_for_binding(
        &self,
        binding_id: &str,
    ) -> Vec<DurableSnapshotEntry> {
        let mut snapshots = self
            .snapshots
            .values()
            .filter(|snapshot| snapshot.binding_id == binding_id)
            .cloned()
            .collect::<Vec<_>>();
        snapshots.sort_by_key(|snapshot| snapshot.generation);
        let existing_after_new = snapshots.len().saturating_add(1);
        let prune_count = existing_after_new.saturating_sub(MAX_DURABLE_SNAPSHOTS_PER_BINDING);
        snapshots.into_iter().take(prune_count).collect()
    }

    pub(super) fn connection(&mut self) -> DurableResult<&mut Connection> {
        if self.connection.is_none() {
            self.connection = Some(crate::offline_database::open().map_err(|_| {
                DurableCatalogError::new(
                    "durable_catalog_connection_failed",
                    "Unable to initialize the durable snapshot catalog engine.",
                )
            })?);
        }
        self.connection.as_mut().ok_or_else(|| {
            DurableCatalogError::new(
                "durable_catalog_connection_failed",
                "The durable snapshot catalog engine is unavailable.",
            )
        })
    }
}
