//! A run's hold on its analysis scope (decision 0547): a file beside the store, named by the run's acquisition and
//! locked while the run lives. It is what another process sees of a run that has not yet written anything: a
//! deletion or a stop of a scope a running analysis holds fails (`StoreError::InUse`), to be retried once the run
//! has finished, and the acquisition's number is taken here, not by a write to the store.
//!
//! ```text
//! store.sqlite.scopes/.gate      held by a run's start and by a deletion, one at a time: a start is wholly before
//!                                a deletion (which then sees its lease) or wholly after it (which then reads the
//!                                generation the deletion left). Its eight bytes keep the last number issued,
//!                                even when a run ends before its first write. Older stores have an empty gate.
//! store.sqlite.scopes/17         run 17's lease: its scope, its control generation, the generation its first
//!                                write creates (none there as it started); locked by the run, removed as it ends
//! ```
//!
//! A lease is made under a temporary name, locked, then linked to its number, so a lease is never seen unlocked
//! under its number while its run lives. One whose lock is free is a run that ended without removing it (a crash):
//! whoever finds it removes it.
//!
//! The lock is a lease's own (`hold`, `probe`, `let_go`), apart from the gate's: Unix's is advisory, so a lease's
//! record is read under it; Windows' (`LockFileEx`) bars every other handle from the bytes it covers, and std's covers
//! them all, so there a lease locks one byte far past its record instead, and the record stays readable.

#[cfg(not(target_family = "wasm"))]
use super::StoreError;
use super::StoreResult;
use std::path::Path;
#[cfg(not(target_family = "wasm"))]
use std::path::PathBuf;

/// What a lease records of its run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Held {
    pub acquisition: i64,
    pub scope: String,
    pub acquired_at: i64,
    /// Whether the run's first write creates the scope's generation (none was there when it started).
    pub create: bool,
    /// The generation it creates: its acquisition, or that of an earlier live lease that creates it too.
    pub generation: i64,
}

impl Held {
    fn text(&self) -> String {
        format!("{}\n{}\n{}\n{}\n", self.scope, self.acquired_at, u8::from(self.create), self.generation)
    }

    fn parse(acquisition: i64, text: &str) -> Option<Self> {
        let mut lines = text.lines();
        let scope = lines.next()?.to_owned();
        let acquired_at = lines.next()?.parse().ok()?;
        let create = lines.next()? == "1";
        let generation = lines.next()?.parse().ok()?;
        Some(Self { acquisition, scope, acquired_at, create, generation })
    }
}

/// A run's lease: removed, then unlocked, when it is dropped.
pub struct ScopeLease {
    #[cfg(not(target_family = "wasm"))]
    file: Option<std::fs::File>,
    #[cfg(not(target_family = "wasm"))]
    path: PathBuf,
    pub acquisition: i64,
}

impl Drop for ScopeLease {
    fn drop(&mut self) {
        #[cfg(not(target_family = "wasm"))]
        {
            let _ = std::fs::remove_file(&self.path);
            if let Some(file) = self.file.take() {
                let_go(&file);
            }
        }
    }
}

/// Locks a lease's file while its run lives (the module's last paragraph), waiting for it.
#[cfg(all(not(target_family = "wasm"), not(windows)))]
fn hold(file: &std::fs::File) -> std::io::Result<()> {
    file.lock()
}

/// Whether a lease's lock is free (its run has ended): `Ok` takes it.
#[cfg(all(not(target_family = "wasm"), not(windows)))]
fn probe(file: &std::fs::File) -> Result<(), std::fs::TryLockError> {
    file.try_lock()
}

/// Lets a lease's lock go.
#[cfg(all(not(target_family = "wasm"), not(windows)))]
fn let_go(file: &std::fs::File) {
    let _ = file.unlock();
}

/// The byte a lease locks on Windows: far past any record, which stays readable (Windows locks past a file's end).
#[cfg(windows)]
const LOCKED_BYTE: u64 = 1 << 62;

/// Windows: `LockFileEx` on `LOCKED_BYTE`, exclusive; `flags` adds `LOCKFILE_FAIL_IMMEDIATELY` for a probe.
#[cfg(windows)]
fn lock_byte(file: &std::fs::File, flags: u32) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{LOCKFILE_EXCLUSIVE_LOCK, LockFileEx};
    // SAFETY: OVERLAPPED is plain integers and a handle; zero is its empty value.
    let mut at: windows_sys::Win32::System::IO::OVERLAPPED = unsafe { std::mem::zeroed() };
    at.Anonymous.Anonymous.Offset = LOCKED_BYTE as u32;
    at.Anonymous.Anonymous.OffsetHigh = (LOCKED_BYTE >> 32) as u32;
    // SAFETY: the file's own handle, synchronous (std opens without FILE_FLAG_OVERLAPPED), so the call completes
    // before it returns and `at` outlives it.
    if unsafe { LockFileEx(file.as_raw_handle(), LOCKFILE_EXCLUSIVE_LOCK | flags, 0, 1, 0, &mut at) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(windows)]
fn hold(file: &std::fs::File) -> std::io::Result<()> {
    lock_byte(file, 0)
}

#[cfg(windows)]
fn probe(file: &std::fs::File) -> Result<(), std::fs::TryLockError> {
    use windows_sys::Win32::Foundation::{ERROR_IO_PENDING, ERROR_LOCK_VIOLATION};
    match lock_byte(file, windows_sys::Win32::Storage::FileSystem::LOCKFILE_FAIL_IMMEDIATELY) {
        Ok(()) => Ok(()),
        Err(e) if matches!(e.raw_os_error(), Some(c) if c == ERROR_LOCK_VIOLATION as i32 || c == ERROR_IO_PENDING as i32) => {
            Err(std::fs::TryLockError::WouldBlock)
        }
        Err(e) => Err(std::fs::TryLockError::Error(e)),
    }
}

#[cfg(windows)]
fn let_go(file: &std::fs::File) {
    use std::os::windows::io::AsRawHandle;
    // SAFETY: as in `lock_byte`.
    let mut at: windows_sys::Win32::System::IO::OVERLAPPED = unsafe { std::mem::zeroed() };
    at.Anonymous.Anonymous.Offset = LOCKED_BYTE as u32;
    at.Anonymous.Anonymous.OffsetHigh = (LOCKED_BYTE >> 32) as u32;
    // SAFETY: the file's own handle; unlocking a range it does not hold fails, harmlessly.
    unsafe { windows_sys::Win32::Storage::FileSystem::UnlockFileEx(file.as_raw_handle(), 0, 1, 0, &mut at) };
}

/// The leases' directory of the store at `store`.
#[cfg(not(target_family = "wasm"))]
fn directory(store: &Path) -> StoreResult<PathBuf> {
    // Resolve aliases, as the collection lock does, so every handle and process of a store meets the same leases.
    let mut path = dunce::canonicalize(store).map_err(StoreError::io("resolve", store))?.into_os_string();
    path.push(".scopes");
    let path = PathBuf::from(path);
    std::fs::create_dir_all(&path).map_err(StoreError::io("create folder", &path))?;
    Ok(path)
}

#[cfg(not(target_family = "wasm"))]
fn gate(dir: &Path) -> StoreResult<std::fs::File> {
    let path = dir.join(".gate");
    super::private_files::retry_held_file_io(|| std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&path))
        .map_err(StoreError::io("open", &path))
}

/// The leases in `dir`: each live one (its run holds it), and its number. A lease whose lock is free is removed.
#[cfg(not(target_family = "wasm"))]
fn leases(dir: &Path) -> StoreResult<Vec<Held>> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(StoreError::io("list", dir))?.flatten() {
        let Some(n) = entry.file_name().to_str().and_then(|s| s.parse::<i64>().ok()) else { continue };
        let Ok(file) = std::fs::File::open(entry.path()) else { continue };
        match probe(&file) {
            Ok(()) => {
                // Its run ended without removing it.
                let _ = std::fs::remove_file(entry.path());
                let_go(&file);
            }
            Err(std::fs::TryLockError::WouldBlock) => {
                let text = std::fs::read_to_string(entry.path()).unwrap_or_default();
                // A lease is written before it is linked under its number: a lease with no record is no run's.
                if let Some(held) = Held::parse(n, &text) {
                    out.push(held);
                }
            }
            Err(std::fs::TryLockError::Error(e)) => return Err(StoreError::io("probe lease", &entry.path())(e)),
        }
    }
    out.sort_by_key(|h| h.acquisition);
    Ok(out)
}

/// The highest acquisition a live lease of `store` holds (0 for none): what an acquisition the store numbers
/// itself (`analysis_scope::next_acquisition`) is above.
pub fn highest(store: &Path) -> i64 {
    #[cfg(not(target_family = "wasm"))]
    {
        directory(store).and_then(|dir| leases(&dir)).map_or(0, |l| l.last().map_or(0, |h| h.acquisition))
    }
    #[cfg(target_family = "wasm")]
    {
        let _ = store;
        0
    }
}

/// Whether a live lease of `store` holds `acquisition` (`None`: any).
pub fn live(store: &Path, acquisition: Option<i64>) -> bool {
    #[cfg(not(target_family = "wasm"))]
    {
        directory(store).and_then(|dir| leases(&dir)).is_ok_and(|l| l.iter().any(|h| acquisition.is_none_or(|a| h.acquisition == a)))
    }
    #[cfg(target_family = "wasm")]
    {
        let _ = (store, acquisition);
        false
    }
}

#[cfg(not(target_family = "wasm"))]
fn last_issued(gate: &mut std::fs::File, dir: &Path) -> StoreResult<i64> {
    use std::io::Read as _;
    let path = dir.join(".gate");
    let read = StoreError::io("read last lease", &path);
    if gate.metadata().map_err(read)?.len() == 0 {
        return Ok(0);
    }
    let mut bytes = [0; 8];
    gate.read_exact(&mut bytes).map_err(read)?;
    Ok(i64::from_le_bytes(bytes))
}

#[cfg(not(target_family = "wasm"))]
fn issue(gate: &mut std::fs::File, dir: &Path, held: &mut Held, shared: Option<i64>) -> StoreResult<()> {
    use std::io::{Seek as _, Write as _};
    // The same exclusive gate covers reading and reserving. No write to SQLite at run start.
    let number = held.acquisition.checked_add(1).ok_or_else(|| StoreError::Corrupt("scope acquisition overflow".into()))?;
    gate.rewind().and_then(|()| gate.write_all(&number.to_le_bytes())).map_err(StoreError::io("record last lease", &dir.join(".gate")))?;
    held.acquisition = number;
    held.generation = shared.unwrap_or(number);
    Ok(())
}

#[cfg(not(target_family = "wasm"))]
fn prepare_lease(dir: &Path, gate: &mut std::fs::File, held: &mut Held, shared: Option<i64>) -> StoreResult<(std::fs::File, tempfile::TempPath)> {
    use std::io::Write as _;
    issue(gate, dir, held, shared)?;
    let temp = super::private_files::retry_held_file_io(|| tempfile::Builder::new().prefix(".lease-").tempfile_in(dir))
        .map_err(StoreError::io("create lease in", dir))?;
    let (mut file, path) = temp.into_parts();
    file.write_all(held.text().as_bytes()).map_err(StoreError::io("write lease", &path))?;
    hold(&file).map_err(StoreError::io("lock lease", &path))?;
    Ok((file, path))
}

/// The lease numbers a start tries before it returns the last refusal.
#[cfg(not(target_family = "wasm"))]
const CANDIDATES: usize = 8;

#[cfg(not(target_family = "wasm"))]
fn link_lease(
    dir: &Path, gate: &mut std::fs::File, mut held: Held, shared: Option<i64>, windows: bool,
    mut link: impl FnMut(&Path, &Path) -> std::io::Result<()>,
) -> StoreResult<(ScopeLease, Option<i64>)> {
    // Each candidate has a different number. A denial on the folder itself must reach the caller.
    for i in 1..=CANDIDATES {
        let (file, temp) = prepare_lease(dir, gate, &mut held, shared)?;
        let n = held.acquisition;
        let path = dir.join(n.to_string());
        match link(&temp, &path) {
            Ok(()) => return Ok((ScopeLease { file: Some(file), path, acquisition: n }, held.create.then_some(held.generation))),
            Err(e) if i < CANDIDATES && super::base::name_taken(&e, windows) => let_go(&file),
            Err(e) => return Err(StoreError::naming(&temp, &path, e)),
        }
    }
    unreachable!("the last candidate returns its result")
}

#[cfg(not(target_family = "wasm"))]
fn acquire(
    dir: &Path, gate: &mut std::fs::File, scope: &str, acquired_at: i64,
    counter: impl FnOnce() -> StoreResult<i64>, plan: impl FnOnce() -> StoreResult<bool>,
) -> StoreResult<(ScopeLease, Option<i64>)> {
    let live = leases(dir)?;
    let last = last_issued(gate, dir)?.max(counter()?).max(live.last().map_or(0, |h| h.acquisition));
    let create = plan()?;
    // Two runs that create one scope create the same generation.
    let shared = live.iter().filter(|h| h.create && h.scope == scope).map(|h| h.generation).min();
    let held = Held { acquisition: last, scope: scope.to_owned(), acquired_at, create, generation: last };
    link_lease(dir, gate, held, shared, cfg!(windows), |a, b| std::fs::hard_link(a, b))
}

/// Takes a lease on `scope` for a run of `store`: `counter` reads the store's last acquisition, `plan` whether the
/// scope has no generation (the run's first write creates one); both are reads, made while the gate holds deletions
/// and other starts off. The acquisition is above the counter and above every live lease. Returns the lease and the
/// generation the run's first write creates (`None`: the scope has one).
pub fn take(
    store: &Path,
    scope: &str,
    acquired_at: i64,
    counter: impl FnOnce() -> StoreResult<i64>,
    plan: impl FnOnce() -> StoreResult<bool>,
) -> StoreResult<(ScopeLease, Option<i64>)> {
    #[cfg(not(target_family = "wasm"))]
    {
        let dir = directory(store)?;
        let mut gate = gate(&dir)?;
        gate.lock().map_err(StoreError::io("lock", &dir.join(".gate")))?;
        let result = acquire(&dir, &mut gate, scope, acquired_at, counter, plan);
        let _ = gate.unlock();
        result
    }
    #[cfg(target_family = "wasm")]
    {
        let _ = (store, scope, acquired_at);
        let n = counter()? + 1;
        let create = plan()?;
        Ok((ScopeLease { acquisition: n }, create.then_some(n)))
    }
}

#[cfg(all(test, not(target_family = "wasm")))]
mod tests {
    use super::*;

    #[test]
    fn an_unpublished_lease_keeps_its_number() {
        let store = tempfile::NamedTempFile::new().unwrap();
        let start = || take(store.path(), "run", 0, || Ok(0), || Ok(true)).unwrap().0.acquisition;
        let first = start();
        let next = start();
        std::fs::remove_dir_all(directory(store.path()).unwrap()).unwrap();
        assert!(next > first);
    }

    #[test]
    fn only_windows_passes_over_a_denied_lease_name() {
        for code in [5, 303] {
            let dir = tempfile::tempdir().unwrap();
            let first = dir.path().join("1");
            let tries = std::cell::Cell::new(0);
            let link = |a: &Path, b: &Path| {
                if b != first { return std::fs::hard_link(a, b); }
                tries.set(tries.get() + 1);
                Err(std::io::Error::from_raw_os_error(code))
            };
            let held = Held { acquisition: 0, scope: "run".into(), acquired_at: 0, create: true, generation: 0 };
            assert!(link_lease(dir.path(), &mut gate(dir.path()).unwrap(), held.clone(), None, false, link).is_err());
            tries.set(0);
            let (lease, generation) = link_lease(dir.path(), &mut gate(dir.path()).unwrap(), held, None, true, link).unwrap();
            assert_ne!(lease.path, first);
            assert_eq!(generation, Some(lease.acquisition));
            // The next number is tried at once: a retry of the taken one would wait for the removed file's last handle.
            assert_eq!(tries.get(), 1);
        }
    }

    #[test]
    fn a_full_lease_range_returns_the_last_collision() {
        let dir = tempfile::tempdir().unwrap();
        let held = Held { acquisition: 0, scope: "run".into(), acquired_at: 0, create: false, generation: 1 };
        for n in 1..=CANDIDATES {
            std::fs::write(dir.path().join(n.to_string()), []).unwrap();
        }
        let result = link_lease(dir.path(), &mut gate(dir.path()).unwrap(), held, None, false, |a, b| std::fs::hard_link(a, b));
        assert!(matches!(result, Err(StoreError::Io { path, .. }) if path == dir.path().join(CANDIDATES.to_string())));
    }
}

/// A deletion's hold: no run starts while it is held. `others` are the live leases the deletion does not touch.
pub struct Deleting {
    #[cfg(not(target_family = "wasm"))]
    gate: Option<std::fs::File>,
    pub others: Vec<Held>,
}

impl Drop for Deleting {
    fn drop(&mut self) {
        #[cfg(not(target_family = "wasm"))]
        if let Some(gate) = self.gate.take() {
            let _ = gate.unlock();
        }
    }
}

/// Holds runs' starts off for a deletion of `store`'s scopes, unless a live lease is one `touches` names: then the
/// deletion fails (`StoreError::InUse`), to be retried once that run has finished.
pub fn deleting(store: &Path, what: &str, touches: impl Fn(&Held) -> bool) -> StoreResult<Deleting> {
    #[cfg(not(target_family = "wasm"))]
    {
        let dir = directory(store)?;
        let gate = gate(&dir)?;
        // A start holds the gate for a few reads and a link; Windows handle refusals can keep it held for a few seconds.
        gate.lock().map_err(StoreError::io("lock", &dir.join(".gate")))?;
        let live = match leases(&dir) {
            Ok(live) => live,
            Err(e) => {
                let _ = gate.unlock();
                return Err(e);
            }
        };
        let (touched, others): (Vec<Held>, Vec<Held>) = live.into_iter().partition(|h| touches(h));
        if let Some(h) = touched.first() {
            let _ = gate.unlock();
            return Err(StoreError::InUse(format!(
                "{what}: analysis {} of {} is running; retry once it has finished",
                h.acquisition, h.scope
            )));
        }
        Ok(Deleting { gate: Some(gate), others })
    }
    #[cfg(target_family = "wasm")]
    {
        let _ = (store, what, touches);
        Ok(Deleting { others: Vec::new() })
    }
}
