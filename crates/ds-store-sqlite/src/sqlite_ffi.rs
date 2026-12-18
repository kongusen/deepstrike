//! Safe minimal RAII wrapper around the SQLite C API, linked through `libsqlite3-sys`.

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::ptr;
use std::time::Duration;

use ds_runtime::types::RuntimeError;

#[repr(C)]
struct sqlite3 {
    _private: [u8; 0],
}

#[repr(C)]
struct sqlite3_stmt {
    _private: [u8; 0],
}

type SqliteDestructor = Option<unsafe extern "C" fn(*mut c_void)>;

const SQLITE_OK: c_int = 0;
const SQLITE_BUSY: c_int = 5;
const SQLITE_LOCKED: c_int = 6;
const SQLITE_ROW: c_int = 100;
const SQLITE_DONE: c_int = 101;
const SQLITE_NULL: c_int = 5;

const SQLITE_OPEN_READWRITE: c_int = 0x0000_0002;
const SQLITE_OPEN_CREATE: c_int = 0x0000_0004;
const SQLITE_OPEN_FULLMUTEX: c_int = 0x0001_0000;

// The symbols come from libsqlite3-sys: bundled SQLite, or the system library without the
// `bundled` feature.
use libsqlite3_sys as _;

unsafe extern "C" {
    fn sqlite3_open_v2(
        filename: *const c_char,
        pp_db: *mut *mut sqlite3,
        flags: c_int,
        z_vfs: *const c_char,
    ) -> c_int;
    fn sqlite3_close_v2(db: *mut sqlite3) -> c_int;
    fn sqlite3_errmsg(db: *mut sqlite3) -> *const c_char;
    fn sqlite3_busy_timeout(db: *mut sqlite3, ms: c_int) -> c_int;
    fn sqlite3_changes(db: *mut sqlite3) -> c_int;
    fn sqlite3_exec(
        db: *mut sqlite3,
        sql: *const c_char,
        callback: Option<
            unsafe extern "C" fn(*mut c_void, c_int, *mut *mut c_char, *mut *mut c_char) -> c_int,
        >,
        arg: *mut c_void,
        errmsg: *mut *mut c_char,
    ) -> c_int;
    fn sqlite3_free(ptr: *mut c_void);
    fn sqlite3_prepare_v2(
        db: *mut sqlite3,
        z_sql: *const c_char,
        n_byte: c_int,
        pp_stmt: *mut *mut sqlite3_stmt,
        pz_tail: *mut *const c_char,
    ) -> c_int;
    fn sqlite3_finalize(p_stmt: *mut sqlite3_stmt) -> c_int;
    fn sqlite3_step(p_stmt: *mut sqlite3_stmt) -> c_int;
    fn sqlite3_bind_null(p_stmt: *mut sqlite3_stmt, idx: c_int) -> c_int;
    fn sqlite3_bind_int64(p_stmt: *mut sqlite3_stmt, idx: c_int, val: i64) -> c_int;
    fn sqlite3_bind_double(p_stmt: *mut sqlite3_stmt, idx: c_int, val: f64) -> c_int;
    fn sqlite3_bind_text(
        p_stmt: *mut sqlite3_stmt,
        idx: c_int,
        val: *const c_char,
        n_bytes: c_int,
        destructor: SqliteDestructor,
    ) -> c_int;
    fn sqlite3_bind_blob(
        p_stmt: *mut sqlite3_stmt,
        idx: c_int,
        val: *const c_void,
        n_bytes: c_int,
        destructor: SqliteDestructor,
    ) -> c_int;
    fn sqlite3_column_type(p_stmt: *mut sqlite3_stmt, i_col: c_int) -> c_int;
    fn sqlite3_column_int64(p_stmt: *mut sqlite3_stmt, i_col: c_int) -> i64;
    fn sqlite3_column_double(p_stmt: *mut sqlite3_stmt, i_col: c_int) -> f64;
    fn sqlite3_column_text(p_stmt: *mut sqlite3_stmt, i_col: c_int) -> *const c_char;
    fn sqlite3_column_blob(p_stmt: *mut sqlite3_stmt, i_col: c_int) -> *const c_void;
    fn sqlite3_column_bytes(p_stmt: *mut sqlite3_stmt, i_col: c_int) -> c_int;
}

fn sqlite_transient() -> SqliteDestructor {
    // SAFETY: SQLite defines SQLITE_TRANSIENT as ((sqlite3_destructor_type)-1).
    Some(unsafe { std::mem::transmute::<isize, unsafe extern "C" fn(*mut c_void)>(-1) })
}

pub struct SqliteConn {
    raw: *mut sqlite3,
    outer_transaction: bool,
}

// SAFETY: Connection is opened with SQLITE_OPEN_FULLMUTEX and guarded by a Rust Mutex.
unsafe impl Send for SqliteConn {}

impl Drop for SqliteConn {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { sqlite3_close_v2(self.raw) };
            self.raw = ptr::null_mut();
        }
    }
}

impl SqliteConn {
    pub fn open(path: &str) -> Result<Self, RuntimeError> {
        let c_path = CString::new(path)
            .map_err(|_| RuntimeError::InvalidInput("sqlite path contains NUL byte".into()))?;
        let mut raw: *mut sqlite3 = ptr::null_mut();
        let rc = unsafe {
            sqlite3_open_v2(
                c_path.as_ptr(),
                &mut raw,
                SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX,
                ptr::null(),
            )
        };
        if rc != SQLITE_OK {
            let msg = if raw.is_null() {
                format!("sqlite3_open_v2 failed with code {rc}")
            } else {
                let err = unsafe { CStr::from_ptr(sqlite3_errmsg(raw)) }
                    .to_string_lossy()
                    .into_owned();
                unsafe { sqlite3_close_v2(raw) };
                err
            };
            return Err(RuntimeError::Sqlite(msg));
        }

        let conn = Self {
            raw,
            outer_transaction: false,
        };
        unsafe { sqlite3_busy_timeout(conn.raw, 2_500) };
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;",
        )?;
        Ok(conn)
    }

    fn last_error(&self) -> String {
        unsafe { CStr::from_ptr(sqlite3_errmsg(self.raw)) }
            .to_string_lossy()
            .into_owned()
    }

    pub fn execute_batch(&self, sql: &str) -> Result<(), RuntimeError> {
        let c_sql = CString::new(sql)
            .map_err(|_| RuntimeError::InvalidInput("SQL contains NUL byte".into()))?;
        for attempt in 0..64 {
            let mut errmsg: *mut c_char = ptr::null_mut();
            let rc = unsafe {
                sqlite3_exec(self.raw, c_sql.as_ptr(), None, ptr::null_mut(), &mut errmsg)
            };
            if rc == SQLITE_OK {
                return Ok(());
            }
            let msg = if !errmsg.is_null() {
                let s = unsafe { CStr::from_ptr(errmsg) }
                    .to_string_lossy()
                    .into_owned();
                unsafe { sqlite3_free(errmsg as *mut c_void) };
                s
            } else {
                self.last_error()
            };
            if (rc == SQLITE_BUSY || rc == SQLITE_LOCKED) && attempt < 63 {
                std::thread::sleep(Duration::from_millis(2));
                continue;
            }
            return Err(RuntimeError::Sqlite(msg));
        }
        Err(RuntimeError::Sqlite("sqlite busy retries exhausted".into()))
    }

    /// Hold the connection exclusively across an entire RPC, including the
    /// lookup and receipt write. Store commands use a savepoint inside it.
    pub(crate) fn atomic<T>(
        &mut self,
        work: impl FnOnce(&mut Self) -> Result<T, RuntimeError>,
    ) -> Result<T, RuntimeError> {
        struct Outer<'a>(&'a mut SqliteConn);
        impl Drop for Outer<'_> {
            fn drop(&mut self) {
                if self.0.outer_transaction {
                    self.0.outer_transaction = false;
                    let _ = self.0.execute_batch("ROLLBACK;");
                }
            }
        }
        self.execute_batch("BEGIN IMMEDIATE;")?;
        self.outer_transaction = true;
        let tx = Outer(self);
        let result = work(tx.0)?;
        tx.0.execute_batch("COMMIT;")?;
        tx.0.outer_transaction = false;
        Ok(result)
    }

    pub fn begin_immediate(&self) -> Result<TxGuard<'_>, RuntimeError> {
        self.execute_batch(if self.outer_transaction {
            "SAVEPOINT ds_command;"
        } else {
            "BEGIN IMMEDIATE;"
        })?;
        Ok(TxGuard {
            conn: self,
            committed: false,
        })
    }

    pub fn changes(&self) -> usize {
        unsafe { sqlite3_changes(self.raw).max(0) as usize }
    }

    pub fn prepare(&self, sql: &str) -> Result<SqliteStmt<'_>, RuntimeError> {
        let c_sql = CString::new(sql)
            .map_err(|_| RuntimeError::InvalidInput("SQL contains NUL byte".into()))?;
        let mut stmt: *mut sqlite3_stmt = ptr::null_mut();
        let rc = unsafe {
            sqlite3_prepare_v2(
                self.raw,
                c_sql.as_ptr(),
                sql.len() as c_int,
                &mut stmt,
                ptr::null_mut(),
            )
        };
        if rc != SQLITE_OK {
            return Err(RuntimeError::Sqlite(format!(
                "prepare failed ({rc}): {} | sql={sql}",
                self.last_error()
            )));
        }
        Ok(SqliteStmt {
            raw: stmt,
            conn: self,
        })
    }
}

pub struct TxGuard<'a> {
    conn: &'a SqliteConn,
    committed: bool,
}

impl<'a> TxGuard<'a> {
    pub fn commit(mut self) -> Result<(), RuntimeError> {
        self.conn.execute_batch(if self.conn.outer_transaction {
            "RELEASE ds_command;"
        } else {
            "COMMIT;"
        })?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for TxGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let _ = self.conn.execute_batch(if self.conn.outer_transaction {
                "ROLLBACK TO ds_command; RELEASE ds_command;"
            } else {
                "ROLLBACK;"
            });
        }
    }
}

pub struct SqliteStmt<'a> {
    raw: *mut sqlite3_stmt,
    conn: &'a SqliteConn,
}

impl Drop for SqliteStmt<'_> {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { sqlite3_finalize(self.raw) };
            self.raw = ptr::null_mut();
        }
    }
}

impl<'a> SqliteStmt<'a> {
    fn check_bind(&self, rc: c_int) -> Result<(), RuntimeError> {
        if rc == SQLITE_OK {
            Ok(())
        } else {
            Err(RuntimeError::Sqlite(format!(
                "bind failed ({rc}): {}",
                self.conn.last_error()
            )))
        }
    }

    pub fn bind_null(&mut self, idx: usize) -> Result<(), RuntimeError> {
        let rc = unsafe { sqlite3_bind_null(self.raw, idx as c_int) };
        self.check_bind(rc)
    }

    pub fn bind_i64(&mut self, idx: usize, val: i64) -> Result<(), RuntimeError> {
        let rc = unsafe { sqlite3_bind_int64(self.raw, idx as c_int, val) };
        self.check_bind(rc)
    }

    pub fn bind_opt_i64(&mut self, idx: usize, val: Option<i64>) -> Result<(), RuntimeError> {
        match val {
            Some(v) => self.bind_i64(idx, v),
            None => self.bind_null(idx),
        }
    }

    pub fn bind_f64(&mut self, idx: usize, val: f64) -> Result<(), RuntimeError> {
        let rc = unsafe { sqlite3_bind_double(self.raw, idx as c_int, val) };
        self.check_bind(rc)
    }

    pub fn bind_text(&mut self, idx: usize, val: &str) -> Result<(), RuntimeError> {
        let ptr = if val.is_empty() {
            b"".as_ptr() as *const c_char
        } else {
            val.as_ptr() as *const c_char
        };
        let rc = unsafe {
            sqlite3_bind_text(
                self.raw,
                idx as c_int,
                ptr,
                val.len() as c_int,
                sqlite_transient(),
            )
        };
        self.check_bind(rc)
    }

    pub fn bind_opt_text(&mut self, idx: usize, val: Option<&str>) -> Result<(), RuntimeError> {
        match val {
            Some(s) => self.bind_text(idx, s),
            None => self.bind_null(idx),
        }
    }

    pub fn bind_blob(&mut self, idx: usize, val: &[u8]) -> Result<(), RuntimeError> {
        let ptr = if val.is_empty() {
            b"".as_ptr() as *const c_void
        } else {
            val.as_ptr() as *const c_void
        };
        let rc = unsafe {
            sqlite3_bind_blob(
                self.raw,
                idx as c_int,
                ptr,
                val.len() as c_int,
                sqlite_transient(),
            )
        };
        self.check_bind(rc)
    }

    pub fn step_row(&mut self) -> Result<bool, RuntimeError> {
        let rc = unsafe { sqlite3_step(self.raw) };
        match rc {
            SQLITE_ROW => Ok(true),
            SQLITE_DONE => Ok(false),
            _ => Err(RuntimeError::Sqlite(format!(
                "step_row failed ({rc}): {}",
                self.conn.last_error()
            ))),
        }
    }

    pub fn step_done(&mut self) -> Result<(), RuntimeError> {
        let rc = unsafe { sqlite3_step(self.raw) };
        if rc == SQLITE_DONE || rc == SQLITE_ROW {
            Ok(())
        } else {
            Err(RuntimeError::Sqlite(format!(
                "step_done failed ({rc}): {}",
                self.conn.last_error()
            )))
        }
    }

    pub fn col_is_null(&self, col: usize) -> bool {
        unsafe { sqlite3_column_type(self.raw, col as c_int) == SQLITE_NULL }
    }

    pub fn col_i64(&self, col: usize) -> i64 {
        unsafe { sqlite3_column_int64(self.raw, col as c_int) }
    }

    pub fn col_opt_i64(&self, col: usize) -> Option<i64> {
        if self.col_is_null(col) {
            None
        } else {
            Some(self.col_i64(col))
        }
    }

    pub fn col_f64(&self, col: usize) -> f64 {
        unsafe { sqlite3_column_double(self.raw, col as c_int) }
    }

    pub fn col_text(&self, col: usize) -> String {
        let ptr = unsafe { sqlite3_column_text(self.raw, col as c_int) };
        let len = unsafe { sqlite3_column_bytes(self.raw, col as c_int) };
        if ptr.is_null() || len <= 0 {
            return String::new();
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
        String::from_utf8_lossy(slice).into_owned()
    }

    pub fn col_opt_text(&self, col: usize) -> Option<String> {
        if self.col_is_null(col) {
            None
        } else {
            Some(self.col_text(col))
        }
    }

    pub fn col_opt_blob(&self, col: usize) -> Option<Vec<u8>> {
        if self.col_is_null(col) {
            return None;
        }
        let ptr = unsafe { sqlite3_column_blob(self.raw, col as c_int) };
        let len = unsafe { sqlite3_column_bytes(self.raw, col as c_int) };
        if ptr.is_null() || len <= 0 {
            return Some(Vec::new());
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) };
        Some(slice.to_vec())
    }
}
