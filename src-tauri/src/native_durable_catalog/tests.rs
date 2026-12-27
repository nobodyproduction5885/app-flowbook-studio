use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

fn test_root() -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    std::env::temp_dir().join(format!(
        "flowbook-durable-catalog-test-{}-{stamp}",
        std::process::id()
    ))
}

fn fixture_path(root: &Path, name: &str, contents: &str) -> PathBuf {
    fs::create_dir_all(root).expect("fixture root");
    let path = root.join(name);
    fs::write(&path, contents).expect("write fixture");
    path
}

#[test]
fn binding_and_snapshot_survive_registry_restart_without_path_disclosure() {
    let root = test_root();
    let fixture_root = root.join("fixtures");
    let source = fixture_path(&fixture_root, "source.csv", "id,value\nA,1\nB,2\n");
    let mut registry = NativeDurableCatalogRegistry::default();
    registry
        .initialize_root(root.join("catalog"))
        .expect("init");
    let binding = registry.bind_path(source.clone()).expect("bind");
    let snapshot = registry
        .refresh_binding(RefreshDurableBindingRequest {
            protocol_version: 1,
            binding_id: binding.binding_id.clone(),
        })
        .expect("refresh");
    assert_eq!(snapshot.row_count, 2);
    let serialized = serde_json::to_string(&registry.status()).expect("status");
    assert!(!serialized.contains(&source.to_string_lossy().to_string()));
    drop(registry);

    let mut reopened = NativeDurableCatalogRegistry::default();
    reopened
        .initialize_root(root.join("catalog"))
        .expect("reopen");
    let status = reopened.status();
    assert_eq!(status.binding_count, 1);
    assert_eq!(status.snapshot_count, 1);
    let page = reopened
        .query_snapshot(QueryDurableSnapshotRequest {
            protocol_version: 1,
            snapshot_handle: snapshot.snapshot_handle,
            artifact_fingerprint: snapshot.artifact_fingerprint,
            offset: 0,
            limit: 25,
            search: String::new(),
            sort: None,
        })
        .expect("page");
    assert_eq!(page.rows.len(), 2);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn changed_source_creates_immutable_generation_and_prunes_oldest_deterministically() {
    let root = test_root();
    let source = fixture_path(&root.join("fixtures"), "source.csv", "id,value\nA,1\n");
    let mut registry = NativeDurableCatalogRegistry::default();
    registry
        .initialize_root(root.join("catalog"))
        .expect("init");
    let binding = registry.bind_path(source.clone()).expect("bind");
    let first = registry
        .refresh_binding(RefreshDurableBindingRequest {
            protocol_version: 1,
            binding_id: binding.binding_id.clone(),
        })
        .expect("first");
    let reused = registry
        .refresh_binding(RefreshDurableBindingRequest {
            protocol_version: 1,
            binding_id: binding.binding_id.clone(),
        })
        .expect("reused");
    assert!(reused.reused);
    assert_eq!(first.snapshot_handle, reused.snapshot_handle);

    for generation in 2..=10 {
        fs::write(
            &source,
            format!("id,value\nA,{generation}\nB,{}\n", generation + 10),
        )
        .expect("change source");
        registry
            .refresh_binding(RefreshDurableBindingRequest {
                protocol_version: 1,
                binding_id: binding.binding_id.clone(),
            })
            .expect("refresh generation");
    }
    let mut generations = registry
        .snapshots
        .values()
        .filter(|snapshot| snapshot.binding_id == binding.binding_id)
        .map(|snapshot| snapshot.generation)
        .collect::<Vec<_>>();
    generations.sort_unstable();
    assert_eq!(generations.len(), MAX_DURABLE_SNAPSHOTS_PER_BINDING);
    assert_eq!(generations, vec![3, 4, 5, 6, 7, 8, 9, 10]);
    let old = registry
        .query_snapshot(QueryDurableSnapshotRequest {
            protocol_version: 1,
            snapshot_handle: first.snapshot_handle,
            artifact_fingerprint: first.artifact_fingerprint,
            offset: 0,
            limit: 25,
            search: String::new(),
            sort: None,
        })
        .expect_err("oldest pruned");
    assert_eq!(old.code, "durable_snapshot_not_found");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn corrupted_derived_snapshot_is_discarded_but_binding_survives_restart() {
    let root = test_root();
    let source = fixture_path(&root.join("fixtures"), "source.csv", "id,value\nA,1\n");
    let catalog_root = root.join("catalog");
    let mut registry = NativeDurableCatalogRegistry::default();
    registry
        .initialize_root(catalog_root.clone())
        .expect("init");
    let binding = registry.bind_path(source).expect("bind");
    let snapshot = registry
        .refresh_binding(RefreshDurableBindingRequest {
            protocol_version: 1,
            binding_id: binding.binding_id,
        })
        .expect("snapshot");
    let directory = registry
        .snapshots
        .get(&snapshot.snapshot_handle)
        .expect("registered")
        .directory_path
        .clone();
    fs::write(directory.join(PARQUET_FILE_NAME), b"corrupt").expect("corrupt");
    drop(registry);

    let mut reopened = NativeDurableCatalogRegistry::default();
    reopened.initialize_root(catalog_root).expect("recover");
    let status = reopened.status();
    assert_eq!(status.binding_count, 1);
    assert_eq!(status.snapshot_count, 0);
    assert_eq!(status.discarded_snapshot_count, 1);
    assert!(!directory.exists());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn cache_clear_retains_bindings_and_binding_removal_requires_explicit_snapshot_delete() {
    let root = test_root();
    let source = fixture_path(&root.join("fixtures"), "source.csv", "id,value\nA,1\n");
    let mut registry = NativeDurableCatalogRegistry::default();
    registry
        .initialize_root(root.join("catalog"))
        .expect("init");
    let binding = registry.bind_path(source).expect("bind");
    registry
        .refresh_binding(RefreshDurableBindingRequest {
            protocol_version: 1,
            binding_id: binding.binding_id.clone(),
        })
        .expect("snapshot");
    let blocked = registry
        .remove_binding(RemoveDurableBindingRequest {
            protocol_version: 1,
            binding_id: binding.binding_id.clone(),
            delete_snapshots: false,
        })
        .expect_err("must be explicit");
    assert_eq!(blocked.code, "durable_binding_has_snapshots");
    let cleared = registry.clear_cache().expect("clear");
    assert_eq!(cleared.deleted_snapshot_count, 1);
    assert_eq!(cleared.remaining_binding_count, 1);
    let removed = registry
        .remove_binding(RemoveDurableBindingRequest {
            protocol_version: 1,
            binding_id: binding.binding_id,
            delete_snapshots: false,
        })
        .expect("remove");
    assert!(removed.removed);
    assert_eq!(registry.status().binding_count, 0);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn malformed_refresh_leaves_no_staged_or_final_snapshot_artifact() {
    let root = test_root();
    let source = fixture_path(
        &root.join("fixtures"),
        "malformed.csv",
        "id,value\nA,\"unterminated\n",
    );
    let catalog_root = root.join("catalog");
    let mut registry = NativeDurableCatalogRegistry::default();
    registry
        .initialize_root(catalog_root.clone())
        .expect("init");
    let binding = registry
        .bind_path(source)
        .expect("bind malformed source path");
    let error = registry
        .refresh_binding(RefreshDurableBindingRequest {
            protocol_version: 1,
            binding_id: binding.binding_id,
        })
        .expect_err("reject malformed source");
    assert_eq!(error.code, "durable_snapshot_materialization_failed");
    assert_eq!(registry.status().snapshot_count, 0);
    let snapshot_entries = fs::read_dir(catalog_root.join(SNAPSHOTS_DIRECTORY_NAME))
        .expect("snapshot root")
        .count();
    assert_eq!(snapshot_entries, 0);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn binding_id_allocation_skips_untracked_machine_local_directory_collisions() {
    let root = test_root();
    let source = fixture_path(&root.join("fixtures"), "source.csv", "id,value\nA,1\n");
    let canonical = fs::canonicalize(&source).expect("canonical source");
    let mut registry = NativeDurableCatalogRegistry::default();
    registry
        .initialize_root(root.join("catalog"))
        .expect("init");
    let base_hash = fingerprint_bytes(canonical.to_str().expect("utf8 source path").as_bytes());
    let colliding_id = format!("native_binding_{base_hash:016x}");
    fs::create_dir_all(
        registry
            .bindings_root()
            .expect("bindings root")
            .join(&colliding_id),
    )
    .expect("collision directory");
    let binding = registry.bind_path(source).expect("bind");
    assert_ne!(binding.binding_id, colliding_id);
    assert!(binding.binding_id.starts_with(&format!("{colliding_id}_")));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn temporary_catalog_entries_are_removed_before_recovery() {
    let root = test_root();
    let catalog_root = root.join("catalog");
    let binding_temp = catalog_root
        .join(BINDINGS_DIRECTORY_NAME)
        .join(".tmp-binding");
    let snapshot_temp = catalog_root
        .join(SNAPSHOTS_DIRECTORY_NAME)
        .join(".tmp-snapshot");
    fs::create_dir_all(&binding_temp).expect("binding temp");
    fs::create_dir_all(&snapshot_temp).expect("snapshot temp");
    fs::write(binding_temp.join("partial"), b"partial").expect("partial binding");
    fs::write(snapshot_temp.join("partial"), b"partial").expect("partial snapshot");

    let mut registry = NativeDurableCatalogRegistry::default();
    registry.initialize_root(catalog_root).expect("recover");
    assert!(!binding_temp.exists());
    assert!(!snapshot_temp.exists());
    assert_eq!(registry.status().binding_count, 0);
    assert_eq!(registry.status().snapshot_count, 0);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn offline_binding_remains_recoverable_and_status_never_exposes_its_path() {
    let root = test_root();
    let source = fixture_path(&root.join("fixtures"), "source.csv", "id,value\nA,1\n");
    let source_text = fs::canonicalize(&source)
        .expect("canonical")
        .to_string_lossy()
        .to_string();
    let catalog_root = root.join("catalog");
    let mut registry = NativeDurableCatalogRegistry::default();
    registry
        .initialize_root(catalog_root.clone())
        .expect("init");
    registry.bind_path(source.clone()).expect("bind");
    fs::remove_file(&source).expect("take source offline");
    drop(registry);

    let mut reopened = NativeDurableCatalogRegistry::default();
    reopened.initialize_root(catalog_root).expect("recover");
    let status = reopened.status();
    assert_eq!(status.binding_count, 1);
    assert!(!status.bindings[0].source_available);
    let serialized = serde_json::to_string(&status).expect("serialize status");
    assert!(!serialized.contains(&source_text));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn explicit_binding_removal_deletes_owned_snapshots_and_machine_local_manifest() {
    let root = test_root();
    let source = fixture_path(&root.join("fixtures"), "source.csv", "id,value\nA,1\n");
    let mut registry = NativeDurableCatalogRegistry::default();
    registry
        .initialize_root(root.join("catalog"))
        .expect("init");
    let binding = registry.bind_path(source).expect("bind");
    let binding_directory = registry
        .bindings
        .get(&binding.binding_id)
        .expect("binding entry")
        .directory_path
        .clone();
    let snapshot = registry
        .refresh_binding(RefreshDurableBindingRequest {
            protocol_version: 1,
            binding_id: binding.binding_id.clone(),
        })
        .expect("snapshot");
    let snapshot_directory = registry
        .snapshots
        .get(&snapshot.snapshot_handle)
        .expect("snapshot entry")
        .directory_path
        .clone();
    let removed = registry
        .remove_binding(RemoveDurableBindingRequest {
            protocol_version: 1,
            binding_id: binding.binding_id,
            delete_snapshots: true,
        })
        .expect("explicit remove");
    assert!(removed.removed);
    assert_eq!(removed.deleted_snapshot_count, 1);
    assert!(!binding_directory.exists());
    assert!(!snapshot_directory.exists());
    assert_eq!(registry.status().binding_count, 0);
    assert_eq!(registry.status().snapshot_count, 0);
    let _ = fs::remove_dir_all(root);
}
