//! The store's atoms where they lie (decision 0401 A2–A4): a chain of atoms blocks in `<store>.atoms/`, each covering
//! the ids after the one before, mapped by every process that opens the store and read up to the end its last commit
//! reached. SQLite keeps `atom_blocks`: each file and that end. Nothing stored is copied onto a heap: a string is read,
//! and a lookup probes each block's table, in the mapping.
//!
//! The newest block is open, and the process that holds SQLite's write lock appends to it (`append`), under the atoms
//! lease (0049) or as the writer that resolves a fork (0170). A block that fills is left as it is and the next, twice
//! its size, is started; the roll-up writes them into one base.

use super::Sym;
use rerail_store_base::content_store::segments;
use rerail_store_base::content_store::{StoreError, StoreResult};
use rerail_blocks::atoms::{AtomRead, AtomsV, AtomsW};
use rusqlite::Connection;
use std::path::{Path, PathBuf};

/// The first block's room: atoms, string bytes. Each next block has twice the last's. (The store's own tests start
/// small, so that their stores grow chains and roll them up.)
pub fn first_cap() -> u32 {
    if super::small_blocks() { 16 } else { 1 << 16 }
}
fn first_bytes() -> u64 {
    if super::small_blocks() { 256 } else { 4 << 20 }
}

/// More deltas than this make a roll-up due (A5), as do deltas holding more atoms than the base.
const MOST_DELTAS: usize = 4;

/// Whether a block's file is a base (a roll-up's, frozen) rather than a delta.
fn is_base(r: &Row) -> bool {
    r.name.starts_with('b')
}

/// A block as `atom_blocks` names it: its number, its file's name in the directory, its first id, the end the
/// store's last commit reached in it, and its maker's tag (the block's own, checked when it is mapped).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    pub seq: i64,
    pub name: String,
    pub first: Sym,
    pub upto: Sym,
    pub tag: u64,
}

impl Row {
    // Publish before recording either kind, so a collision cannot retire a base's predecessors.
    fn place(&self, connection: &Connection, dir: &Path, made: &Path) -> StoreResult<()> {
        let dest = dir.join(&self.name);
        publish_block(made, &dest, rerail_store_base::content_store::flush_of(connection))?;
        if is_base(self) {
            connection.prepare_cached("DELETE FROM main.atom_blocks")?.execute([])?;
        }
        self.record(connection, segments::file_bytes(&dest) as i64)
    }

    fn record(&self, connection: &Connection, bytes: i64) -> StoreResult<()> {
        connection
            .prepare_cached("INSERT INTO main.atom_blocks(seq, name, first, upto, tag, bytes) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")?
            .execute(rusqlite::params![self.seq, self.name, i64::from(self.first), i64::from(self.upto), self.tag as i64, bytes])?;
        Ok(())
    }

    fn resumes(&self, seq: i64, w: &AtomsW) -> bool {
        seq == self.seq && w.first() == self.first && w.tag() == self.tag && !w.frozen()
    }
}

/// The store's blocks as `connection` sees them (in its transaction, if it has one), by first id.
pub fn rows(connection: &Connection) -> rusqlite::Result<Vec<Row>> {
    connection
        .prepare_cached("SELECT seq, name, first, upto, tag FROM main.atom_blocks ORDER BY first")?
        .query_map([], |r| Ok(Row { seq: r.get(0)?, name: r.get(1)?, first: r.get::<_, i64>(2)? as Sym, upto: r.get::<_, i64>(3)? as Sym, tag: r.get::<_, i64>(4)? as u64 }))?
        .collect()
}

/// Where the store's ids end: atom 0 (the empty string) is no block's.
pub fn end_of(rows: &[Row]) -> Sym {
    rows.iter().map(|r| r.upto).max().unwrap_or(1).max(1)
}

/// Where `connection`'s store's ids end.
pub fn database_end(connection: &Connection) -> rusqlite::Result<usize> {
    let end: Option<i64> = connection.prepare_cached("SELECT max(upto) FROM main.atom_blocks")?.query_row([], |r| r.get(0))?;
    Ok(end.unwrap_or(1).max(1) as usize)
}

/// The directory of a store's atoms blocks, beside its file.
pub fn atoms_dir(database: &Path) -> PathBuf {
    let mut dir = database.as_os_str().to_owned();
    dir.push(".atoms");
    PathBuf::from(dir)
}

fn io(path: &Path) -> impl FnOnce(std::io::Error) -> StoreError + '_ {
    |error| StoreError::Corrupt(format!("atoms block {}: {error}", path.display()))
}

// Both kinds draw from one sequence. An insert advances it even if a later roll-up retires the row.
fn next_block(connection: &Connection, dir: &Path, kind: char) -> StoreResult<(i64, String)> {
    let next = connection.prepare_cached("SELECT last_atom_block + 1 FROM main.store_state WHERE singleton=1")?.query_row([], |r| r.get(0))?;
    let name = |n| format!("{kind}{n}.blk");
    let seq = segments::available_number(dir, next, &dir.join(name(next)), |s| s.strip_suffix(".blk")?.strip_prefix(['b', 'd'])?.parse().ok())?;
    Ok((seq, name(seq)))
}

fn publish_block(made: &Path, dest: &Path, flush: rerail_blocks::block::Flush) -> StoreResult<()> {
    segments::publish_block(made, dest)?;
    let dir = dest.parent().expect("a block lives in the atoms directory");
    sync_dir(dir, flush).map_err(io(dir))
}

#[test]
fn an_atom_block_cannot_replace_an_occupied_name() {
    let dir = std::env::temp_dir().join(format!("rerail-atom-name-{:016x}", new_tag()));
    private_dir(&dir).unwrap();
    let made = dir.join("staged.new");
    let dest = dir.join("d1.blk");
    std::fs::write(&made, b"new").unwrap();
    std::fs::write(&dest, b"old").unwrap();
    let result = publish_block(&made, &dest, Default::default());
    let bytes = std::fs::read(&dest).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    assert_eq!(result.unwrap_err().to_string(), format!("content store I/O error: name {} as {}: target already exists", made.display(), dest.display()));
    assert_eq!(bytes, b"old");
}

/// A block this process knows of: its number, file name, first id and tag.
struct Known {
    seq: i64,
    name: String,
    first: Sym,
    tag: u64,
}

/// A new block's tag: no other block's, in practice.
pub fn new_tag() -> u64 {
    use std::hash::BuildHasher as _;
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    std::collections::hash_map::RandomState::new().hash_one((at, std::process::id()))
}

/// `v`, if it is the block its row names (`tag`).
fn checked<T>(v: T, tag_of: impl Fn(&T) -> u64, tag: u64, path: &Path) -> StoreResult<T> {
    if tag_of(&v) != tag {
        return Err(StoreError::Corrupt(format!("{}: not the atoms block the store names (a store copied without its .atoms folder, or a file left from another store)", path.display())));
    }
    Ok(v)
}

/// The view `Stored::hash_near` found last: ids `from..to` are its (none, at first).
#[derive(Clone, Copy)]
pub struct Near {
    from: Sym,
    to: Sym,
    at: usize,
}

impl Default for Near {
    fn default() -> Self {
        Near { from: 1, to: 0, at: 0 }
    }
}

/// The store's chain, as this process maps it.
#[derive(Default)]
pub struct Stored {
    /// `None` for an in-memory database, whose atoms are never written.
    dir: Option<PathBuf>,
    /// The blocks known, by first id: from `atom_blocks` as last read, and those this process started since.
    known: Vec<Known>,
    /// Each mapped block by its number, read up to the end below which it is committed, in `known`'s order.
    views: Vec<(i64, AtomsV)>,
    /// Every id below this is read through the views.
    end: Sym,
    /// The open block, this process's writer of it (kept between writes; checked against the rows every write).
    writer: Option<(i64, AtomsW)>,
}

impl Stored {
    pub fn new(database: Option<&Path>) -> Stored {
        Stored { dir: database.map(atoms_dir), known: Vec::new(), views: Vec::new(), end: 1, writer: None }
    }

    /// The blocks are those of `rows` (read on a connection). Their ids are mapped by `view_to` or `view_rows`, and a
    /// block no longer named (rolled up) is unmapped then, once those that hold its ids are mapped: if mapping fails,
    /// what was read before still reads.
    pub fn learn(&mut self, rows: &[Row]) {
        self.known = rows.iter().map(|r| Known { seq: r.seq, name: r.name.clone(), first: r.first, tag: r.tag }).collect();
    }

    /// The views of blocks no longer known go.
    fn forget_unnamed(&mut self) {
        let known = &self.known;
        self.views.retain(|(seq, v)| known.iter().any(|k| k.seq == *seq && k.first == v.first()));
    }

    /// Reads every id below `upto` (at least what it read before): the blocks that hold them mapped, each up to where
    /// the next begins. `upto` is an end a commit reached. A block known and not mapped yet (a roll-up's base, once its
    /// deltas' views went with `learn`) is mapped now.
    pub fn view_to(&mut self, upto: Sym) -> StoreResult<()> {
        let upto = upto.max(self.end);
        let Some(dir) = self.dir.clone() else { return Ok(()) };
        for (i, k) in self.known.iter().enumerate() {
            if k.first >= upto {
                break;
            }
            let bound = self.known.get(i + 1).map_or(upto, |next| next.first.min(upto));
            match self.views.iter_mut().find(|(seq, _)| *seq == k.seq) {
                Some((_, v)) => v.extend(bound).map_err(|e| io(&dir.join(&k.name))(e))?,
                None => {
                    let path = dir.join(&k.name);
                    let v = checked(AtomsV::open(&path, bound, crate::hash_str).map_err(io(&path))?, AtomsV::tag, k.tag, &path)?;
                    let at = self.views.partition_point(|(_, w)| w.first() < v.first());
                    self.views.insert(at, (k.seq, v));
                }
            }
        }
        self.forget_unnamed();
        if upto > 1 && self.views.last().is_none_or(|(_, v)| v.ids().end < upto) {
            return Err(StoreError::Corrupt(format!("the store's atoms end at {upto}, past its blocks")));
        }
        self.end = upto;
        Ok(())
    }

    /// Reads every block exactly to its row's end, nearer than before too: a fork's view of the store inside a write
    /// transaction (its own appends included), and after one that rolled back (decision 0170). Only ids past the fork
    /// are read so; the store's below it are committed, and no row goes back below them.
    pub fn view_rows(&mut self, rows: &[Row]) -> StoreResult<()> {
        self.learn(rows);
        let Some(dir) = self.dir.clone() else { return Ok(()) };
        for (i, r) in rows.iter().enumerate() {
            let bound = rows.get(i + 1).map_or(r.upto, |next| next.first.min(r.upto));
            match self.views.iter_mut().find(|(seq, _)| *seq == r.seq) {
                Some((_, v)) => v.set_end(bound).map_err(|e| io(&dir.join(&r.name))(e))?,
                None => {
                    let path = dir.join(&r.name);
                    let v = checked(AtomsV::open(&path, bound, crate::hash_str).map_err(io(&path))?, AtomsV::tag, r.tag, &path)?;
                    let at = self.views.partition_point(|(_, w)| w.first() < v.first());
                    self.views.insert(at, (r.seq, v));
                }
            }
        }
        self.forget_unnamed();
        self.end = end_of(rows);
        Ok(())
    }

    fn at(&self, id: Sym) -> Option<&AtomsV> {
        let i = self.views.partition_point(|(_, v)| v.first() <= id).checked_sub(1)?;
        Some(&self.views[i].1)
    }

    pub fn str(&self, id: Sym) -> Option<&str> {
        self.at(id)?.str(id)
    }

    /// The ids read, as a directory's runs (decision 0478 step 2b): each view's from its first id to the next's, at
    /// most to the end below which ids are read here.
    pub fn runs(&self, below: Sym) -> Vec<(rerail_blocks::atoms::Run, std::sync::Arc<rerail_blocks::block::Block>)> {
        let end = self.end.min(below);
        (0..self.views.len())
            .map(|k| {
                let next = self.views.get(k + 1).map_or(end, |(_, v)| v.first().min(end));
                (self.views[k].1.run_upto(next), std::sync::Arc::clone(self.views[k].1.block()))
            })
            .filter(|(r, _)| r.first < r.end)
            .collect()
    }

    pub fn hash(&self, id: Sym) -> Option<u64> {
        self.at(id)?.hash(id)
    }

    /// `hash`, the view found for the last id asked kept in `near` (its index, and the ids `at` finds it for: its first
    /// to the next view's first): a column's ids come in runs within a block, and finding the view for each was a
    /// search a value (`Interner::with_hashes`, 1.0 s of the rules' reference graph over all, 2026-12-03).
    pub fn hash_near(&self, id: Sym, near: &std::cell::Cell<Near>) -> Option<u64> {
        let Near { from, to, at } = near.get();
        let at = if from <= id && id < to {
            at
        } else {
            let at = self.views.partition_point(|(_, v)| v.first() <= id).checked_sub(1)?;
            let to = self.views.get(at + 1).map_or(Sym::MAX, |(_, v)| v.first());
            near.set(Near { from: self.views[at].1.first(), to, at });
            at
        };
        self.views[at].1.hash(id)
    }

    /// The id of `s` (its hash `h`) among the ids read: each block's table probed, the newest first.
    pub fn find(&self, s: &str, h: u64) -> Option<Sym> {
        self.views.iter().rev().find_map(|(_, v)| v.find(s, h))
    }

    /// Lets the open block's writer go (its file's descriptor with it): the store's last handle closed. The next write
    /// opens it again.
    pub fn release_writer(&mut self) {
        self.writer = None;
    }

    /// Mapped bytes (none of them heap).
    pub fn mapped(&self) -> usize {
        self.views.iter().map(|(_, v)| v.mapped()).sum()
    }

    /// In `connection`'s write transaction (SQLite's write lock held): appends `atoms` (each string and its hash) at
    /// the store's end, which is `from`, and records how far each block they went into reaches, in the transaction.
    /// Each block written is on the disk before this returns (A3: before the commit that names it). The ids are
    /// `from..`; returns the end. The rows are read first, so the blocks are the store's as of this transaction.
    pub fn append<'s>(&mut self, connection: &Connection, from: Sym, atoms: impl ExactSizeIterator<Item = (&'s str, u64)>) -> StoreResult<Sym> {
        let Some(dir) = self.dir.clone() else { return Err(StoreError::Invalid("an in-memory database's atoms are not stored".into())) };
        let rows = rows(connection)?;
        let end = end_of(&rows);
        if end != from {
            return Err(StoreError::Corrupt(format!("atoms appended from {from}, but the store's end is {end}")));
        }
        self.learn(&rows);
        if atoms.len() == 0 {
            return Ok(end);
        }
        self.resume(connection, &dir, rows.last().filter(|r| r.upto == end))?;
        let mut id = end;
        for (s, h) in atoms {
            loop {
                if let Some((_, w)) = self.writer.as_mut()
                    && let Some(given) = w.append(s, h)
                {
                    debug_assert_eq!(given, id);
                    break;
                }
                self.start_delta(connection, &dir, id, s.len())?;
            }
            id += 1;
        }
        self.finish_append(connection, &dir)?;
        Ok(id)
    }

    fn finish_append(&mut self, connection: &Connection, dir: &Path) -> StoreResult<()> {
        if let Some((seq, w)) = &self.writer {
            Self::seal(connection, *seq, w, &self.block_path(dir, *seq))?;
        }
        let rows = self::rows(connection)?;
        if roll_up_due(&rows) {
            self.roll_up(connection, &rows)?;
        } else {
            sweep(dir, &rows);
        }
        Ok(())
    }

    // Resume at the committed end. Another process may have appended past it and crashed.
    fn resume(&mut self, connection: &Connection, dir: &Path, open: Option<&Row>) -> StoreResult<()> {
        let Some(r) = open else {
            self.writer = None;
            return Ok(());
        };
        if let Some((_, w)) = self.writer.as_mut().filter(|(seq, w)| r.resumes(*seq, w)) {
            return w.resume(r.upto).map_err(|e| io(&dir.join(&r.name))(e));
        }
        let path = dir.join(&r.name);
        self.writer = match AtomsW::reopen(&path, r.upto, rerail_store_base::content_store::flush_of(connection)) {
            Ok(w) => Some((r.seq, checked(w, AtomsW::tag, r.tag, &path)?)),
            // Frozen (rolled up into): the next block is started.
            Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => None,
            Err(e) => return Err(io(&path)(e)),
        };
        Ok(())
    }

    // Seal a full block first. Its successor is twice as large and has room for this string.
    fn delta_size(&mut self, connection: &Connection, dir: &Path, len: usize) -> StoreResult<(u32, u64)> {
        let (cap, bytes) = match self.writer.take() {
            Some((seq, w)) => {
                Self::seal(connection, seq, &w, &self.block_path(dir, seq))?;
                (w.cap().saturating_mul(2), w.bytes_cap().saturating_mul(2))
            }
            None => (first_cap(), first_bytes()),
        };
        Ok((cap, bytes.max(len as u64 * 2)))
    }

    fn start_delta(&mut self, connection: &Connection, dir: &Path, id: Sym, len: usize) -> StoreResult<()> {
        let (cap, bytes) = self.delta_size(connection, dir, len)?;
        private_dir(dir).map_err(io(dir))?;
        let (seq, name) = next_block(connection, dir, 'd')?;
        let tag = new_tag();
        let made = dir.join(format!("{name}.{tag:016x}.new"));
        let flush = rerail_store_base::content_store::flush_of(connection);
        let w = AtomsW::create(&made, id, tag, cap, bytes, flush).map_err(io(&made))?;
        Row { seq, name: name.clone(), first: id, upto: id, tag }.place(connection, dir, &made)?;
        self.known.push(Known { seq, name, first: id, tag });
        self.writer = Some((seq, w));
        Ok(())
    }

    /// A5: every atom of `rows` written into one base, frozen (its table sized for them all), in place of them, in
    /// `connection`'s write transaction. Ids never change. This process reads through the base at once (it holds what
    /// the blocks did, for every id they held); the old files go at the next write after the commit (`sweep`), and a
    /// process still mapping one keeps reading it.
    fn roll_up(&mut self, connection: &Connection, rows: &[Row]) -> StoreResult<()> {
        let Some(dir) = self.dir.clone() else { return Ok(()) };
        let end = end_of(rows);
        // The blocks as this transaction has them, its own appends included.
        let mut all = Stored { dir: Some(dir.clone()), known: Vec::new(), views: Vec::new(), end: 1, writer: None };
        all.view_rows(rows)?;
        let (seq, name) = next_block(connection, &dir, 'b')?;
        let tag = new_tag();
        let made = dir.join(format!("{name}.{tag:016x}.new"));
        all.write_base(connection, &made, tag)?;
        let base = Row { seq, name, first: 1, upto: end, tag };
        base.place(connection, &dir, &made)?;
        // Read through the base from now on: the deltas' views go, and the base's covers what they did.
        let was = self.end;
        self.learn(std::slice::from_ref(&base));
        self.end = 1;
        self.view_to(was)?;
        self.writer = None;
        Ok(())
    }

    fn write_base(&self, connection: &Connection, made: &Path, tag: u64) -> StoreResult<()> {
        let end = self.end;
        let mut bytes = 0u64;
        for id in 1..end {
            bytes += self.str(id).ok_or_else(|| StoreError::Corrupt(format!("stored atom {id} is in no block")))?.len() as u64;
        }
        let mut w = AtomsW::create(made, 1, tag, (end - 1).max(1), bytes.max(1), rerail_store_base::content_store::flush_of(connection)).map_err(io(made))?;
        for id in 1..end {
            let (s, h) = (self.str(id).expect("read above"), self.hash(id).expect("read above"));
            if w.append(s, h) != Some(id) {
                return Err(StoreError::Corrupt(format!("a roll-up's base refused atom {id}")));
            }
        }
        w.freeze().map_err(io(made))
    }

    /// A block's appends written back (on the disk with `Flush::Synced`, decision 0481), then its row's end moved to
    /// them, in the transaction, and the bytes its file (at `path`) takes now: an open block's grow as it fills.
    fn seal(connection: &Connection, seq: i64, w: &AtomsW, path: &Path) -> StoreResult<()> {
        w.sync().map_err(io(path))?;
        connection
            .prepare_cached("UPDATE main.atom_blocks SET upto = ?1, bytes = ?2 WHERE seq = ?3")?
            .execute(rusqlite::params![i64::from(w.end()), segments::file_bytes(path) as i64, seq])?;
        Ok(())
    }

    /// The file of block `seq` this process knows of, in `dir`.
    fn block_path(&self, dir: &Path, seq: i64) -> PathBuf {
        dir.join(self.known.iter().find(|k| k.seq == seq).map_or_else(String::new, |k| k.name.clone()))
    }
}

/// Whether a roll-up is due (A5): more than `MOST_DELTAS` deltas, or deltas holding more atoms than the base.
fn roll_up_due(rows: &[Row]) -> bool {
    let base: u64 = rows.iter().filter(|r| is_base(r)).map(|r| u64::from(r.upto - r.first)).sum();
    let deltas: Vec<&Row> = rows.iter().filter(|r| !is_base(r)).collect();
    let held: u64 = deltas.iter().map(|r| u64::from(r.upto - r.first)).sum();
    deltas.len() > MOST_DELTAS || (base > 0 && held > base)
}

/// Removes the files of `dir` that `rows` (the store's, read in a write transaction) do not name: blocks a committed
/// roll-up replaced, a rolled-back one's base, a crashed maker's file under its making name. A process still mapping
/// one keeps reading it (unlinked, never truncated).
fn sweep(dir: &Path, rows: &[Row]) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !rows.iter().any(|r| r.name == name) {
            let path = e.path();
            clear_readonly(&path);
            let _ = std::fs::remove_file(path);
        }
    }
}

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

/// The directory made private to its user, as the store's other directories are.
/// Its blocks are mapped: one that group or world may write or search is refused (`rerail_blocks::mapped`).
pub fn private_dir(dir: &Path) -> std::io::Result<()> {
    rerail_blocks::mapped::make_folder(dir)
}

/// A new file's name on the disk before the commit that names it, with `Flush::Synced`; otherwise the OS's to write
/// (decision 0481).
pub fn sync_dir(dir: &Path, flush: rerail_blocks::block::Flush) -> std::io::Result<()> {
    if !flush.waits() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        std::fs::File::open(dir)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        Ok(())
    }
}

/// The atoms blocks of the store at `from` copied beside the store at `to` (in place of any there): a store copied
/// whole (`VACUUM INTO` the file, then this). Each file is cloned where the file system makes one (APFS). A process
/// still mapping a file it replaces keeps it (unlinked, never truncated).
pub fn copy_blocks(from: &Path, to: &Path) -> std::io::Result<()> {
    let (blocks, into) = (atoms_dir(from), atoms_dir(to));
    if into.exists() {
        std::fs::remove_dir_all(&into)?;
    }
    let Ok(entries) = std::fs::read_dir(&blocks) else { return Ok(()) };
    private_dir(&into)?;
    for e in entries.flatten() {
        let name = e.file_name();
        if name.to_string_lossy().ends_with(".new") {
            continue;
        }
        clone_file(&e.path(), &into.join(name))?;
    }
    Ok(())
}

/// `to`, a clone of `from` where the file system makes one (APFS), else a copy.
pub fn clone_file(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(target_vendor = "apple")]
    {
        use std::os::unix::ffi::OsStrExt as _;
        let a = std::ffi::CString::new(from.as_os_str().as_bytes())?;
        let b = std::ffi::CString::new(to.as_os_str().as_bytes())?;
        // SAFETY: both are NUL-terminated paths that live across the call.
        if unsafe { libc::clonefile(a.as_ptr(), b.as_ptr(), 0) } == 0 {
            return Ok(());
        }
    }
    std::fs::copy(from, to).map(|_| ())
}

/// Freezes every block of the store at `database` (a template, about to be copied): each shrinks to what it holds,
/// and a copy's first write starts a block of its own. Ids and rows do not change.
pub fn freeze_blocks(database: &Path) -> StoreResult<()> {
    let connection = Connection::open(database)?;
    let dir = atoms_dir(database);
    for r in rows(&connection)? {
        let path = dir.join(&r.name);
        match AtomsW::reopen(&path, r.upto, rerail_store_base::content_store::flush_of(&connection)) {
            Ok(w) => checked(w, AtomsW::tag, r.tag, &path)?.freeze().map_err(io(&path))?,
            Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => {}
            Err(e) => return Err(io(&path)(e)),
        }
    }
    Ok(())
}

/// Appends `strings` the store does not hold yet at its end, in a write transaction of `connection`'s own, as
/// another process would (tests of forks, decision 0170, and `RERAIL_TEST_FORK_AFTER`). Returns how many were new and
/// the store's end after.
pub fn append_as_another(connection: &Connection, strings: &[String]) -> StoreResult<(usize, Sym)> {
    let path = connection.path().filter(|p| !p.is_empty()).map(PathBuf::from).ok_or_else(|| StoreError::Invalid("not a store on disk".into()))?;
    let own = connection.is_autocommit();
    if own {
        connection.execute_batch("BEGIN IMMEDIATE")?;
    }
    let done = (|| {
        let mut stored = Stored::new(Some(&path));
        let rows = rows(connection)?;
        let end = end_of(&rows);
        stored.learn(&rows);
        stored.view_to(end)?;
        let mut seen = std::collections::HashSet::new();
        let fresh: Vec<&String> = strings.iter().filter(|s| !s.is_empty() && stored.find(s, super::hash_str(s)).is_none() && seen.insert(s.as_str())).collect();
        let end = stored.append(connection, end, fresh.iter().map(|s| (s.as_str(), super::hash_str(s))))?;
        Ok((fresh.len(), end))
    })();
    if own {
        match &done {
            Ok(_) => connection.execute_batch("COMMIT")?,
            Err(_) => connection.execute_batch("ROLLBACK")?,
        }
    }
    done
}

/// Every stored atom of `connection`'s store, by id (atom 0 the empty string): what its blocks hold, read on its rows.
pub fn every_stored(connection: &Connection) -> StoreResult<Vec<String>> {
    let path = connection.path().filter(|p| !p.is_empty()).map(PathBuf::from);
    let mut stored = Stored::new(path.as_deref());
    let rows = rows(connection)?;
    let end = end_of(&rows);
    stored.learn(&rows);
    stored.view_to(end)?;
    let mut out = vec![String::new()];
    for id in 1..end {
        out.push(stored.str(id).ok_or_else(|| StoreError::Corrupt(format!("stored atom {id} is in no block")))?.to_owned());
    }
    Ok(out)
}
