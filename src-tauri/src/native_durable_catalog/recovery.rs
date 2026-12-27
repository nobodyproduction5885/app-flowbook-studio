use super::*;
use tauri::{AppHandle, Manager};

impl NativeDurableCatalogRegistry {
    pub(super) fn ensure_initialized(&mut self, app: &AppHandle) -> DurableResult<()> {
        if self.root_path.is_some() {
            return Ok(());
        }
        let root = app
            .path()
            .app_local_data_dir()
            .map_err(|_| {
                DurableCatalogError::new(
                    "durable_catalog_root_unavailable",
                    "Unable to resolve Flowbook Studio machine-local data storage.",
                )
            })?
            .join(ROOT_DIRECTORY_NAME);
        self.initialize_root(root)
    }

    pub(super) fn initialize_root(&mut self, root: PathBuf) -> DurableResult<()> {
        let bindings_root = root.join(BINDINGS_DIRECTORY_NAME);
        let snapshots_root = root.join(SNAPSHOTS_DIRECTORY_NAME);
        fs::create_dir_all(&bindings_root).map_err(|_| {
            DurableCatalogError::new(
                "durable_catalog_root_create_failed",
                "Unable to create machine-local binding storage.",
            )
        })?;
        fs::create_dir_all(&snapshots_root).map_err(|_| {
            DurableCatalogError::new(
                "durable_catalog_root_create_failed",
                "Unable to create machine-local snapshot storage.",
            )
        })?;
        self.root_path = Some(root);
        self.bindings.clear();
        self.snapshots.clear();
        self.invalid_binding_count = 0;
        self.discarded_snapshot_count = 0;
        self.cleanup_temporary_directories(&bindings_root)?;
        self.cleanup_temporary_directories(&snapshots_root)?;
        self.recover_bindings(&bindings_root)?;
        self.recover_snapshots(&snapshots_root)?;
        Ok(())
    }

    pub(super) fn cleanup_temporary_directories(&mut self, root: &Path) -> DurableResult<()> {
        for entry in fs::read_dir(root).map_err(|_| {
            DurableCatalogError::new(
                "durable_catalog_scan_failed",
                "Unable to inspect machine-local catalog storage.",
            )
        })? {
            let entry = entry.map_err(|_| {
                DurableCatalogError::new(
                    "durable_catalog_scan_failed",
                    "Unable to inspect a machine-local catalog entry.",
                )
            })?;
            let file_name = entry.file_name().to_string_lossy().to_string();
            if file_name.starts_with(".tmp-") {
                let path = entry.path();
                if path.is_dir() {
                    fs::remove_dir_all(path).map_err(|_| {
                        DurableCatalogError::new(
                            "durable_catalog_temp_cleanup_failed",
                            "Unable to remove incomplete machine-local catalog state.",
                        )
                    })?;
                } else {
                    fs::remove_file(path).map_err(|_| {
                        DurableCatalogError::new(
                            "durable_catalog_temp_cleanup_failed",
                            "Unable to remove an incomplete machine-local catalog file.",
                        )
                    })?;
                }
            }
        }
        Ok(())
    }

    pub(super) fn recover_bindings(&mut self, root: &Path) -> DurableResult<()> {
        let mut paths = fs::read_dir(root)
            .map_err(|_| {
                DurableCatalogError::new(
                    "durable_catalog_binding_scan_failed",
                    "Unable to inspect machine-local source bindings.",
                )
            })?
            .map(|entry| {
                entry.map(|value| value.path()).map_err(|_| {
                    DurableCatalogError::new(
                        "durable_catalog_binding_scan_failed",
                        "Unable to inspect a machine-local source binding.",
                    )
                })
            })
            .collect::<DurableResult<Vec<_>>>()?;
        paths.sort();

        for path in paths {
            if !path.is_dir() {
                continue;
            }
            match self.read_binding_entry(&path) {
                Ok(binding) if self.bindings.len() < MAX_DURABLE_BINDINGS => {
                    self.bindings.insert(binding.binding_id.clone(), binding);
                }
                _ => {
                    self.invalid_binding_count = self.invalid_binding_count.saturating_add(1);
                }
            }
        }
        Ok(())
    }

    pub(super) fn read_binding_entry(
        &self,
        directory: &Path,
    ) -> DurableResult<DurableBindingEntry> {
        let directory_name = directory
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or_else(|| {
                DurableCatalogError::new(
                    "durable_binding_directory_invalid",
                    "A machine-local binding directory has an invalid name.",
                )
            })?;
        validate_stable_id(directory_name, "bindingId")?;
        let manifest_path = directory.join(BINDING_FILE_NAME);
        let bytes = read_bounded_file(&manifest_path, MAX_DURABLE_MANIFEST_BYTES)?;
        let manifest: DurableBindingManifest = serde_json::from_slice(&bytes).map_err(|_| {
            DurableCatalogError::new(
                "durable_binding_manifest_invalid",
                "A machine-local binding manifest is invalid.",
            )
        })?;
        validate_binding_manifest(&manifest, directory_name)?;
        let canonical_source_path = PathBuf::from(&manifest.canonical_source_path);
        Ok(DurableBindingEntry {
            binding_id: manifest.binding_id,
            source_file_name: manifest.source_file_name,
            canonical_source_path,
            directory_path: directory.to_path_buf(),
        })
    }

    pub(super) fn recover_snapshots(&mut self, root: &Path) -> DurableResult<()> {
        let mut paths = fs::read_dir(root)
            .map_err(|_| {
                DurableCatalogError::new(
                    "durable_catalog_snapshot_scan_failed",
                    "Unable to inspect durable snapshot storage.",
                )
            })?
            .map(|entry| {
                entry.map(|value| value.path()).map_err(|_| {
                    DurableCatalogError::new(
                        "durable_catalog_snapshot_scan_failed",
                        "Unable to inspect a durable snapshot entry.",
                    )
                })
            })
            .collect::<DurableResult<Vec<_>>>()?;
        paths.sort();

        let mut recovered = Vec::new();
        for path in paths {
            if !path.is_dir() {
                continue;
            }
            match self.read_snapshot_entry(&path) {
                Ok(snapshot)
                    if self
                        .bindings
                        .get(&snapshot.binding_id)
                        .is_some_and(|binding| {
                            binding.source_file_name == snapshot.source_file_name
                        }) =>
                {
                    recovered.push(snapshot);
                }
                _ => {
                    let _ = fs::remove_dir_all(&path);
                    self.discarded_snapshot_count = self.discarded_snapshot_count.saturating_add(1);
                }
            }
        }

        recovered.sort_by(|left, right| {
            left.binding_id
                .cmp(&right.binding_id)
                .then_with(|| right.generation.cmp(&left.generation))
                .then_with(|| right.snapshot_handle.cmp(&left.snapshot_handle))
        });
        let mut per_binding = HashMap::<String, usize>::new();
        let mut generations = HashSet::<(String, u64)>::new();
        for snapshot in recovered {
            let binding_count = per_binding.entry(snapshot.binding_id.clone()).or_default();
            let generation_key = (snapshot.binding_id.clone(), snapshot.generation);
            let retain = self.snapshots.len() < MAX_DURABLE_SNAPSHOTS
                && *binding_count < MAX_DURABLE_SNAPSHOTS_PER_BINDING
                && generations.insert(generation_key);
            if retain {
                *binding_count = binding_count.saturating_add(1);
                self.snapshots
                    .insert(snapshot.snapshot_handle.clone(), snapshot);
            } else {
                let _ = fs::remove_dir_all(&snapshot.directory_path);
                self.discarded_snapshot_count = self.discarded_snapshot_count.saturating_add(1);
            }
        }
        Ok(())
    }

    pub(super) fn read_snapshot_entry(
        &mut self,
        directory: &Path,
    ) -> DurableResult<DurableSnapshotEntry> {
        let directory_name = directory
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or_else(|| {
                DurableCatalogError::new(
                    "durable_snapshot_directory_invalid",
                    "A durable snapshot directory has an invalid name.",
                )
            })?;
        validate_stable_id(directory_name, "snapshotHandle")?;
        let manifest_path = directory.join(SNAPSHOT_MANIFEST_FILE_NAME);
        let manifest_bytes = read_bounded_file(&manifest_path, MAX_DURABLE_MANIFEST_BYTES)?;
        let manifest: DurableSnapshotManifest =
            serde_json::from_slice(&manifest_bytes).map_err(|_| {
                DurableCatalogError::new(
                    "durable_snapshot_manifest_invalid",
                    "A durable snapshot manifest is invalid.",
                )
            })?;
        validate_snapshot_manifest(&manifest, directory_name)?;
        let parquet_path = directory.join(PARQUET_FILE_NAME);
        let parquet_bytes = fs::metadata(&parquet_path)
            .map_err(|_| {
                DurableCatalogError::new(
                    "durable_snapshot_parquet_missing",
                    "A durable snapshot Parquet artifact is missing.",
                )
            })?
            .len();
        if parquet_bytes != manifest.parquet_bytes || parquet_bytes > MAX_DURABLE_PARQUET_BYTES {
            return Err(DurableCatalogError::new(
                "durable_snapshot_parquet_mismatch",
                "A durable snapshot Parquet size does not match its manifest.",
            ));
        }
        let artifact_fingerprint = fingerprint_file(&parquet_path)?;
        if artifact_fingerprint != manifest.artifact_fingerprint {
            return Err(DurableCatalogError::new(
                "durable_snapshot_fingerprint_mismatch",
                "A durable snapshot fingerprint does not match its artifact.",
            ));
        }
        let row_count = snapshot_row_count(self.connection()?, &parquet_path)?;
        if row_count != manifest.row_count {
            return Err(DurableCatalogError::new(
                "durable_snapshot_row_count_mismatch",
                "A durable snapshot row count does not match its manifest.",
            ));
        }
        let columns = read_snapshot_columns(self.connection()?, &parquet_path)?;
        if columns != manifest.columns {
            return Err(DurableCatalogError::new(
                "durable_snapshot_schema_mismatch",
                "A durable snapshot schema does not match its manifest.",
            ));
        }
        Ok(DurableSnapshotEntry {
            binding_id: manifest.binding_id,
            snapshot_handle: manifest.snapshot_handle,
            generation: manifest.generation,
            source_fingerprint: manifest.source_fingerprint,
            artifact_fingerprint: manifest.artifact_fingerprint,
            source_file_name: manifest.source_file_name,
            directory_path: directory.to_path_buf(),
            parquet_path,
            parquet_bytes,
            manifest_bytes: manifest_bytes.len(),
            row_count,
            columns,
        })
    }
}
