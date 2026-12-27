use super::*;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
pub(crate) fn bind_durable_native_csv_source(
    app: AppHandle,
    state: State<'_, NativeDurableCatalogState>,
) -> DurableResult<Option<BindDurableCsvSourceResponse>> {
    let selected = app
        .dialog()
        .file()
        .add_filter("CSV", &["csv"])
        .set_title("Bind CSV source to this machine")
        .blocking_pick_file();
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected.into_path().map_err(|_| {
        DurableCatalogError::new(
            "durable_binding_path_unavailable",
            "The selected CSV source could not be converted to a local path.",
        )
    })?;
    with_registry(&app, &state, |registry| registry.bind_path(path)).map(Some)
}

#[tauri::command]
pub(crate) fn refresh_durable_native_csv_binding(
    app: AppHandle,
    state: State<'_, NativeDurableCatalogState>,
    request: RefreshDurableBindingRequest,
) -> DurableResult<RefreshDurableBindingResponse> {
    with_registry(&app, &state, |registry| registry.refresh_binding(request))
}

#[tauri::command]
pub(crate) fn query_durable_native_snapshot(
    app: AppHandle,
    state: State<'_, NativeDurableCatalogState>,
    request: QueryDurableSnapshotRequest,
) -> DurableResult<QueryDurableSnapshotResponse> {
    with_registry(&app, &state, |registry| registry.query_snapshot(request))
}

#[tauri::command]
pub(crate) fn release_durable_native_snapshot(
    app: AppHandle,
    state: State<'_, NativeDurableCatalogState>,
    request: ReleaseDurableSnapshotRequest,
) -> DurableResult<ReleaseDurableSnapshotResponse> {
    with_registry(&app, &state, |registry| registry.release_snapshot(request))
}

#[tauri::command]
pub(crate) fn remove_durable_native_csv_binding(
    app: AppHandle,
    state: State<'_, NativeDurableCatalogState>,
    request: RemoveDurableBindingRequest,
) -> DurableResult<RemoveDurableBindingResponse> {
    with_registry(&app, &state, |registry| registry.remove_binding(request))
}

#[tauri::command]
pub(crate) fn clear_durable_native_snapshot_cache(
    app: AppHandle,
    state: State<'_, NativeDurableCatalogState>,
) -> DurableResult<ClearDurableCacheResponse> {
    with_registry(&app, &state, |registry| registry.clear_cache())
}

#[tauri::command]
pub(crate) fn durable_native_catalog_status(
    app: AppHandle,
    state: State<'_, NativeDurableCatalogState>,
) -> DurableResult<DurableCatalogStatusResponse> {
    with_registry(&app, &state, |registry| Ok(registry.status()))
}

fn with_registry<T, F>(
    app: &AppHandle,
    state: &State<'_, NativeDurableCatalogState>,
    operation: F,
) -> DurableResult<T>
where
    F: FnOnce(&mut NativeDurableCatalogRegistry) -> DurableResult<T>,
{
    let mut registry = state.registry.lock().map_err(|_| {
        DurableCatalogError::new(
            "durable_catalog_registry_poisoned",
            "The durable snapshot catalog lock is unavailable.",
        )
    })?;
    registry.ensure_initialized(app)?;
    operation(&mut registry)
}

pub(super) fn binding_response(
    binding: &DurableBindingEntry,
    snapshot_count: usize,
    reused: bool,
) -> BindDurableCsvSourceResponse {
    BindDurableCsvSourceResponse {
        protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
        binding_id: binding.binding_id.clone(),
        file_name: binding.source_file_name.clone(),
        snapshot_count,
        source_available: binding.canonical_source_path.is_file(),
        reused,
    }
}

pub(super) fn refresh_response(
    snapshot: &DurableSnapshotEntry,
    reused: bool,
    pruned_snapshot_count: usize,
    duration_ms: u64,
) -> RefreshDurableBindingResponse {
    RefreshDurableBindingResponse {
        protocol_version: DURABLE_CATALOG_PROTOCOL_VERSION,
        manifest_version: DURABLE_SNAPSHOT_MANIFEST_VERSION,
        binding_id: snapshot.binding_id.clone(),
        snapshot_handle: snapshot.snapshot_handle.clone(),
        source_fingerprint: snapshot.source_fingerprint.clone(),
        artifact_fingerprint: snapshot.artifact_fingerprint.clone(),
        file_name: snapshot.source_file_name.clone(),
        generation: snapshot.generation,
        parquet_bytes: snapshot.parquet_bytes,
        manifest_bytes: snapshot.manifest_bytes,
        row_count: snapshot.row_count,
        column_count: snapshot.columns.len(),
        columns: snapshot.columns.clone(),
        reused,
        pruned_snapshot_count,
        duration_ms,
    }
}

pub(super) fn snapshot_status(snapshot: &DurableSnapshotEntry) -> DurableSnapshotStatus {
    DurableSnapshotStatus {
        binding_id: snapshot.binding_id.clone(),
        snapshot_handle: snapshot.snapshot_handle.clone(),
        source_fingerprint: snapshot.source_fingerprint.clone(),
        artifact_fingerprint: snapshot.artifact_fingerprint.clone(),
        file_name: snapshot.source_file_name.clone(),
        generation: snapshot.generation,
        parquet_bytes: snapshot.parquet_bytes,
        manifest_bytes: snapshot.manifest_bytes,
        row_count: snapshot.row_count,
        column_count: snapshot.columns.len(),
    }
}
