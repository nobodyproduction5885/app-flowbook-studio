use duckdb::{Config, Connection};

// Keep explicit local file operations available. The bundled JSON and Parquet
// code must work without downloading anything into the user's extension cache.
pub(crate) fn open() -> duckdb::Result<Connection> {
    let config = Config::default().with("autoinstall_known_extensions", "false")?;
    Connection::open_in_memory_with_flags(config)
}
