//! Rust-only content-addressed storage for workspace source and syntax tapes.
//!
//! JavaScript does not receive connections, SQL, row identifiers, or hash lanes.
//! The code-rule runtime will call this module through coarse Rust operations.

// The store's base and its observer are the crates below (rerail-store-base, rerail-observe): the keys, ids, errors
// and payloads (`base.rs`), the atoms, the segments, the rows, the postings, the vocabulary, compression, the journal,
// the hazards, the scope leases and the private files, and the observer (`observe`), re-exported here.
pub use rerail_observe::content_store::*;
pub mod analysis_scope;
/// The atoms (rerail-atoms), at their old path.
pub use rerail_atoms as atoms;
mod atoms_store;
pub use atoms::{ProcessIds, StoreIds, Sym};
pub use atoms_store::{attach_atoms, install_atoms, install_kept_tables};
#[cfg(target_os = "macos")]
mod accel_models;
// Publication of the prefilter is wired into the scan in a later slice; until then only tests call it.
#[allow(dead_code)]
mod collection_guard;
pub use collection_guard::CollectionLease;
mod connection;
pub use connection::set_connection_functions;
mod corpus_runs;
#[cfg(not(any(windows, target_family = "wasm")))]
pub use connection::sqlite_on_jemalloc;
pub use connection::{flush_of, store_flush};
pub use corpus_runs::process_gone;
pub use corpus_runs::{CorpusKept, CorpusPass, CorpusPolicy};
pub use rerail_blocks::block::Flush;
mod as_fact_store;
mod derivation;
mod document_places;
pub use document_places::{DOCUMENT_WORDS, DocumentPlaces, PLACED_WORDS};
/// The demand's terminal matches' row estimate, a kept fact (t33 step 6).
mod estimates;
pub mod guest_keys;
mod held;
pub mod kept_facts;
mod object_segments;
mod objects;
/// The store as the observer and git below it reach it (`observer_store::base::STORE`), registered at load.
pub mod observer_store;
mod plan_set;
pub use objects::{ResidentFrames, TapeFrame};
/// G's positional search index (value and text streams), for G's literal anchors (O21).
#[cfg(any(test, feature = "test-hooks"))]
pub mod positional_search;
#[allow(dead_code)]
pub mod prefilter;
pub use atoms::atoms_dir;
pub use held::pack_dir;
pub use prefilter::TapePrefilter;
pub use private_files::check_mapped_folder;
mod archive;
mod publication;
pub use archive::{ARCHIVED, place_archived_tape_at};
mod reclamation;
pub use reclamation::Ageing;
pub mod record;
mod relationships;
mod results;
mod schema;
mod search_index;
pub mod secret_names;
mod snapshots;
#[cfg(test)]
pub(crate) mod test_support;
#[cfg(test)]
mod tests;
mod tree_diff;
pub mod upkeep;
mod workspaces;
pub mod write_back;

pub use connection::BusyRetries;
pub use connection::OperationDeadline;
pub use derivation::{
    ABSENT, Binding, Derivation, DerivationInput, DerivationRecord, StoredDerivation,
};
pub use held::forget_snapshot as forget_held_snapshot;
pub use held::{MemoBlob, MemoPut, MemoRow, Rel as KeptRel, Stored as KeptStored, local_space};
pub use object_segments::{
    ObjectBytes, ObjectFrame, ObjectMaps, QueuedTape, SourcePlace, TapeBytes, TapeHeld, copy_beside,
};
pub use plan_set::FactsPlanSet;
pub use schema::STORE_FILE_NAME;
pub use tree_diff::{TreeChange, TreeDiff};

#[cfg(any(test, feature = "test-hooks"))]
pub use connection::{
    BUSY_ATTEMPT_HOOK, BUSY_DEADLINE_OVERRIDE, BUSY_TIMEOUT_OVERRIDE, BUSY_WAIT_HOOK,
    operation_waited,
};
#[cfg(any(test, feature = "test-hooks"))]
pub use snapshots::AFTER_GIT_TREE_TRANSACTION;

use connection::{ThreadConnection, retry_busy};
pub use results::WorkspaceResults;
use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};
#[cfg(any(test, feature = "test-hooks"))]
use std::sync::atomic::AtomicUsize;

pub struct ContentStore {
    database_path: PathBuf,
    connection: ThreadConnection,
    compression_level: i32,
    /// This process's atoms of the store (atoms.rs, decision 0049), shared with the planner's symbols.
    atoms: std::sync::Arc<atoms::Atoms>,
    /// What pushes wrote, held for the waves that read it (`working_set`, decision 0024 §5).
    working_set: working_set::WorkingSet,
    /// On the writer's handle, the run whose wave it applies (`write_back::Wave`; 0: none): decision 0306's named sources.
    applying: parking_lot::Mutex<(u64, Option<std::sync::Arc<write_back::Writer>>)>,
    /// The store's writer, shared by its handles in this process (`write_back`, decision 0102); `None` for the
    /// writer's own handle, which writes at once.
    write_back: Option<std::sync::Arc<write_back::Writer>>,
    /// This handle's shared collection lease (`hold_collection`): a file lock, which WASI has not.
    #[cfg(not(target_family = "wasm"))]
    lease: std::sync::Arc<collection_guard::SharedLease>,
    /// How long an ended store session's data is kept (decision 0450 step 3).
    session_ageing: reclamation::SessionAgeing,
    /// An in-memory store's own folder, which its path names and its side folders (`.facts`, `.objects`, ...) are made
    /// in: none for a store on disk, whose folders are beside its file.
    own_folder: Option<std::sync::Arc<OwnFolder>>,
    #[cfg(any(test, feature = "test-hooks"))]
    git_tree_lookup_count: AtomicUsize,
    #[cfg(any(test, feature = "test-hooks"))]
    git_tree_write_count: AtomicUsize,
    #[cfg(any(test, feature = "test-hooks"))]
    git_tree_transactions: AtomicUsize,
}

/// A private folder of an in-memory store's own in the system's temporary folder, removed with the store's last handle.
struct OwnFolder {
    path: PathBuf,
}

/// One private parent per process. A store releases its folder, never its number: on Windows the
/// name can stay occupied until the last reader closes a handle. A normal exit removes the parent.
struct MemoryParent {
    owner: u32,
    path: PathBuf,
    next: std::sync::atomic::AtomicU64,
}

// Match process-liveness.ts: field 22 after the parenthesized command, in hundredths since boot.
#[cfg(target_os = "linux")]
fn start_ticks() -> Option<u128> {
    let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
    stat.rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(19)?
        .parse()
        .ok()
}

#[cfg(target_os = "linux")]
fn process_start_ms() -> Option<u128> {
    let uptime = std::fs::read_to_string("/proc/uptime").ok()?;
    let seconds: f64 = uptime.split_whitespace().next()?.parse().ok()?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    let boot = now.as_millis().checked_sub((seconds * 1000.0) as u128)?;
    start_ticks().map(|ticks| boot + ticks * 10)
}

#[cfg(not(target_os = "linux"))]
fn process_start_ms() -> Option<u128> {
    let start = rerail_prof::code_rule_dsl::logic::profile::life::started()?;
    Some(
        start
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_millis(),
    )
}

/// Where a process keeps its parent: `MemoryParent::shared` holds the process's own.
type ParentSlot = parking_lot::Mutex<Option<std::sync::Arc<MemoryParent>>>;

impl MemoryParent {
    /// The process's parent. `gone` is a parent whose folder a create found missing (a temporary-folder cleaner can
    /// remove it under a process that runs for days): while the process still holds that one, a new one replaces it.
    fn shared(gone: Option<&std::sync::Arc<Self>>) -> StoreResult<std::sync::Arc<Self>> {
        static PARENT: ParentSlot = parking_lot::Mutex::new(None);
        #[cfg(any(unix, windows))]
        extern "C" fn remove_parent() {
            // An exit handler can run in a forked child. Never remove its parent's files.
            if let Some(parent) = PARENT.try_lock()
                && let Some(own) = parent.as_ref().filter(|p| p.owner == std::process::id())
            {
                let _ = std::fs::remove_dir_all(&own.path);
            }
        }
        let (parent, first) = Self::held(&PARENT, &std::env::temp_dir(), gone)?;
        // The handler removes whichever parent the process holds at exit, so a replacement registers none.
        #[cfg(any(unix, windows))]
        if first {
            // SAFETY: the callback accesses only process-lifetime state. If registration fails,
            // leave the private folder to the daemon's dead-owner sweep, as after a crash.
            unsafe { libc::atexit(remove_parent) };
        }
        #[cfg(not(any(unix, windows)))]
        let _ = first;
        Ok(parent)
    }

    /// The slot's parent for this process, made in `temp` when the slot holds none of this process's or holds `gone`.
    /// The flag is true when the slot held none of this process's before: its first parent, or a forked child's.
    fn held(
        slot: &ParentSlot,
        temp: &Path,
        gone: Option<&std::sync::Arc<Self>>,
    ) -> StoreResult<(std::sync::Arc<Self>, bool)> {
        let owner = std::process::id();
        let mut parent = slot.lock();
        let own = parent.as_ref().filter(|p| p.owner == owner);
        let first = own.is_none();
        if let Some(existing) = own.filter(|p| !gone.is_some_and(|g| std::sync::Arc::ptr_eq(g, *p)))
        {
            return Ok((existing.clone(), false));
        }
        // Zero means the start is unknown. Cleanup then requires the pid to be gone.
        let prefix = format!(
            "rerail-memory-store-{owner}-{}-",
            process_start_ms().unwrap_or(0)
        );
        let path =
            Self::create(temp, &prefix).map_err(StoreError::io("create store parent in", temp))?;
        let made = std::sync::Arc::new(Self {
            owner,
            path,
            next: 0.into(),
        });
        *parent = Some(made.clone());
        Ok((made, first))
    }

    #[cfg(not(target_family = "wasm"))]
    fn create(temp: &Path, prefix: &str) -> std::io::Result<PathBuf> {
        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
        // Cleanup recognizes exactly six random characters after the owner's start.
        Ok(builder
            .prefix(prefix)
            .rand_bytes(6)
            .tempdir_in(temp)?
            .keep())
    }

    #[cfg(target_family = "wasm")]
    fn create(temp: &Path, prefix: &str) -> std::io::Result<PathBuf> {
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let path = temp.join(format!(
            "{prefix}{:06x}",
            (suffix ^ (suffix >> 24)) & 0xff_ffff
        ));
        std::fs::create_dir(&path)?;
        Ok(path)
    }

    fn candidate(&self, n: u64) -> PathBuf {
        self.path.join(n.to_string())
    }
}

impl OwnFolder {
    fn make() -> StoreResult<Self> {
        Self::make_from(MemoryParent::shared)
    }

    /// A folder in the parent `parent` gives. When the create finds that parent missing, it asks for a new parent
    /// once and makes the folder there; a second miss reaches the caller.
    fn make_from(
        parent: impl Fn(
            Option<&std::sync::Arc<MemoryParent>>,
        ) -> StoreResult<std::sync::Arc<MemoryParent>>,
    ) -> StoreResult<Self> {
        let first = parent(None)?;
        match Self::make_in(&first) {
            Err(StoreError::Io { error, .. }) if error.kind() == std::io::ErrorKind::NotFound => {
                Self::make_in(parent(Some(&first))?.as_ref())
            }
            made => made,
        }
    }

    fn make_in(parent: &MemoryParent) -> StoreResult<Self> {
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        Self::choose(parent, cfg!(windows), |path| builder.create(path))
    }

    fn choose(
        parent: &MemoryParent,
        windows: bool,
        create: impl Fn(&Path) -> std::io::Result<()>,
    ) -> StoreResult<Self> {
        // Try distinct names only. A permission error on the parent must still reach the caller.
        const CANDIDATES: usize = 8;
        for i in 1..=CANDIDATES {
            let n = parent
                .next
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let path = parent.candidate(n);
            match create(&path) {
                Ok(()) => return Ok(Self { path }),
                Err(e) if i < CANDIDATES && name_taken(&e, windows) => continue,
                Err(e) => return Err(StoreError::io("create folder", &path)(e)),
            }
        }
        unreachable!("the last candidate returns its result")
    }
}

#[test]
fn successive_ephemeral_stores_have_different_folders() {
    let folder = || {
        ContentStore::open_ephemeral()
            .unwrap()
            .database_path
            .parent()
            .unwrap()
            .to_owned()
    };
    assert_ne!(folder(), folder());
}

#[test]
fn a_store_folder_is_made_after_a_cleaner_removed_its_parent() {
    let temp = tempfile::tempdir().unwrap();
    let slot = ParentSlot::default();
    let make = || OwnFolder::make_from(|gone| Ok(MemoryParent::held(&slot, temp.path(), gone)?.0));
    let first = make().unwrap();
    std::fs::remove_dir_all(first.path.parent().unwrap()).unwrap();
    assert!(make().unwrap().path.is_dir());
}

#[cfg(not(windows))]
#[test]
fn only_windows_skips_a_name_a_removed_folder_holds() {
    let tmp = tempfile::tempdir().unwrap();
    let parent = || MemoryParent {
        owner: std::process::id(),
        path: tmp.path().to_owned(),
        next: 0.into(),
    };
    let first = parent().candidate(0);
    for code in [303, 5] {
        let create = |path: &Path| {
            if path == first {
                Err(std::io::Error::from_raw_os_error(code))
            } else {
                std::fs::create_dir(path)
            }
        };
        assert!(OwnFolder::choose(&parent(), false, create).is_err());
        let made = OwnFolder::choose(&parent(), true, create);
        assert_ne!(made.unwrap().path, first, "os error {code}");
    }
}

#[cfg(any(unix, windows))]
#[test]
fn normal_exit_removes_the_memory_store_parent() {
    // Only process exit runs the cleanup. Use the same test binary and a private temporary root.
    const CHILD: &str = "RERAIL_TEST_STORE_EXIT";
    if let Some(root) = std::env::var_os(CHILD) {
        // A store folder its drop never removed, holding a file, as a store still open at exit leaves it.
        let folder = std::mem::ManuallyDrop::new(OwnFolder::make().unwrap());
        std::fs::write(folder.path.join("source"), b"text").unwrap();
        let parent = folder.path.parent().unwrap();
        std::fs::write(Path::new(&root).join("parent"), parent.to_str().unwrap()).unwrap();
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "content_store::normal_exit_removes_the_memory_store_parent",
        ])
        .env(CHILD, root.path())
        .env("TMPDIR", root.path())
        .env("TMP", root.path())
        .env("TEMP", root.path())
        .output()
        .unwrap();
    assert!(child.status.success(), "{child:?}");
    let parent = std::fs::read_to_string(root.path().join("parent")).unwrap();
    assert!(!Path::new(&parent).try_exists().unwrap(), "left {parent}");
}

#[cfg(all(test, windows))]
fn pending_delete(path: &Path) -> std::fs::File {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, FileDispositionInfo, SetFileInformationByHandle,
    };

    let held = std::fs::OpenOptions::new()
        .access_mode(DELETE)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .unwrap();
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: held owns the handle throughout the call and info has the requested disposition layout and size.
    let set = unsafe {
        SetFileInformationByHandle(
            held.as_raw_handle(),
            FileDispositionInfo,
            std::ptr::from_ref(&info).cast(),
            std::mem::size_of_val(&info) as u32,
        )
    };
    assert_ne!(set, 0, "{}", std::io::Error::last_os_error());
    held
}

#[cfg(windows)]
#[test]
fn a_delete_pending_lease_does_not_stop_the_next_run() {
    let dir = tempfile::tempdir().unwrap();
    let store = dir.path().join("store");
    std::fs::write(&store, []).unwrap();
    let leases = dir.path().join("store.scopes");
    std::fs::create_dir(&leases).unwrap();
    let first = leases.join("1");
    std::fs::write(&first, []).unwrap();
    let _held = pending_delete(&first);
    let (lease, _) = scope_lease::take(&store, "run", 0, || Ok(0), || Ok(true)).unwrap();
    assert_ne!(lease.acquisition, 1);
}

#[cfg(windows)]
#[test]
fn delete_pending_sqlite_files_do_not_prevent_writes() {
    // An in-memory database has no actual side files: we control both names.
    let store = ContentStore::open_ephemeral().unwrap();
    let before = store.capacity().unwrap().bytes;
    for suffix in ["-wal", "-shm"] {
        let path = PathBuf::from(format!("{}{suffix}", store.database_path.display()));
        std::fs::write(&path, b"log").unwrap();
        let _held = pending_delete(&path);
        assert_eq!(store.capacity().unwrap().bytes, before);
    }
}

#[cfg(windows)]
#[test]
fn a_delete_pending_folder_does_not_stop_the_next_store() {
    let tmp = tempfile::tempdir().unwrap();
    let parent = MemoryParent {
        owner: std::process::id(),
        path: tmp.path().to_owned(),
        next: 0.into(),
    };
    let first = parent.candidate(0);
    std::fs::create_dir(&first).unwrap();
    let _held = pending_delete(&first);
    let folder = OwnFolder::make_in(&parent).unwrap();
    assert_ne!(folder.path, first);
    assert!(folder.path.is_dir());
}

impl Drop for OwnFolder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

impl Drop for ContentStore {
    /// Appends the atoms still pending (decision 0049 §4.3); another handle or the next open
    /// writes them if this fails, and nothing durable names them meanwhile. The store's last
    /// handle then closes the process's connections to its file: the arena outlives it (the
    /// planner's symbols keep it), its file stays closed until next read.
    fn drop(&mut self) {
        // With a writer, the atoms are its to write: every handle shares them, and its batch's commit appends them (a
        // handle dropped inside a wave writes nothing). The queued writes first: they may name atoms this handle holds.
        if self.write_back.is_some() {
            if self.atoms.flush_wanted() {
                self.queue_atoms("the atoms at a handle's close");
            }
            // Pending after the check (another thread's, an instant later): the writer's next batch appends them, or
            // the next open (nothing durable names them meanwhile). Written here, a handle with a writer that found
            // none pending, then some, wrote them where it was dropped: a kept gather's job inside another run's waves,
            // which `RERAIL_SQL_STRICT` refused.
            self.end_writer();
            self.atoms.yield_if_wanted();
        } else if self.atoms.flush_wanted()
            && let Err(error) = self.immediate_transaction(|_| Ok(()))
        {
            eprintln!("rerail: atoms: writing the pending atoms at close failed: {error}");
        }
        // Either way the handle closes: the writer's job runs on its own handle (`sibling`), which keeps the store
        // open until the job is done. A handle left uncounted kept every connection to its store open for good.
        if self.connection.close() {
            self.atoms.release_reader();
        }
    }
}

impl ContentStore {
    /// The process forgets the store at `path`, closed and about to be deleted while the process goes on (a test's
    /// own): its upkeep jobs, what it read of it to hold in memory (its kept blocks' rows and memo entries, decision 0104) and its identity. Held
    /// past the store's life, each is memory no run reads again, and a job's connection held the deleted file open.
    pub fn forget(path: &Path) {
        // Its upkeep jobs first: one holds a read connection on the file.
        rerail_accel::upkeep::forget_file(path);
        observe::forget(path);
        kept_facts::forget_mapped(path);
        held::forget_snapshot(&path.to_string_lossy());
        atoms::forget_identity(&path.to_string_lossy());
        connection::release_all_at(path);
    }

    /// Releases cached observers, mapped kept spaces, snapshots, and idle connections for `path` in the active
    /// shared state without disturbing other workspaces' shared state or process-wide atom identities.
    pub fn release_shared_state(path: &Path) {
        observe::forget(path);
        kept_facts::forget_mapped(path);
        held::forget_snapshot(&path.to_string_lossy());
        connection::release_all_at(path);
    }

    /// Flushes and drops every observer and closes every idle connection in the active shared state (called before
    /// clearing a closed workspace's `Shared` object).
    pub fn release_all_shared_state() {
        observe::forget_all();
        connection::release_all_in_shared();
    }

    /// Retires upkeep jobs, observers, mapped kept spaces, held snapshots, and idle connections for every store
    /// under `directory` (plus cached Git workspaces under `directory` on other observers) so Windows can rename or
    /// delete `directory`.
    pub fn forget_under(directory: &Path) {
        rerail_accel::upkeep::retire_files_under(directory);
        observe::forget_under(directory);
        kept_facts::forget_mapped_under(directory);
        held::forget_snapshots_under(directory);
        connection::release_under(directory);
    }

    /// Whether this handle was opened by [`Self::open_ephemeral`] (an in-memory SQLite store).
    pub fn is_ephemeral(&self) -> bool {
        self.own_folder.is_some()
    }

    /// A handle of the same store for the writer's thread (`write_back`): the same atoms, caches of its own, no writer
    /// (it writes at once) and each job's holder.
    fn sibling(&self) -> ContentStore {
        ContentStore {
            database_path: self.database_path.clone(),
            connection: ThreadConnection::new(
                self.database_path.clone(),
                self.connection.identity(),
                self.connection.flush(),
            ),
            compression_level: self.compression_level,
            atoms: std::sync::Arc::clone(&self.atoms),
            working_set: working_set::WorkingSet::default(),
            applying: parking_lot::Mutex::new((0, None)),
            write_back: None,
            session_ageing: self.session_ageing.clone(),
            own_folder: self.own_folder.clone(),
            #[cfg(not(target_family = "wasm"))]
            lease: Default::default(),
            #[cfg(any(test, feature = "test-hooks"))]
            git_tree_lookup_count: AtomicUsize::new(0),
            #[cfg(any(test, feature = "test-hooks"))]
            git_tree_write_count: AtomicUsize::new(0),
            #[cfg(any(test, feature = "test-hooks"))]
            git_tree_transactions: AtomicUsize::new(0),
        }
    }

    /// The store's RAM working set (`working_set`, decision 0024 §5).
    pub fn working_set(&self) -> &working_set::WorkingSet {
        &self.working_set
    }

    pub fn open(path: &Path) -> StoreResult<Self> {
        Self::open_with(path, true)
    }

    /// A store opened beside the run's own (the rule images', decision 0264): as `open`, but the Neural Engine's
    /// models stay the run's store's.
    pub fn open_images(path: &Path) -> StoreResult<Self> {
        Self::open_with(path, false)
    }

    fn open_with(path: &Path, models: bool) -> StoreResult<Self> {
        // A store this thread holds open already: its identity read and its schema checked as it opened, the file at
        // the path still the one its connection opened (`connection::held_here`). A run opened its store by its path
        // six times (its phases, its cone, its choices), each a connection opened, configured and its schema read.
        if let Some(identity) = connection::held_here(path) {
            rerail_prof::count("store.opened_held", 1);
            let flush = connection::store_flush()?;
            Self::models_of(path, models);
            return Ok(Self::with_connection(
                path.to_path_buf(),
                ThreadConnection::new(path.to_path_buf(), identity, flush),
                atoms::Atoms::for_database(path, Some(identity)),
                Some(write_back::register_store(path, identity)),
            ));
        }
        // Create the database with mode 0600 before SQLite copies its mode to the WAL.
        private_files::prepare(path).map_err(StoreError::io("prepare database", path))?;
        let before = connection::file_key(path);
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_FULL_MUTEX;
        rerail_prof::count("store.opened", 1);
        let mut connection = Connection::open_with_flags(path, flags)?;
        let flush = connection::store_flush()?;
        // Only creating or migrating the schema takes the write lock (`initialize`).
        let (identity, found) = retry_busy(&mut BusyRetries::default(), || {
            Self::initialize_found(&mut connection, flush)
        })?;
        // Configured as a runtime connection (`initialize` runs `configure_connection`) over the store's atoms, when
        // the store was found as it is (`initialize_found`): this thread's connection to it, not closed for the
        // thread's first read to open another.
        let thread = ThreadConnection::new(path.to_path_buf(), identity, flush);
        if found {
            let after = connection::file_key(path);
            thread.seed(connection, before.filter(|b| Some(*b) == after));
        }
        Self::models_of(path, models);
        // A store created again at its path has atoms and a writer of its own too.
        Ok(Self::with_connection(
            path.to_path_buf(),
            thread,
            atoms::Atoms::for_database(path, Some(identity)),
            Some(write_back::register_store(path, identity)),
        ))
    }

    /// Compiled Neural Engine models are facts of the store at `path` (decision 0098 §3), unless `models` is false.
    fn models_of(path: &Path, models: bool) {
        #[cfg(target_os = "macos")]
        if models {
            rerail_accel::ane::set_store(std::sync::Arc::new(accel_models::StoreModels::new(path)));
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (path, models);
    }

    /// The scratch store for fact-only evaluation with the durable cache disabled: in memory, so nothing is flushed
    /// (decision 0481's `none`).
    pub fn open_ephemeral() -> StoreResult<Self> {
        let mut connection = Connection::open_in_memory()?;
        let atoms = atoms::Atoms::ephemeral();
        atoms::Atoms::share_memory(&connection, std::sync::Arc::clone(&atoms))?;
        let flush = connection::store_flush()?;
        let identity = Self::initialize(&mut connection, flush)?;
        // Its path is its own folder's: what is kept beside a store (its kept facts, objects and memo) and what the
        // process keys by a store's path (its bound kept spaces, its snapshots) is then this store's alone. Named
        // `:memory:`, every in-memory store shared one folder in the working directory, and each one's write swept away
        // the files another's rows named.
        let folder = OwnFolder::make()?;
        let mut store = Self::with_connection(
            folder.path.join("store"),
            ThreadConnection::memory(connection, identity, flush),
            atoms,
            None,
        );
        store.own_folder = Some(std::sync::Arc::new(folder));
        Ok(store)
    }

    fn with_connection(
        database_path: PathBuf,
        connection: ThreadConnection,
        atoms: std::sync::Arc<atoms::Atoms>,
        write_back: Option<std::sync::Arc<write_back::Writer>>,
    ) -> Self {
        Self {
            database_path,
            connection,
            compression_level: DEFAULT_COMPRESSION_LEVEL,
            atoms,
            working_set: working_set::WorkingSet::default(),
            applying: parking_lot::Mutex::new((0, None)),
            write_back,
            session_ageing: reclamation::SessionAgeing::default(),
            own_folder: None,
            #[cfg(not(target_family = "wasm"))]
            lease: Default::default(),
            #[cfg(any(test, feature = "test-hooks"))]
            git_tree_lookup_count: AtomicUsize::new(0),
            #[cfg(any(test, feature = "test-hooks"))]
            git_tree_write_count: AtomicUsize::new(0),
            #[cfg(any(test, feature = "test-hooks"))]
            git_tree_transactions: AtomicUsize::new(0),
        }
    }

    /// Drop process-local read caches and close every thread's idle connection to the store, with
    /// its SQLite page and statement caches. Call this only when a workspace has released its
    /// resident documents: an active apply benefits from the caches, while an inactive one should
    /// not retain an arena or SQLite page cache. Connections reopen on the next read.
    pub fn release_memory(&self) -> StoreResult<()> {
        self.connection.release_all();
        Ok(())
    }
}
/// A stored tape whose search index is not built yet, with what building it reads.
pub struct UnindexedTape {
    pub tape: TapeId,
    /// The workspace's grammar id (`workspace::grammar_id`, or a derived document's
    /// `workspace::document_grammar_id`).
    pub grammar: i64,
    /// The source and the tape, read in place in their segments.
    pub source: ObjectBytes,
    pub image: ObjectBytes,
}

#[derive(Clone, Debug)]
pub struct StoredLocalResult {
    pub candidate: CandidateClause,
    /// The result's bytes where its entry holds them, mapped (`results.rs`).
    pub bytes: ObjectBytes,
}

/// The store handles open on the database at `path` in this process, and the thread connections to it still open.
#[cfg(any(test, feature = "test-hooks"))]
pub fn holding(path: &Path) -> (usize, usize) {
    connection::holding(path)
}

/// The workspace a snapshot publication registers over the snapshot it records, keyed by `root`.
#[derive(Clone, Copy, Debug)]
pub struct WorkspaceRegistration<'a> {
    pub root: &'a str,
    pub repository: &'a str,
    pub owner: &'a str,
    pub generation: i64,
    /// How long the lease lasts, measured from the registration itself: publication before it
    /// may take any time.
    pub lease_seconds: i64,
}
