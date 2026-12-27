use super::*;

impl NativeDurableCatalogRegistry {
    pub(super) fn bind_path(
        &mut self,
        selected_path: PathBuf,
    ) -> DurableResult<BindDurableCsvSourceResponse> {
        let canonical_path = fs::canonicalize(&selected_path).map_err(|_| {
            DurableCatalogError::new(
                "durable_binding_source_unavailable",
                "Unable to resolve the selected CSV source binding.",
            )
        })?;
        validate_csv_path(&canonical_path)?;
        let metadata = fs::metadata(&canonical_path).map_err(|_| {
            DurableCatalogError::new(
                "durable_binding_source_unavailable",
                "Unable to inspect the selected CSV source binding.",
            )
        })?;
        if !metadata.is_file() {
            return Err(DurableCatalogError::new(
                "durable_binding_source_not_file",
                "The selected CSV source binding is not a regular file.",
            ));
        }
        if metadata.len() > MAX_DURABLE_SOURCE_FILE_BYTES {
            return Err(DurableCatalogError::new(
                "durable_binding_source_file_limit",
                format!(
                    "CSV source bindings must not exceed {MAX_DURABLE_SOURCE_FILE_BYTES} bytes."
                ),
            ));
        }
        if let Some(existing) = self
            .bindings
            .values()
            .find(|binding| binding.canonical_source_path == canonical_path)
        {
            return Ok(binding_response(
                existing,
                self.snapshot_count_for_binding(&existing.binding_id),
                true,
            ));
        }
        if self.bindings.len() >= MAX_DURABLE_BINDINGS {
            return Err(DurableCatalogError::new(
                "durable_binding_count_limit",
                format!("At most {MAX_DURABLE_BINDINGS} machine-local bindings may be active."),
            ));
        }
        let file_name = validated_csv_file_name(&canonical_path)?;
        let canonical_source_path = canonical_path.to_str().ok_or_else(|| {
            DurableCatalogError::new(
                "durable_binding_path_encoding",
                "The selected source path cannot be represented in machine-local storage.",
            )
        })?;
        if canonical_source_path.len() > 32_768 {
            return Err(DurableCatalogError::new(
                "durable_binding_path_limit",
                "The selected source path exceeds the machine-local binding limit.",
            ));
        }
        let binding_id = self.allocate_binding_id(&canonical_path)?;
        let root = self.bindings_root()?;
        let temporary_directory = root.join(format!(".tmp-{binding_id}"));
        let final_directory = root.join(&binding_id);
        if temporary_directory.exists() {
            fs::remove_dir_all(&temporary_directory).map_err(|_| {
                DurableCatalogError::new(
                    "durable_binding_temp_cleanup_failed",
                    "Unable to reset temporary binding storage.",
                )
            })?;
        }
        fs::create_dir_all(&temporary_directory).map_err(|_| {
            DurableCatalogError::new(
                "durable_binding_temp_create_failed",
                "Unable to create temporary binding storage.",
            )
        })?;
        let manifest = DurableBindingManifest {
            format_version: DURABLE_BINDING_MANIFEST_VERSION,
            protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
            binding_id: binding_id.clone(),
            source_file_name: file_name.clone(),
            canonical_source_path: canonical_source_path.to_string(),
        };
        let temporary_manifest = temporary_directory.join(BINDING_FILE_NAME);
        write_json_file(&temporary_manifest, &manifest)?;
        fs::rename(&temporary_directory, &final_directory).map_err(|_| {
            let _ = fs::remove_dir_all(&temporary_directory);
            DurableCatalogError::new(
                "durable_binding_commit_failed",
                "Unable to atomically commit the machine-local source binding.",
            )
        })?;
        let binding = DurableBindingEntry {
            binding_id: binding_id.clone(),
            source_file_name: file_name,
            canonical_source_path: canonical_path,
            directory_path: final_directory.clone(),
        };
        let response = binding_response(&binding, 0, false);
        self.bindings.insert(binding_id, binding);
        Ok(response)
    }

    pub(super) fn remove_binding(
        &mut self,
        request: RemoveDurableBindingRequest,
    ) -> DurableResult<RemoveDurableBindingResponse> {
        validate_protocol(request.protocol_version)?;
        validate_stable_id(&request.binding_id, "bindingId")?;
        let Some(binding) = self.bindings.get(&request.binding_id).cloned() else {
            return Ok(RemoveDurableBindingResponse {
                protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
                binding_id: request.binding_id,
                removed: false,
                deleted_snapshot_count: 0,
            });
        };
        let snapshots = self
            .snapshots
            .values()
            .filter(|snapshot| snapshot.binding_id == request.binding_id)
            .cloned()
            .collect::<Vec<_>>();
        if !snapshots.is_empty() && !request.delete_snapshots {
            return Err(DurableCatalogError::new(
                "durable_binding_has_snapshots",
                "The binding still owns durable snapshots; explicit snapshot deletion is required.",
            ));
        }
        for snapshot in &snapshots {
            fs::remove_dir_all(&snapshot.directory_path).map_err(|_| {
                DurableCatalogError::new(
                    "durable_binding_snapshot_cleanup_failed",
                    "Unable to remove a durable snapshot owned by the binding.",
                )
            })?;
            self.snapshots.remove(&snapshot.snapshot_handle);
        }
        fs::remove_dir_all(&binding.directory_path).map_err(|_| {
            DurableCatalogError::new(
                "durable_binding_remove_failed",
                "Unable to remove the machine-local source binding.",
            )
        })?;
        self.bindings.remove(&request.binding_id);
        Ok(RemoveDurableBindingResponse {
            protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
            binding_id: request.binding_id,
            removed: true,
            deleted_snapshot_count: snapshots.len(),
        })
    }

    pub(super) fn clear_cache(&mut self) -> DurableResult<ClearDurableCacheResponse> {
        let snapshots = self.snapshots.values().cloned().collect::<Vec<_>>();
        for snapshot in &snapshots {
            fs::remove_dir_all(&snapshot.directory_path).map_err(|_| {
                DurableCatalogError::new(
                    "durable_cache_clear_failed",
                    "Unable to clear a durable snapshot artifact.",
                )
            })?;
            self.snapshots.remove(&snapshot.snapshot_handle);
        }
        Ok(ClearDurableCacheResponse {
            protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
            deleted_snapshot_count: snapshots.len(),
            remaining_binding_count: self.bindings.len(),
        })
    }

    pub(super) fn status(&self) -> DurableCatalogStatusResponse {
        let mut bindings = self
            .bindings
            .values()
            .map(|binding| {
                let mut owned = self
                    .snapshots
                    .values()
                    .filter(|snapshot| snapshot.binding_id == binding.binding_id)
                    .collect::<Vec<_>>();
                owned.sort_by_key(|snapshot| snapshot.generation);
                DurableBindingStatus {
                    binding_id: binding.binding_id.clone(),
                    file_name: binding.source_file_name.clone(),
                    source_available: binding.canonical_source_path.is_file(),
                    snapshot_count: owned.len(),
                    latest_snapshot_handle: owned
                        .last()
                        .map(|snapshot| snapshot.snapshot_handle.clone()),
                }
            })
            .collect::<Vec<_>>();
        bindings.sort_by(|left, right| left.binding_id.cmp(&right.binding_id));
        let mut snapshots = self
            .snapshots
            .values()
            .map(snapshot_status)
            .collect::<Vec<_>>();
        snapshots.sort_by(|left, right| left.snapshot_handle.cmp(&right.snapshot_handle));
        DurableCatalogStatusResponse {
            protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
            binding_count: bindings.len(),
            snapshot_count: snapshots.len(),
            invalid_binding_count: self.invalid_binding_count,
            discarded_snapshot_count: self.discarded_snapshot_count,
            bindings,
            snapshots,
        }
    }

    pub(super) fn snapshot_count_for_binding(&self, binding_id: &str) -> usize {
        self.snapshots
            .values()
            .filter(|snapshot| snapshot.binding_id == binding_id)
            .count()
    }

    pub(super) fn allocate_binding_id(&self, canonical_path: &Path) -> DurableResult<String> {
        let path_text = canonical_path.to_str().ok_or_else(|| {
            DurableCatalogError::new(
                "durable_binding_path_encoding",
                "The selected source path cannot be represented in machine-local storage.",
            )
        })?;
        let base_hash = fingerprint_bytes(path_text.as_bytes());
        for suffix in 0u64..=u16::MAX as u64 {
            let candidate = if suffix == 0 {
                format!("native_binding_{base_hash:016x}")
            } else {
                format!("native_binding_{base_hash:016x}_{suffix:04x}")
            };
            if !self.bindings.contains_key(&candidate)
                && !self.bindings_root()?.join(&candidate).exists()
            {
                return Ok(candidate);
            }
        }
        Err(DurableCatalogError::new(
            "durable_binding_id_exhausted",
            "Unable to allocate a machine-local binding identifier.",
        ))
    }

    pub(super) fn root(&self) -> DurableResult<&Path> {
        self.root_path.as_deref().ok_or_else(|| {
            DurableCatalogError::new(
                "durable_catalog_not_initialized",
                "The durable snapshot catalog is not initialized.",
            )
        })
    }

    pub(super) fn bindings_root(&self) -> DurableResult<PathBuf> {
        Ok(self.root()?.join(BINDINGS_DIRECTORY_NAME))
    }

    pub(super) fn snapshots_root(&self) -> DurableResult<PathBuf> {
        Ok(self.root()?.join(SNAPSHOTS_DIRECTORY_NAME))
    }
}
