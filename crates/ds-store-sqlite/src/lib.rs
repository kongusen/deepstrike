//! SQLite WAL persistence backend (`SqliteAgentStore`) for DeepStrike `ds-runtime`.

pub mod schema;
pub mod sqlite;
pub mod sqlite_ffi;

pub use schema::{MIGRATION_V1_SQL, SCHEMA_VERSION};
pub use sqlite::SqliteAgentStore;
