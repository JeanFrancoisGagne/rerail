//! Segments (decision 0295 §1, §3–§4): the store's deferred writes at rest, in files of mapped pages beside it.
//!
//! A segment is a frozen journal block (`rerail_blocks::journal`): entries one after another at 64 bytes, and a table
//! of them (each one's document key, digest and range). The producer writes it (`SegmentWriter`: on its own thread,
//! into a deferrable lease of the pool, each entry written in place by its maker), seals it, and hands it to the
//! store's writer (`SealedSegments`), which writes it back (`Sealed::write_back`), inserts the rows that point at its
//! entries, and once they commit renames it to its number (`SealedSegments::name`). Readers read an entry where it is
//! (`SegmentBytes`), in the producer's mapping or, from a row, in the segment's file mapped (`SegmentMaps`). The memo's
//! entries (`memo_pack`) and the frames (`frames`) are kept this way, each kind in a directory of its own.

use super::Cached as _;
use super::{StoreError, StoreResult};
use rerail_blocks::block::{Frozen, kind};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// An entry's bytes where they are: a range of its segment, mapped (or, for bytes not stored, a block of their own).
#[derive(Clone)]
pub struct SegmentBytes {
    block: Frozen,
    at: usize,
    len: usize,
}

impl SegmentBytes {
    #[inline]
    pub fn bytes(&self) -> &[u8] {
        self.block.bytes(self.at, self.at + self.len)
    }
    /// The segment's block, and the range's offset in it.
    pub fn block(&self) -> (&Frozen, usize) {
        (&self.block, self.at)
    }
    pub fn len(&self) -> usize {
        self.len
    }
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
    /// The `len` bytes at `at` of these, read where they lie: one of an entry's parts (a workspace's clause result).
    pub fn range(&self, at: usize, len: usize) -> Option<SegmentBytes> {
        (at.checked_add(len)? <= self.len).then(|| SegmentBytes { block: self.block.clone(), at: self.at + at, len })
    }
    /// An entry of `len` bytes alone, in a block of its own (a test's entry, an entry not stored), written where it
    /// is read by `write`, as a segment's entry is by its maker (`SegmentWriter::put`).
    pub fn made(len: usize, write: impl FnOnce(&mut [u8])) -> SegmentBytes {
        let block = rerail_blocks::alloc::host(kind::JOURNAL, rerail_blocks::journal::reserve_for(1, std::iter::once(len), ALIGN).next_multiple_of(rerail_blocks::block::PAGE));
        rerail_blocks::journal::init(&block, 1);
        let at = rerail_blocks::journal::place(&block, len, ALIGN, 0, 0).expect("room for the one entry it was sized for");
        // SAFETY: `at..at + len` was just placed in the block, for this entry alone.
        write(unsafe { std::slice::from_raw_parts_mut(block.ptr::<u8>(at), len) });
        SegmentBytes { block: block.freeze(), at, len }
    }
}

impl std::fmt::Debug for SegmentBytes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SegmentBytes({} bytes at {})", self.len, self.at)
    }
}

/// An entry's alignment in a segment: 0239's images are read at 16 bytes; 64 keeps each on its own cache lines.
pub const ALIGN: usize = 64;

/// Where an entry is, as a row names it: its segment's number, its offset and length.
#[derive(Clone, Copy)]
pub struct Place {
    pub seg: i64,
    pub at: u64,
    pub len: usize,
}

/// The bytes of the file at `path`, 0 where there is none: what a row of the store's files (a segment, an atoms block,
/// a space's kept facts) records of its file when it names it (`bytes`), and the store's disk budget sums
/// (`store_bytes`, kept by the tables' triggers). Its length, not its allocated blocks: a block written through its
/// mapping takes none until the OS writes it back, so its allocation read at a commit said 0 for a 12 MB atoms block,
/// and the length is what the file holds or reserved.
pub fn file_bytes(path: &Path) -> u64 {
    std::fs::metadata(path).map_or(0, |m| m.len())
}

/// The file of segment `seg` in `dir`.
pub(super) fn segment_path(dir: &Path, seg: i64) -> PathBuf {
    dir.join(format!("{seg}.seg"))
}

/// The segments of a kind (`memo_packs`, `object_segments`) the store keeps before compaction merges
/// them, whatever their bytes. A process maps each segment it reads, and the frames a run reads before its first wave
/// are every frame of the store (decision 0104): a process's mappings are about the store's segments, and mappings are
/// a bounded resource (Linux allows 65,530 a process). The bytes bound no count: writes whose entries stay named (a new
/// root's frames, files never parsed again) each left one more segment. Past the budget, the next collection pass that
/// compacts (the passes that compact by bytes) merges all but the oldest half of the budget (`retired`): its cost is
/// the named bytes of those segments, about half the kind's, in one write transaction.
pub const SEGMENT_BUDGET: usize = 1024;

/// A kind's segments as compaction weighs them: their bytes, the bytes their rows name, and their numbers, oldest
/// first.
pub struct SegmentUse {
    pub held: u64,
    pub named: u64,
    pub numbers: Vec<i64>,
}

/// The oldest segment compaction retires, of a kind's `usage`: it and every newer one are merged into one numbered
/// after them all (`merge`), so the order of the kind's entries, which the memo reads from their segments' numbers (its
/// newest first), is kept. Every one where the bytes no row names are at least `floor` and half of the bytes (the space
/// freed pays for the copy); else, past `budget` segments, all but the oldest half of the budget. `None`: no
/// compaction is due.
pub fn retired(usage: &SegmentUse, floor: u64, budget: usize) -> Option<i64> {
    let SegmentUse { held, named, numbers } = usage;
    if *held >= floor && held.saturating_sub(*named) >= held / 2 {
        return numbers.first().copied();
    }
    numbers.get(budget / 2).copied().filter(|_| numbers.len() > budget)
}

/// A kind of segment, as compaction finds and merges it: the table that numbers its segments and the column, and the
/// directory of their files.
pub struct SegmentKind<'a> {
    pub table: &'static str,
    pub column: &'static str,
    pub dir: &'a Path,
}

/// `next`, or, where a file holds `path` (its name), one after the highest number `number` reads in the names of
/// `dir`'s files. A batch that rolls back after naming its files leaves them with no row, and a reader may still map
/// one: a new file never takes such a number, and publication never replaces a file (`publish`).
pub fn free_number(dir: &Path, next: i64, path: &Path, number: impl Fn(&str) -> Option<i64>) -> StoreResult<i64> {
    if !occupied(std::fs::symlink_metadata(path).map(drop), cfg!(windows))? {
        return Ok(next);
    }
    Ok(highest_number(dir, next, number)? + 1)
}

/// The highest of `from` and every number `number` reads in the names of `dir`'s files.
fn highest_number(dir: &Path, from: i64, number: impl Fn(&str) -> Option<i64>) -> StoreResult<i64> {
    let mut last = from;
    for entry in std::fs::read_dir(dir)? {
        if let Some(n) = entry?.file_name().to_str().and_then(&number) {
            last = last.max(n);
        }
    }
    Ok(last)
}

/// Whether a stat of a name says a file holds it: one is there, or a removed one is going away (`going_away`).
fn occupied(stat: std::io::Result<()>, windows: bool) -> StoreResult<bool> {
    match stat {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) if going_away(&e, windows) => Ok(true),
        Err(e) => Err(e.into()),
    }
}

/// Whether a stat's error `e` is one Windows (`windows`) may give for a name a removed file still holds: a file removed
/// while a handle to it is open can keep its name until the last handle closes, and a stat of that name can then fail
/// with ERROR_ACCESS_DENIED or ERROR_DELETE_PENDING, or answer from the name's folder entry. ERROR_ACCESS_DENIED also
/// answers a name this account may not open, which the error does not tell apart: either way a file holds the name.
pub fn going_away(e: &std::io::Error, windows: bool) -> bool {
    windows && matches!(e.raw_os_error(), Some(5 | 303))
}

/// A file of a few bytes made at `path` and removed while the returned handle keeps it open (opened for DELETE, shared
/// for delete, its delete disposition set): Windows keeps the name until that handle closes. For the cases of a name
/// going away.
#[cfg(all(windows, any(test, feature = "test-hooks")))]
pub fn removed_while_open(path: &Path) -> std::fs::File {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem as fs;
    std::fs::write(path, b"removed while open").expect("a file to remove");
    let share = fs::FILE_SHARE_READ | fs::FILE_SHARE_WRITE | fs::FILE_SHARE_DELETE;
    let file = std::fs::OpenOptions::new().access_mode(fs::DELETE).share_mode(share).open(path).expect("the file opened for DELETE");
    let info = fs::FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: the handle is open across the call, and `info` lives across it with its size given.
    let set = unsafe { fs::SetFileInformationByHandle(file.as_raw_handle(), fs::FileDispositionInfo, (&raw const info).cast(), size_of_val(&info) as u32) };
    assert_ne!(set, 0, "the delete disposition: {}", std::io::Error::last_os_error());
    file
}

impl SegmentKind<'_> {
    /// A new segment of the kind, its file of `bytes`, registered in the writer's transaction `t`: its number, one
    /// after the kind's last unless a file holds that name (`register_at`).
    pub fn register(&self, t: &rusqlite::Connection, bytes: u64) -> StoreResult<i64> {
        let next = t.query_row_cached(&format!("SELECT coalesce(max({c}), 0) + 1 FROM {t}", c = self.column, t = self.table), [], |r| r.get(0))?;
        self.register_at(t, next, bytes)
    }

    /// A new segment registered as number `next`, or after every numbered file of the kind's directory where a file
    /// holds that name (`free_number`).
    fn register_at(&self, t: &rusqlite::Connection, next: i64, bytes: u64) -> StoreResult<i64> {
        let seg = free_number(self.dir, next, &segment_path(self.dir, next), |name| name.strip_suffix(".seg")?.parse().ok())?;
        t.execute_cached(&format!("INSERT INTO {}({}, bytes) VALUES (?1, ?2)", self.table, self.column), [seg, bytes as i64])?;
        Ok(seg)
    }

    /// Its segments' numbers, oldest first.
    pub(super) fn numbers(&self, t: &rusqlite::Connection) -> rusqlite::Result<Vec<i64>> {
        let sql = format!("SELECT {c} FROM {t} ORDER BY {c}", c = self.column, t = self.table);
        t.prepare(&sql)?.query_map([], |r| r.get(0))?.collect()
    }

    /// The bytes of the segments `numbers` on disk.
    pub(super) fn held(&self, numbers: &[i64]) -> u64 {
        numbers.iter().map(|&n| std::fs::metadata(segment_path(self.dir, n)).map_or(0, |m| m.len())).sum()
    }

    /// Removes the retired segments' files, once the transaction that retired them committed.
    pub fn remove(&self, retired: &[i64]) {
        for &n in retired {
            let path = segment_path(self.dir, n);
            clear_readonly(&path);
            let _ = std::fs::remove_file(path);
        }
    }

    /// Its use, read in `t`: `named` sums the bytes its rows name.
    pub fn usage(&self, t: &rusqlite::Connection, named: &str) -> rusqlite::Result<SegmentUse> {
        let numbers = self.numbers(t)?;
        let named: i64 = t.query_row_cached(named, [], |r| r.get(0))?;
        Ok(SegmentUse { held: self.held(&numbers), named: named as u64, numbers })
    }

    /// Compacts the kind in its write transaction `t` where `usage`, read in `t` (so nothing is written between the
    /// choice and the merge), makes it due: its segments from the oldest `retired` names merged (`merge`), each row
    /// `placed` finds in them moved or lost. A segment a row names is named in place by the time a compaction can read
    /// the row (`SealedSegments::name`), so an entry found missing is lost. Returns the retired segments, whose files
    /// go once `t` commits (`remove`).
    pub fn compact<K>(
        &self,
        t: &rusqlite::Connection,
        usage: &SegmentUse,
        (floor, budget): (u64, usize),
        placed: impl FnOnce(&rusqlite::Connection, i64) -> rusqlite::Result<Vec<Moved<K>>>,
        lost: impl FnMut(&K) -> rusqlite::Result<()>,
        moved: impl FnMut(&K, i64, i64) -> rusqlite::Result<()>,
    ) -> StoreResult<Vec<i64>> {
        let Some(from) = retired(usage, floor, budget) else { return Ok(Vec::new()) };
        merge(t, self, from, placed(t, from)?, lost, moved)
    }
}

/// An entry compaction copies: what names it (`K`, its row), its document key and content digest, and where it is.
pub struct Moved<K> {
    pub key: K,
    pub doc: i64,
    pub digest: [u8; 32],
    pub place: Place,
}

/// Merges `kind`'s segments numbered `from` and after in its write transaction `t` (decision 0295 §4): each of
/// `entries` (theirs, in their order) is copied, in that order, into one new segment numbered after the kind's last,
/// and `moved` points its row there (the segment and the offset); one whose bytes are not there is `lost`. Returns the
/// retired segments.
fn merge<K>(
    t: &rusqlite::Connection,
    kind: &SegmentKind<'_>,
    from: i64,
    entries: Vec<Moved<K>>,
    lost: impl FnMut(&K) -> rusqlite::Result<()>,
    moved: impl FnMut(&K, i64, i64) -> rusqlite::Result<()>,
) -> StoreResult<Vec<i64>> {
    let numbers = kind.numbers(t)?;
    let kept = mapped(kind.dir, entries, lost)?;
    t.execute(&format!("DELETE FROM {} WHERE {} >= ?1", kind.table, kind.column), [from])?;
    if !kept.is_empty() {
        install(t, kind, numbers.last().copied().unwrap_or(0) + 1, &kept, moved)?;
    }
    Ok(numbers.into_iter().filter(|&n| n >= from).collect())
}

/// Each entry's bytes, where they are: one whose segment is not there, or holds no such range, is `lost`.
fn mapped<K>(dir: &Path, entries: Vec<Moved<K>>, mut lost: impl FnMut(&K) -> rusqlite::Result<()>) -> rusqlite::Result<Vec<(Moved<K>, SegmentBytes)>> {
    let mut maps = SegmentMaps::new(dir.to_owned());
    let mut kept = Vec::with_capacity(entries.len());
    for m in entries {
        match maps.at(m.place) {
            Some(bytes) => kept.push((m, bytes)),
            None => lost(&m.key)?,
        }
    }
    Ok(kept)
}

/// `kept`'s bytes written as segment `seg` of `kind` (or after it, `register_at`), each row pointed there (`moved`),
/// and the segment named. Bytes several rows name (one place) are written once, each row pointed at the copy.
fn install<K>(t: &rusqlite::Connection, kind: &SegmentKind<'_>, seg: i64, kept: &[(Moved<K>, SegmentBytes)], mut moved: impl FnMut(&K, i64, i64) -> rusqlite::Result<()>) -> StoreResult<()> {
    let mut entries: Vec<(&[u8], i64, &[u8; 32])> = Vec::with_capacity(kept.len());
    let mut entry_of: HashMap<(i64, u64, usize), usize> = HashMap::new();
    let entry: Vec<usize> = kept
        .iter()
        .map(|(m, bytes)| {
            *entry_of.entry((m.place.seg, m.place.at, m.place.len)).or_insert_with(|| {
                entries.push((bytes.bytes(), m.doc, &m.digest));
                entries.len() - 1
            })
        })
        .collect();
    let mut placed = write_segments(kind.dir, &entries, crate::content_store::flush_of(t))?;
    if placed.files().len() != 1 {
        return Err(StoreError::Invalid(format!("the compaction of {} made more than one segment", kind.table)));
    }
    let seg = kind.register_at(t, seg, placed.files().first().map_or(0, |f| file_bytes(f)))?;
    for ((m, _), &i) in kept.iter().zip(&entry) {
        moved(&m.key, seg, placed.placed(i).1 as i64)?;
    }
    placed.name(kind.dir, &[seg])
}

/// The segments a read finds by rows, each mapped once: one whose file is not there or does not check is `None`.
pub struct SegmentMaps {
    dir: PathBuf,
    open: HashMap<i64, Option<Frozen>>,
}

impl SegmentMaps {
    pub fn new(dir: PathBuf) -> SegmentMaps {
        SegmentMaps { dir, open: HashMap::new() }
    }
    /// The entry at `w`, where it is: `None` when its segment is not there, or holds no such range.
    pub fn at(&mut self, w: Place) -> Option<SegmentBytes> {
        let block = self.open.entry(w.seg).or_insert_with(|| rerail_blocks::journal::open(&segment_path(&self.dir, w.seg)).ok()).as_ref()?;
        let at = w.at as usize;
        (at.checked_add(w.len)? <= block.used()).then(|| SegmentBytes { block: block.clone(), at, len: w.len })
    }
}

/// The entries of a batch, written into segments on the producer's thread (decision 0295 §1: the wave's, into its
/// own leases): each placed in the open lease and written there by its maker (`put`), with no copy of it made
/// first; a lease without room for the next is sealed and another opened. `seal` hands them on to the store's
/// writer, and they are read in place meanwhile (`SealedSegments::entry`).
pub struct SegmentWriter {
    dir: PathBuf,
    /// The entries still to come (each lease's table has room for them all) and the bytes a lease is made of.
    left: usize,
    lease: usize,
    open: Option<Open>,
    done: Vec<Done>,
    placed: Vec<(usize, usize, usize)>,
}

/// A segment being written: a deferrable lease of the pool, or (no mapping, WASI) a block in memory.
enum Open {
    #[cfg(any(unix, windows))]
    Mapped(rerail_blocks::deferrable::Deferrable),
    #[cfg(not(any(unix, windows)))]
    Memory(rerail_blocks::block::Block, PathBuf),
}

/// A segment sealed, on its way to the writer, then written back; its file under its writer's name until the
/// batch's rows name it.
enum Done {
    #[cfg(any(unix, windows))]
    Mapped(rerail_blocks::deferrable::Sealed, Frozen),
    #[cfg(not(any(unix, windows)))]
    Memory(Frozen, PathBuf),
    /// Written back: its block, read in place, and its file.
    Written(Frozen, PathBuf),
}

impl Open {
    fn block(&self) -> &rerail_blocks::block::Block {
        match self {
            #[cfg(any(unix, windows))]
            Open::Mapped(d) => d.block(),
            #[cfg(not(any(unix, windows)))]
            Open::Memory(b, _) => b,
        }
    }
    fn seal(self) -> Done {
        match self {
            #[cfg(any(unix, windows))]
            Open::Mapped(d) => {
                let sealed = d.seal();
                let reader = sealed.reader();
                Done::Mapped(sealed, reader)
            }
            #[cfg(not(any(unix, windows)))]
            Open::Memory(b, path) => Done::Memory(b.freeze(), path),
        }
    }
}

impl Done {
    fn reader(&self) -> &Frozen {
        match self {
            #[cfg(any(unix, windows))]
            Done::Mapped(_, r) => r,
            #[cfg(not(any(unix, windows)))]
            Done::Memory(r, _) => r,
            Done::Written(r, _) => r,
        }
    }
    fn file(&self) -> &Path {
        match self {
            #[cfg(any(unix, windows))]
            Done::Mapped(s, _) => s.path(),
            #[cfg(not(any(unix, windows)))]
            Done::Memory(_, f) => f,
            Done::Written(_, f) => f,
        }
    }
    /// The writer's half: its pages written back and its state frozen (`Sealed::write_back`; a block no device
    /// wrapped stays mapped, its readers reading on), or (no mapping) its bytes written as one file. Once.
    fn write_back(self, flush: rerail_blocks::block::Flush) -> StoreResult<Done> {
        match self {
            #[cfg(any(unix, windows))]
            Done::Mapped(sealed, reader) => {
                let path = sealed.path().to_owned();
                let frozen = sealed.write_back(flush)?;
                drop(reader);
                Ok(Done::Written(frozen, path))
            }
            #[cfg(not(any(unix, windows)))]
            Done::Memory(frozen, path) => {
                let _ = flush;
                std::fs::write(&path, frozen.bytes(0, frozen.used()))?;
                Ok(Done::Written(frozen, path))
            }
            written @ Done::Written(..) => Ok(written),
        }
    }
}

impl SegmentWriter {
    /// A writer of `n` entries into segments in `dir`, about `estimate` bytes in all: the size of its first lease.
    pub fn new(dir: &Path, n: usize, estimate: usize) -> SegmentWriter {
        SegmentWriter { dir: dir.to_owned(), left: n, lease: estimate, open: None, done: Vec::new(), placed: Vec::new() }
    }

    /// Places the next entry, `len` bytes of document `key` and content `digest`, and has `write` write it there.
    pub fn put(&mut self, len: usize, key: i64, digest: &[u8; 32], write: impl FnOnce(&mut [u8])) -> StoreResult<()> {
        let digest = u64::from_le_bytes(digest[..8].try_into().expect("eight bytes"));
        for fresh in [false, true] {
            if fresh || self.open.is_none() {
                if let Some(open) = self.open.take() {
                    self.done.push(open.seal());
                }
                let need = rerail_blocks::journal::reserve_for(self.slots(), std::iter::once(len), ALIGN);
                self.open = Some(self.lease(self.lease.max(need))?);
            }
            let open = self.open.as_ref().expect("an open segment");
            if let Some(at) = rerail_blocks::journal::place(open.block(), len, ALIGN, key as u32, digest) {
                // SAFETY: `at..at + len` was just placed in the open block, for this entry alone.
                write(unsafe { std::slice::from_raw_parts_mut(open.block().ptr::<u8>(at), len) });
                self.placed.push((self.done.len(), at, len));
                self.left = self.left.saturating_sub(1);
                return Ok(());
            }
        }
        Err(StoreError::Invalid(format!("a memo entry of {len} bytes found no room in a segment made for it")))
    }

    fn lease(&self, bytes: usize) -> StoreResult<Open> {
        static WRITES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        super::prepare_cache_directory(&self.dir)?;
        let n = WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let file = self.dir.join(format!("w-{}-{n}.seg", std::process::id()));
        #[cfg(any(target_os = "macos", target_os = "linux", windows))]
        let open = Open::Mapped(rerail_accel::gpu::shared::lease_deferrable_host(kind::JOURNAL, bytes, &file).map_err(StoreError::Invalid)?);
        #[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
        let open = Open::Mapped(rerail_blocks::deferrable::Deferrable::create(&file, kind::JOURNAL, bytes, true)?);
        #[cfg(not(any(unix, windows)))]
        let open = Open::Memory(rerail_blocks::alloc::host(kind::JOURNAL, bytes.next_multiple_of(rerail_blocks::block::PAGE)), file);
        rerail_blocks::journal::init(open.block(), self.slots());
        Ok(open)
    }

    /// The entries a new segment's table has room for: those still to come, and once more came than were said
    /// (`left` spent), as many as were placed so far. A table of one past the estimate made a file per entry: 13,677
    /// segments for a write of 166 MB on 50 files of B-now, against 34, each leased, mapped, named and written
    /// back (the store writer's frames, 0.09 → 3.3 s of CPU).
    fn slots(&self) -> usize {
        if self.left > 0 { self.left } else { self.placed.len().max(64) }
    }

    /// The entries placed so far.
    pub fn len(&self) -> usize {
        self.placed.len()
    }

    /// No entries placed yet.
    pub fn is_empty(&self) -> bool {
        self.placed.is_empty()
    }

    /// Tests: entry `i`'s bytes as written, before the segments are sealed.
    #[cfg(test)]
    pub fn entry_bytes(&self, i: usize) -> Option<Vec<u8>> {
        let &(seg, at, len) = self.placed.get(i)?;
        if seg < self.done.len() {
            return Some(self.done[seg].reader().bytes(at, at + len).to_vec());
        }
        let open = self.open.as_ref()?;
        // SAFETY: `at..at + len` was placed in the open block and written by its `put`.
        Some(unsafe { std::slice::from_raw_parts(open.block().ptr::<u8>(at), len) }.to_vec())
    }

    /// Seals the open segment: the entries go to the writer, read in place meanwhile.
    pub fn seal(mut self) -> SealedSegments {
        if let Some(open) = self.open.take() {
            self.done.push(open.seal());
        }
        SealedSegments { done: self.done.into_iter().map(Some).collect(), placed: self.placed, named: false }
    }
}

/// A batch's sealed segments (`SegmentWriter::seal`) and where each entry is in them, in the order put. Its files
/// are removed when it is dropped, unless its rows name them (`name`).
pub struct SealedSegments {
    done: Vec<Option<Done>>,
    placed: Vec<(usize, usize, usize)>,
    pub(super) named: bool,
}

impl SealedSegments {
    /// Entry `i`, where it is.
    pub fn entry(&self, i: usize) -> SegmentBytes {
        let (seg, at, len) = self.placed[i];
        SegmentBytes { block: self.done[seg].as_ref().expect("a segment").reader().clone(), at, len }
    }
    pub fn len(&self) -> usize {
        self.placed.len()
    }
    pub fn is_empty(&self) -> bool {
        self.placed.is_empty()
    }
    /// Writes every segment back that is not yet (the writer's half; again after a failure, only those left), as the
    /// store's `flush` says (decision 0481).
    pub fn write_back(&mut self, flush: rerail_blocks::block::Flush) -> StoreResult<()> {
        for d in &mut self.done {
            match d.take() {
                Some(segment) => *d = Some(segment.write_back(flush)?),
                None => return Err(StoreError::Invalid("a memo segment whose write-back failed".into())),
            }
        }
        Ok(())
    }
    /// Each segment's file, under its writer's name until `name`.
    pub fn files(&self) -> Vec<PathBuf> {
        self.done.iter().flatten().map(|d| d.file().to_owned()).collect()
    }
}

impl SealedSegments {
    /// Entry `i`'s segment (an index of `files`), offset and length.
    pub fn placed(&self, i: usize) -> (usize, usize, usize) {
        self.placed[i]
    }
    /// Once the rows naming them are written: each segment renamed to its number (`numbers`, in `files`' order) in
    /// `dir`. A reader that found a row meanwhile misses. A compaction never finds those rows without their file, which
    /// would forget their entries (`SegmentKind::compact`): the store's writer runs every job as a savepoint of its
    /// batch's one immediate transaction (`in_one_transaction`), so the rename comes before the batch commits, and a
    /// compaction takes the store's write lock (`immediate_transaction_once`): it reads the rows only once they and
    /// their files are both there (`a_compaction_cannot_run_inside_the_batch_that_names_its_segments`). A write run
    /// with no writer (a handle that writes at once) is its run's, done while the run holds its collection lease,
    /// which every compaction waits out (`try_collect`, `collect_corpus_pass`).
    pub fn name(&mut self, dir: &Path, numbers: &[i64]) -> StoreResult<()> {
        self.named = true;
        for (file, seg) in self.files().iter().zip(numbers) {
            let dest = segment_path(dir, *seg);
            // The rows name `dest`, so no other name can serve: a move Windows refuses for a moment (another program
            // holds the file) is tried again. A file at `dest` is never replaced (`publish`).
            super::private_files::retry_held_file_io(|| publish(file, &dest))?;
        }
        Ok(())
    }
}

/// Moves `file` to `dest`, never over a file there: an occupied `dest` fails at once (`AlreadyExists`) and both files
/// stay as they were. A reader may map the file at `dest`, which Windows refuses to replace. Neither file's read-only
/// attribute changes.
#[cfg(windows)]
pub fn publish(file: &Path, dest: &Path) -> std::io::Result<()> {
    let (from, to) = (move_path(file)?, move_path(dest)?);
    // SAFETY: both paths end in a NUL and live across the call. MoveFileW never replaces a file.
    if unsafe { windows_sys::Win32::Storage::FileSystem::MoveFileW(from.as_ptr(), to.as_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// `path` as MoveFileW takes it: absolute, and verbatim from MAX_PATH on (of a new name only the folder exists, so
/// the folder is the part made verbatim).
#[cfg(windows)]
fn move_path(path: &Path) -> std::io::Result<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    let mut full = std::path::absolute(path)?;
    if full.as_os_str().len() >= 260 {
        let dir = full.parent().expect("a segment has a folder");
        full = std::fs::canonicalize(dir)?.join(full.file_name().expect("a segment has a name"));
    }
    Ok(full.as_os_str().encode_wide().chain([0]).collect())
}

/// [`publish`] where the system has no atomic move that refuses a taken name: a hard link, which does, then the old name
/// removed.
#[cfg(target_family = "wasm")]
pub fn publish(file: &Path, dest: &Path) -> std::io::Result<()> {
    std::fs::hard_link(file, dest)?;
    std::fs::remove_file(file)
}

/// [`publish`] on Unix: a rename that refuses a taken name where the kernel has one, else a hard link and the old
/// name removed. A refused file stays where it is, as a refused rename leaves it. A file system with neither gets a
/// rename once a look finds the name free (`publish_by`).
#[cfg(not(any(windows, target_family = "wasm")))]
pub fn publish(file: &Path, dest: &Path) -> std::io::Result<()> {
    publish_by(file, dest, |file, dest| {
        tempfile::TempPath::try_from_path(file)?.persist_noclobber(dest).map_err(|refused| {
            let _ = refused.path.keep();
            refused.error
        })
    })
}

/// `file` moved to `dest` by `exclusive`, a move that never replaces a file, or, where it answers that the file
/// system has no such move (`unsupported`), by a rename once a look finds no file at `dest` (`rename_to_free`).
#[cfg(not(any(windows, target_family = "wasm")))]
fn publish_by(file: &Path, dest: &Path, exclusive: impl FnOnce(&Path, &Path) -> std::io::Result<()>) -> std::io::Result<()> {
    match exclusive(file, dest) {
        Err(e) if unsupported(&e) => rename_to_free(file, dest),
        moved => moved,
    }
}

/// `file` renamed to `dest` unless a file holds that name (EEXIST, as the exclusive move answers). Each caller
/// publishes a number its own row reserves, inside the store's write transaction or after it commits
/// (`SegmentKind::register`, the atoms' blocks), so no writer of the store takes the name between the look and the
/// rename; only a program outside the store could.
#[cfg(not(any(windows, target_family = "wasm")))]
fn rename_to_free(file: &Path, dest: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(dest) {
        Ok(_) => Err(std::io::Error::from_raw_os_error(libc::EEXIST)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => std::fs::rename(file, dest),
        Err(e) => Err(e),
    }
}

/// Whether the exclusive move's error says the file system has none. tempfile tries `renameat2(RENAME_NOREPLACE)`
/// (Linux) or `renameatx_np(RENAME_EXCL)` (macOS) and, after EINVAL or ENOSYS, a hard link. Linux's link(2) answers
/// EPERM on a file system with no hard links; macOS's rename(2) and link(2) answer ENOTSUP where the file system has
/// neither. ENOSYS and EOPNOTSUPP name an operation not implemented or not supported. Every other error, EEXIST first,
/// is the move's own answer.
#[cfg(not(any(windows, target_family = "wasm")))]
fn unsupported(e: &std::io::Error) -> bool {
    #[cfg(target_os = "linux")]
    let codes = [libc::EPERM, libc::ENOSYS, libc::EOPNOTSUPP];
    #[cfg(not(target_os = "linux"))]
    let codes = [libc::ENOTSUP, libc::ENOSYS, libc::EOPNOTSUPP];
    e.raw_os_error().is_some_and(|code| codes.contains(&code))
}

impl Drop for SealedSegments {
    fn drop(&mut self) {
        if !self.named {
            for f in self.files() {
                clear_readonly(&f);
                let _ = std::fs::remove_file(f);
            }
        }
    }
}

/// Clears the read-only attribute on a frozen segment file on Windows so removing a retired segment, or a batch's file
/// no row names, does not fail with `ERROR_ACCESS_DENIED` (os error 5).
fn clear_readonly(path: &Path) {
    #[cfg(windows)]
    if let Ok(meta) = std::fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
    #[cfg(not(windows))]
    let _ = path;
}

/// `entries` (each an image, its document key and content digest) in new segments of `dir`, written back.
pub fn write_segments(dir: &Path, entries: &[(&[u8], i64, &[u8; 32])], flush: rerail_blocks::block::Flush) -> StoreResult<SealedSegments> {
    let mut w = SegmentWriter::new(dir, entries.len(), rerail_blocks::journal::reserve_for(entries.len(), entries.iter().map(|e| e.0.len()), ALIGN));
    for (bytes, key, digest) in entries {
        w.put(bytes.len(), *key, digest, |out| out.copy_from_slice(bytes))?;
    }
    let mut segments = w.seal();
    segments.write_back(flush)?;
    Ok(segments)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A segment's file is never replaced, though a later batch is named with its number: the publication fails at
    /// once, and a reader's mapping and the file keep the first batch's bytes.
    #[test]
    fn a_mapped_segment_cannot_be_replaced() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("private");
        let batch = |bytes: &[u8]| write_segments(&dir, &[(bytes, 1, &[0; 32])], rerail_blocks::block::Flush::None).unwrap();
        let mut first = batch(b"first");
        let (_, at, len) = first.placed(0);
        first.name(&dir, &[1]).unwrap();
        let named = std::fs::read(dir.join("1.seg")).unwrap();
        let held = SegmentMaps::new(dir.clone()).at(Place { seg: 1, at: at as u64, len }).unwrap();
        let error = batch(b"second").name(&dir, &[1]).unwrap_err();
        let exists = std::io::Error::from_raw_os_error(if cfg!(windows) { 183 } else { 17 });
        assert_eq!(error.to_string(), format!("content store I/O error: {exists}"));
        assert_eq!((held.bytes(), std::fs::read(dir.join("1.seg")).unwrap()), (&b"first"[..], named));
    }

    /// Windows answers a stat of a name a removed file still holds with ERROR_ACCESS_DENIED or ERROR_DELETE_PENDING:
    /// there it is a taken name; elsewhere such an error is the stat's failure.
    #[test]
    fn only_windows_reads_a_name_a_removed_file_holds_as_occupied() {
        for code in [5, 303] {
            let pending = || Err(std::io::Error::from_raw_os_error(code));
            assert!(matches!(occupied(pending(), false), Err(StoreError::Io(_))), "{code}");
            assert!(occupied(pending(), true).unwrap(), "{code}");
        }
    }

    /// A name a removed file still holds is a taken name: the new number comes after it.
    #[cfg(windows)]
    #[test]
    fn a_name_a_removed_file_holds_is_stepped_over() {
        let tmp = tempfile::tempdir().unwrap();
        let held = removed_while_open(&segment_path(tmp.path(), 1));
        let seg = free_number(tmp.path(), 1, &segment_path(tmp.path(), 1), |name| name.strip_suffix(".seg")?.parse().ok());
        drop(held);
        assert_eq!(seg.map_err(|e| e.to_string()), Ok(2));
    }

    /// The errors by which a file system says it has no exclusive move (`unsupported`).
    #[cfg(target_os = "linux")]
    const NO_EXCLUSIVE_MOVE: [i32; 3] = [libc::EPERM, libc::ENOSYS, libc::EOPNOTSUPP];
    #[cfg(all(unix, not(target_os = "linux")))]
    const NO_EXCLUSIVE_MOVE: [i32; 3] = [libc::ENOTSUP, libc::ENOSYS, libc::EOPNOTSUPP];

    #[cfg(unix)]
    fn refused(code: i32) -> std::io::Result<()> {
        Err(std::io::Error::from_raw_os_error(code))
    }

    /// A file system with no exclusive move (each error that says so, standing in for the move) still takes a batch's
    /// segment at its number.
    #[cfg(unix)]
    #[test]
    fn a_file_system_with_no_exclusive_move_still_names_a_batch() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("private");
        for (seg, code) in (1..).zip(NO_EXCLUSIVE_MOVE) {
            let batch = write_segments(&dir, &[(b"batch", 1, &[0; 32])], rerail_blocks::block::Flush::None).unwrap();
            let (file, dest) = (batch.files()[0].clone(), segment_path(&dir, seg));
            let bytes = std::fs::read(&file).unwrap();
            assert_eq!(publish_by(&file, &dest, |_, _| refused(code)).map_err(|e| e.to_string()), Ok(()), "{code}");
            assert_eq!(std::fs::read(&dest).unwrap(), bytes, "{code}");
        }
    }

    /// There, a name a file holds is refused as the exclusive move refuses it, and the file keeps its bytes.
    #[cfg(unix)]
    #[test]
    fn with_no_exclusive_move_a_taken_name_is_not_replaced() {
        let tmp = tempfile::tempdir().unwrap();
        let (made, dest) = (tmp.path().join("1.seg.new"), tmp.path().join("1.seg"));
        std::fs::write(&made, b"new").unwrap();
        std::fs::write(&dest, b"old").unwrap();
        let published = publish_by(&made, &dest, |_, _| refused(NO_EXCLUSIVE_MOVE[0])).map_err(|e| e.to_string());
        assert_eq!(published, Err(std::io::Error::from_raw_os_error(libc::EEXIST).to_string()));
        assert_eq!((std::fs::read(&made).unwrap(), std::fs::read(&dest).unwrap()), (b"new".to_vec(), b"old".to_vec()));
    }

    /// Any other error of the exclusive move is its answer: the file stays under its writer's name.
    #[cfg(unix)]
    #[test]
    fn only_a_missing_exclusive_move_takes_the_plain_rename() {
        let tmp = tempfile::tempdir().unwrap();
        let (made, dest) = (tmp.path().join("1.seg.new"), tmp.path().join("1.seg"));
        std::fs::write(&made, b"new").unwrap();
        for code in [libc::EEXIST, libc::EACCES] {
            let published = publish_by(&made, &dest, |_, _| refused(code)).map_err(|e| e.to_string());
            assert_eq!(published, Err(std::io::Error::from_raw_os_error(code).to_string()));
            assert!(!dest.exists(), "{code}");
        }
    }

    #[test]
    fn an_underestimated_batch_grows_segment_directories() {
        let tmp = tempfile::tempdir().unwrap();
        // A mapped file's folder is the user's alone (decision 0574); a temporary folder is made at the umask.
        let dir = tmp.path().join("private");
        rerail_blocks::mapped::make_folder(&dir).unwrap();
        let mut writer = SegmentWriter::new(&dir, 1, ALIGN);
        for value in 0..32u64 {
            let bytes = value.to_le_bytes();
            writer.put(bytes.len(), value as i64, &[0; 32], |out| out.copy_from_slice(&bytes)).unwrap();
        }
        let mut segments = writer.seal();
        let files = segments.files().len();
        assert!(files <= 6, "expected at most 6 segments for 32 small entries, got {files}");
        segments.write_back(rerail_blocks::block::Flush::None).unwrap();
        for value in 0..32u64 {
            assert_eq!(segments.entry(value as usize).bytes(), value.to_le_bytes());
        }
    }
}
