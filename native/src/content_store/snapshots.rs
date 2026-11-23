//! Git tree and snapshot storage.

use super::compression::{compress_source, compress_tape, file_tag};
use super::connection::{CACHE_KIB, ThreadConnection};
use super::objects::{compress_documents, put_source_tx, put_tape_tx, validate_tape_payload};
#[cfg(any(test, feature = "test-hooks"))]
use super::rows::intern_string;
use super::rows::{hash_params, intern_hash, intern_path, validate_relative_path};
use super::{
    ContentStore, GitTree, GitTreeEntry, HashKey, MAX_PUBLICATION_BATCH, OperationDeadline,
    STRING_PATH_COMPONENT, SnapshotFilePublication, SnapshotId, SourceId, StoreError, StoreResult,
    StoredFile, TapeId, WorkspaceId, WorkspaceRegistration,
};
#[allow(unused_imports)]
use crate::content_store::connection::Cached as _;
use rusqlite::{CachedStatement, Connection, OptionalExtension, TransactionBehavior, params};
use std::collections::{BTreeSet, HashMap, HashSet};
#[cfg(any(test, feature = "test-hooks"))]
use std::sync::atomic::Ordering;

/// Entry budget of one git-tree publication transaction: cold publication of a large checkout
/// commits a few hundred entries at a time instead of one transaction per tree.
pub(super) const GIT_TREE_BATCH_ENTRIES: usize = 512;

/// Entry threshold above which bulk Git-tree publication temporarily expands the writer's SQLite
/// page cache, on every platform: the pages a batch writes stay in SQLite's own cache whether or
/// not reads come through the store's memory map (off on Windows), so a cold
/// multi-hundred-thousand-file checkout would spill them from a 1 MB cache.
const BULK_CACHE_THRESHOLD: usize = 4_096;
const BULK_CACHE_KIB: i64 = 131_072;

struct BulkCacheGuard<'a> {
    connection: &'a ThreadConnection,
}

impl<'a> BulkCacheGuard<'a> {
    fn enter(connection: &'a ThreadConnection) -> Self {
        if let Ok(guard) = connection.lock() {
            let _ = guard.pragma_update(None, "cache_size", -BULK_CACHE_KIB);
        }
        Self { connection }
    }
}

impl Drop for BulkCacheGuard<'_> {
    fn drop(&mut self) {
        if let Ok(guard) = self.connection.lock() {
            let _ = guard.pragma_update(None, "cache_size", -CACHE_KIB);
            let _ = guard.execute_batch("PRAGMA shrink_memory");
        }
    }
}

struct PreparedEntry<'a> {
    name: &'a str,
    name_hash: HashKey,
    mode: i64,
    kind: i64,
    target: HashKey,
}

struct PreparedTree<'a> {
    id: HashKey,
    entry_count: i64,
    entries: Vec<PreparedEntry<'a>>,
}

fn valid_tree_entry_name(name: &str) -> bool {
    !name.is_empty() && !name.contains('/') && name != "." && name != ".."
}

fn tree_entry_kind(mode: u16) -> i64 {
    match mode {
        0o040000 => 1,
        0o160000 => 3,
        _ => 2,
    }
}

fn prepare_tree_entry<'a>(
    entry: &'a GitTreeEntry,
    name_hashes: &mut HashMap<&'a str, HashKey>,
) -> StoreResult<PreparedEntry<'a>> {
    if !valid_tree_entry_name(&entry.name) {
        return Err(StoreError::Invalid(
            "Git tree entry name is invalid".to_owned(),
        ));
    }
    let name = entry.name.as_str();
    let name_hash = *name_hashes
        .entry(name)
        .or_insert_with(|| HashKey::sha256(name.as_bytes()));
    Ok(PreparedEntry {
        name,
        name_hash,
        mode: i64::from(entry.mode),
        kind: tree_entry_kind(entry.mode),
        target: entry.target,
    })
}

fn prepare_tree<'a>(
    tree: &'a GitTree,
    name_hashes: &mut HashMap<&'a str, HashKey>,
) -> StoreResult<PreparedTree<'a>> {
    let mut tree_names = HashSet::with_capacity(tree.entries.len());
    let mut entries = Vec::with_capacity(tree.entries.len());
    for entry in &tree.entries {
        let prepared = prepare_tree_entry(entry, name_hashes)?;
        tree_names.insert(prepared.name);
        entries.push(prepared);
    }
    Ok(PreparedTree {
        id: tree.id,
        entry_count: i64::try_from(tree_names.len()).unwrap_or(i64::MAX),
        entries,
    })
}

fn missing_entry_count(trees: &[GitTree], skip: &BTreeSet<HashKey>) -> usize {
    trees
        .iter()
        .filter(|tree| !skip.contains(&tree.id))
        .map(|tree| tree.entries.len())
        .sum()
}

struct HashStringStmts<'conn> {
    sel_hash: CachedStatement<'conn>,
    ins_hash: CachedStatement<'conn>,
    sel_string: CachedStatement<'conn>,
    ins_string: CachedStatement<'conn>,
}

impl<'conn> HashStringStmts<'conn> {
    fn new(tx: &'conn Connection) -> StoreResult<Self> {
        Ok(Self {
            sel_hash: tx.prepare_cached(
                "SELECT hash_id FROM hashes INDEXED BY hashes_by_prefix \
                 WHERE algorithm_id=?1 AND lane0=?2 AND lane1=?3 AND lane2=?4 AND lane3=?5",
            )?,
            ins_hash: tx.prepare_cached(
                "INSERT INTO hashes(algorithm_id,lane0,lane1,lane2,lane3) VALUES (?1,?2,?3,?4,?5)",
            )?,
            sel_string: tx.prepare_cached(
                "SELECT string_id,collision_ordinal,value FROM strings \
                 WHERE domain_id=?1 AND content_hash_id=?2 ORDER BY collision_ordinal",
            )?,
            ins_string: tx.prepare_cached(
                "INSERT INTO strings(domain_id,content_hash_id,collision_ordinal,value) VALUES (?1,?2,?3,?4)",
            )?,
        })
    }
}

fn read_string_candidate(row: &rusqlite::Row<'_>, value: &str) -> StoreResult<Result<i64, i64>> {
    let text = row.get_ref(2)?.as_str().map_err(rusqlite::Error::from)?;
    if text == value {
        return Ok(Ok(row.get(0)?));
    }
    Ok(Err(row.get::<_, i64>(1)?.saturating_add(1)))
}

struct TreeWriterStmts<'conn> {
    hs: HashStringStmts<'conn>,
    upsert_tree: CachedStatement<'conn>,
    ins_entry: CachedStatement<'conn>,
}

impl<'conn> TreeWriterStmts<'conn> {
    fn new(tx: &'conn Connection) -> StoreResult<Self> {
        Ok(Self {
            hs: HashStringStmts::new(tx)?,
            upsert_tree: tx.prepare_cached(
                "INSERT INTO git_trees(tree_hash_id,complete,entry_count) VALUES (?1,1,?2) \
                 ON CONFLICT(tree_hash_id) DO UPDATE SET complete=1,entry_count=excluded.entry_count \
                 RETURNING tree_id",
            )?,
            ins_entry: tx.prepare_cached(
                "INSERT INTO git_tree_entries(tree_id,name_string_id,mode_id,object_kind_id,target_hash_id) \
                 VALUES (?1,?2,?3,?4,?5) \
                 ON CONFLICT(tree_id,name_string_id) DO UPDATE SET \
                 mode_id=excluded.mode_id,object_kind_id=excluded.object_kind_id,target_hash_id=excluded.target_hash_id",
            )?,
        })
    }

    fn intern_hash(
        &mut self,
        cache: &mut HashMap<HashKey, i64>,
        key: HashKey,
    ) -> StoreResult<(i64, bool)> {
        if let Some(&id) = cache.get(&key) {
            return Ok((id, false));
        }
        let params = hash_params(key);
        if let Some(id) = self
            .hs
            .sel_hash
            .query_row(params, |row| row.get(0))
            .optional()?
        {
            cache.insert(key, id);
            return Ok((id, false));
        }
        let id = self.hs.ins_hash.insert(params)?;
        cache.insert(key, id);
        Ok((id, true))
    }

    fn find_string(&mut self, hash_id: i64, value: &str) -> StoreResult<Result<i64, i64>> {
        let mut rows = self
            .hs
            .sel_string
            .query(params![STRING_PATH_COMPONENT, hash_id])?;
        let mut ordinal = 0_i64;
        while let Some(row) = rows.next()? {
            match read_string_candidate(row, value)? {
                Ok(id) => return Ok(Ok(id)),
                Err(next) => ordinal = ordinal.max(next),
            }
        }
        Ok(Err(ordinal))
    }

    fn resolve_name_id(&mut self, hash_id: i64, is_new: bool, name: &str) -> StoreResult<i64> {
        let ordinal = if is_new {
            0_i64
        } else {
            match self.find_string(hash_id, name)? {
                Ok(id) => return Ok(id),
                Err(next) => next,
            }
        };
        Ok(self
            .hs
            .ins_string
            .insert(params![STRING_PATH_COMPONENT, hash_id, ordinal, name])?)
    }

    fn intern_name<'a>(
        &mut self,
        hashes: &mut HashMap<HashKey, i64>,
        names: &mut HashMap<&'a str, i64>,
        name: &'a str,
        name_hash: HashKey,
    ) -> StoreResult<i64> {
        if let Some(&id) = names.get(name) {
            return Ok(id);
        }
        let (hash_id, is_new) = self.intern_hash(hashes, name_hash)?;
        let id = self.resolve_name_id(hash_id, is_new, name)?;
        names.insert(name, id);
        Ok(id)
    }

    fn write_entry<'a>(
        &mut self,
        tree_id: i64,
        entry: &PreparedEntry<'a>,
        hashes: &mut HashMap<HashKey, i64>,
        names: &mut HashMap<&'a str, i64>,
    ) -> StoreResult<()> {
        let name_id = self.intern_name(hashes, names, entry.name, entry.name_hash)?;
        let (target_id, _) = self.intern_hash(hashes, entry.target)?;
        self.ins_entry
            .execute(params![tree_id, name_id, entry.mode, entry.kind, target_id])?;
        Ok(())
    }

    fn write_tree<'a>(
        &mut self,
        tree: &PreparedTree<'a>,
        hashes: &mut HashMap<HashKey, i64>,
        names: &mut HashMap<&'a str, i64>,
    ) -> StoreResult<()> {
        let (tree_hash_id, _) = self.intern_hash(hashes, tree.id)?;
        let tree_id: i64 = self
            .upsert_tree
            .query_row(params![tree_hash_id, tree.entry_count], |row| row.get(0))?;
        for entry in &tree.entries {
            self.write_entry(tree_id, entry, hashes, names)?;
        }
        Ok(())
    }
}

/// The condition under which tree row `t` is complete: publication marked it, and it still has
/// every entry that publication counted. The count reads the entry key's `tree_id` prefix, so a
/// partial entry set is republished whichever writer deleted from it.
macro_rules! complete_git_tree {
    () => {
        "t.complete=1 AND t.entry_count=(SELECT count(*) FROM git_tree_entries e WHERE e.tree_id=t.tree_id)"
    };
}

#[cfg(any(test, feature = "test-hooks"))]
thread_local! {
    /// Runs on this thread after every committed Git-tree write transaction, so tests can let
    /// another connection collect between publication's transactions.
    pub static AFTER_GIT_TREE_TRANSACTION: std::cell::RefCell<Option<Box<dyn FnMut()>>> =
        const { std::cell::RefCell::new(None) };
}

impl ContentStore {
    #[cfg(any(test, feature = "test-hooks"))]
    pub fn reset_git_tree_write_count(&self) {
        self.git_tree_write_count.store(0, Ordering::Relaxed);
        self.git_tree_lookup_count.store(0, Ordering::Relaxed);
        self.git_tree_transactions.store(0, Ordering::Relaxed);
    }

    /// Write transactions git-tree publication opened since the last reset.
    #[cfg(any(test, feature = "test-hooks"))]
    pub fn git_tree_transactions(&self) -> usize {
        self.git_tree_transactions.load(Ordering::Relaxed)
    }

    #[cfg(any(test, feature = "test-hooks"))]
    pub fn git_tree_write_count(&self) -> usize {
        self.git_tree_write_count.load(Ordering::Relaxed)
    }

    #[cfg(any(test, feature = "test-hooks"))]
    pub fn git_tree_lookup_count(&self) -> usize {
        self.git_tree_lookup_count.load(Ordering::Relaxed)
    }

    /// Publishes `trees`, records a snapshot over `root_tree`, one of them, and registers
    /// `workspace` over that snapshot in the snapshot's own transaction: collection deletes every
    /// snapshot no workspace references, so the snapshot commits referenced. Collection also
    /// deletes every tree no snapshot reaches, so it can delete the root after its publication and
    /// before the snapshot exists: the snapshot's transaction then rewrites the root, which commits
    /// reachable. A child collected the same way is republished by the next publication; the
    /// store reads tree entries only to publish and to collect them. The workspace lease starts in
    /// that transaction, so a slow publication never registers an already-expired lease.
    pub fn publish_snapshot(
        &self,
        trees: &[GitTree],
        root_tree: HashKey,
        scanner_version: i64,
        grammar_set: HashKey,
        tape_format_version: i64,
        workspace: &WorkspaceRegistration<'_>,
    ) -> StoreResult<(SnapshotId, WorkspaceId)> {
        workspace.validate()?;
        // The Git-tree batches and the snapshot's own transaction wait on other writers for one
        // deadline in all.
        let _deadline = OperationDeadline::enter();
        let root = trees
            .iter()
            .rev()
            .find(|tree| tree.id == root_tree)
            .ok_or_else(|| {
                StoreError::Invalid("snapshot root is not one of its Git trees".to_owned())
            })?;
        self.put_git_trees_bulk(trees)?;
        let snapshot = |transaction: &Connection| {
            insert_snapshot(
                transaction,
                root_tree,
                scanner_version,
                grammar_set,
                tape_format_version,
            )
        };
        self.git_tree_transaction(|transaction| {
            let snapshot_id = match snapshot(transaction)? {
                Some(snapshot_id) => snapshot_id,
                None => {
                    self.git_tree_batch_writer(&[root])?(transaction)?;
                    snapshot(transaction)?.ok_or_else(|| {
                        StoreError::Invalid("snapshot root Git tree is not published".to_owned())
                    })?
                }
            };
            let lease_until = super::unix_seconds()?.saturating_add(workspace.lease_seconds);
            Ok((
                snapshot_id,
                workspace.register(transaction, snapshot_id, lease_until)?,
            ))
        })
    }

    /// Publish every tree not yet stored. Missing trees are packed whole into write transactions
    /// of up to `GIT_TREE_BATCH_ENTRIES` entries; a larger tree is written alone. A tree's row and
    /// all of its entries therefore always commit together.
    pub fn put_git_trees_bulk(&self, trees: &[GitTree]) -> StoreResult<()> {
        let mut skip = self.present_git_tree_ids(trees)?;
        let _bulk_cache = (missing_entry_count(trees, &skip) >= BULK_CACHE_THRESHOLD)
            .then(|| BulkCacheGuard::enter(&self.connection));
        let mut batch = Vec::new();
        let mut batch_entries = 0;
        for tree in trees {
            if skip.insert(tree.id) {
                self.push_tree_to_batch(tree, &mut batch, &mut batch_entries)?;
            }
        }
        self.flush_tree_batch(&mut batch, &mut batch_entries)
    }

    fn push_tree_to_batch<'a>(
        &self,
        tree: &'a GitTree,
        batch: &mut Vec<&'a GitTree>,
        batch_entries: &mut usize,
    ) -> StoreResult<()> {
        let entries = tree.entries.len().max(1);
        if !batch.is_empty() && *batch_entries + entries > GIT_TREE_BATCH_ENTRIES {
            self.flush_tree_batch(batch, batch_entries)?;
        }
        batch.push(tree);
        *batch_entries += entries;
        Ok(())
    }

    fn flush_tree_batch(
        &self,
        batch: &mut Vec<&GitTree>,
        batch_entries: &mut usize,
    ) -> StoreResult<()> {
        if !batch.is_empty() {
            self.put_git_tree_batch(batch)?;
            batch.clear();
            *batch_entries = 0;
        }
        Ok(())
    }

    fn present_git_tree_ids(&self, trees: &[GitTree]) -> StoreResult<BTreeSet<HashKey>> {
        let keys = serde_json::to_string(
            &trees
                .iter()
                .map(|tree| (tree.id.algorithm, tree.id.lanes))
                .collect::<Vec<_>>(),
        )
        .map_err(|error| StoreError::Invalid(error.to_string()))?;
        let connection = self
            .connection
            .lock()
            .expect("content store connection unavailable");
        #[cfg(any(test, feature = "test-hooks"))]
        self.git_tree_lookup_count.fetch_add(1, Ordering::Relaxed);
        let found = connection
            .prepare(concat!(
                "SELECT h.algorithm_id,h.lane0,h.lane1,h.lane2,h.lane3 \
                 FROM json_each(?1) i \
                 JOIN hashes h INDEXED BY hashes_by_prefix \
                   ON h.algorithm_id=json_extract(i.value,'$[0]') \
                  AND h.lane0=json_extract(i.value,'$[1][0]') \
                  AND h.lane1=json_extract(i.value,'$[1][1]') \
                  AND h.lane2=json_extract(i.value,'$[1][2]') \
                  AND h.lane3=json_extract(i.value,'$[1][3]') \
                 JOIN git_trees t ON t.tree_hash_id=h.hash_id AND ",
                complete_git_tree!()
            ))?
            .query_map([keys], |row| {
                Ok(HashKey {
                    algorithm: row.get(0)?,
                    lanes: [row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?],
                })
            })?
            .collect::<std::result::Result<BTreeSet<_>, _>>()?;
        Ok(found)
    }

    fn put_git_tree_batch(&self, trees: &[&GitTree]) -> StoreResult<()> {
        let write = self.git_tree_batch_writer(trees)?;
        self.git_tree_transaction(|tx| write(tx))
    }

    /// Runs one Git-tree write transaction.
    fn git_tree_transaction<T>(
        &self,
        mut operation: impl FnMut(&Connection) -> StoreResult<T>,
    ) -> StoreResult<T> {
        let written = self.immediate_transaction(|tx| {
            #[cfg(any(test, feature = "test-hooks"))]
            self.git_tree_transactions.fetch_add(1, Ordering::Relaxed);
            operation(tx)
        });
        #[cfg(any(test, feature = "test-hooks"))]
        if written.is_ok() {
            AFTER_GIT_TREE_TRANSACTION.with(|hook| {
                if let Some(hook) = hook.borrow_mut().as_mut() {
                    hook();
                }
            });
        }
        written
    }

    /// Validates and hashes `trees` once, outside any transaction. The writer stores every tree,
    /// its distinct entry count, and its entries directly through cached prepared statements inside
    /// the caller's transaction, avoiding per-entry JSON encoding and repeated index cross-joins.
    fn git_tree_batch_writer<'a>(
        &'a self,
        trees: &[&'a GitTree],
    ) -> StoreResult<impl Fn(&Connection) -> StoreResult<()> + 'a> {
        #[cfg(any(test, feature = "test-hooks"))]
        self.git_tree_lookup_count.fetch_add(1, Ordering::Relaxed);
        let mut name_hashes = HashMap::new();
        let mut prepared = Vec::with_capacity(trees.len());
        let mut total_entries = 0usize;
        for tree in trees {
            let item = prepare_tree(tree, &mut name_hashes)?;
            total_entries += item.entries.len();
            prepared.push(item);
        }
        let unique_names = name_hashes.len();
        #[cfg(any(test, feature = "test-hooks"))]
        let tree_count = trees.len();
        Ok(move |tx: &Connection| {
            #[cfg(any(test, feature = "test-hooks"))]
            self.git_tree_write_count
                .fetch_add(tree_count, Ordering::Relaxed);
            let mut stmts = TreeWriterStmts::new(tx)?;
            let mut hashes = HashMap::with_capacity(total_entries + unique_names + prepared.len());
            let mut names = HashMap::with_capacity(unique_names);
            for tree in &prepared {
                stmts.write_tree(tree, &mut hashes, &mut names)?;
            }
            Ok(())
        })
    }

    #[cfg(any(test, feature = "test-hooks"))]
    pub fn put_git_tree_entry(
        &self,
        tree: HashKey,
        name: &str,
        mode_id: i64,
        object_kind_id: i64,
        target: HashKey,
    ) -> StoreResult<()> {
        if name.is_empty() || name.contains('/') || name == "." || name == ".." {
            return Err(StoreError::Invalid(
                "Git tree entry name is invalid".to_owned(),
            ));
        }
        self.immediate_transaction(|transaction| {
            let tree_hash_id = intern_hash(transaction, tree)?;
            transaction.execute_cached(
                "INSERT INTO git_trees(tree_hash_id) VALUES (?1) ON CONFLICT(tree_hash_id) DO NOTHING",
                [tree_hash_id],
            )?;
            let tree_id: i64 = transaction.query_row_cached(
                "SELECT tree_id FROM git_trees WHERE tree_hash_id=?1",
                [tree_hash_id],
                |row| row.get(0),
            )?;
            let name_string_id = intern_string(transaction, STRING_PATH_COMPONENT, name)?;
            let target_hash_id = intern_hash(transaction, target)?;
            transaction.execute_cached(
                "INSERT INTO git_tree_entries(tree_id,name_string_id,mode_id,object_kind_id,target_hash_id) VALUES (?1,?2,?3,?4,?5)\
                 ON CONFLICT(tree_id,name_string_id) DO UPDATE SET mode_id=excluded.mode_id,object_kind_id=excluded.object_kind_id,target_hash_id=excluded.target_hash_id",
                params![tree_id, name_string_id, mode_id, object_kind_id, target_hash_id],
            )?;
            Ok(())
        })
    }

    /// Records a snapshot over an already-published root tree; a missing or partial root is
    /// rejected rather than stored as an empty tree that publication would later skip.
    #[cfg(any(test, feature = "test-hooks"))]
    pub fn put_snapshot(
        &self,
        root_tree: HashKey,
        scanner_version: i64,
        grammar_set: HashKey,
        tape_format_version: i64,
    ) -> StoreResult<SnapshotId> {
        self.immediate_transaction(|transaction| {
            insert_snapshot(
                transaction,
                root_tree,
                scanner_version,
                grammar_set,
                tape_format_version,
            )?
            .ok_or_else(|| {
                StoreError::Invalid("snapshot root Git tree is not published".to_owned())
            })
        })
    }

    pub fn put_snapshot_file(
        &self,
        snapshot_id: SnapshotId,
        path: &str,
        source_id: SourceId,
        tape_id: Option<TapeId>,
    ) -> StoreResult<()> {
        validate_relative_path(path)?;
        let mut connection = self
            .connection
            .lock()
            .expect("content store mutex poisoned");
        let transaction =
            super::connection::begin(&mut connection, TransactionBehavior::Immediate)?;
        let path_id = intern_path(&transaction, path)?;
        transaction.execute_cached(
            "INSERT INTO snapshot_files(snapshot_id,path_id,source_id,tape_id) VALUES (?1,?2,?3,?4)\
             ON CONFLICT(snapshot_id,path_id) DO UPDATE SET source_id=excluded.source_id,tape_id=excluded.tape_id",
            params![snapshot_id.0, path_id, source_id.0, tape_id.map(|id| id.0)],
        )?;
        self.commit(transaction)?;
        Ok(())
    }

    pub fn publish_snapshot_file(
        &self,
        snapshot_id: SnapshotId,
        publication: SnapshotFilePublication<'_>,
    ) -> StoreResult<StoredFile> {
        self.publish_snapshot_files(snapshot_id, &[publication])?
            .into_iter()
            .next()
            .ok_or_else(|| StoreError::Invalid("snapshot publication is empty".to_owned()))
    }

    pub fn publish_snapshot_files(
        &self,
        snapshot_id: SnapshotId,
        publications: &[SnapshotFilePublication<'_>],
    ) -> StoreResult<Vec<StoredFile>> {
        self.require_write_capacity()?;
        if publications.is_empty() || publications.len() > MAX_PUBLICATION_BATCH {
            return Err(StoreError::Invalid(format!(
                "snapshot publication batch must contain 1 to {MAX_PUBLICATION_BATCH} files"
            )));
        }
        let mut prepared = Vec::with_capacity(publications.len());
        for publication in publications {
            validate_relative_path(publication.path)?;
            validate_tape_payload(publication.tape)?;
            let source_frame = compress_source(
                publication.source,
                self.compression_level,
                file_tag(publication.path, publication.tape.map(|tape| tape.bytes)),
            )?;
            let tape_frame = publication
                .tape
                .map(|payload| compress_tape(payload.bytes, self.compression_level))
                .transpose()?;
            let document_frames = publication
                .tape
                .map(|payload| compress_documents(payload.documents, self.compression_level))
                .transpose()?
                .unwrap_or_default();
            prepared.push((publication, source_frame, tape_frame, document_frames));
        }
        let mut connection = self
            .connection
            .lock()
            .expect("content store mutex poisoned");
        let transaction =
            super::connection::begin(&mut connection, TransactionBehavior::Immediate)?;
        let mut stored = Vec::with_capacity(prepared.len());
        for (publication, source_frame, tape_frame, document_frames) in prepared {
            let source_id = put_source_tx(
                &transaction,
                publication.source,
                &source_frame,
                publication.aliases,
            )?;
            let tape_id = match (publication.tape, tape_frame.as_deref()) {
                (Some(payload), Some(frame)) => Some(put_tape_tx(
                    &transaction,
                    source_id,
                    payload,
                    frame,
                    &document_frames,
                )?),
                (None, None) => None,
                _ => unreachable!("tape frame follows tape payload"),
            };
            let path_id = intern_path(&transaction, publication.path)?;
            transaction.execute_cached(
                "INSERT INTO snapshot_files(snapshot_id,path_id,source_id,tape_id) VALUES (?1,?2,?3,?4)\
                 ON CONFLICT(snapshot_id,path_id) DO UPDATE SET source_id=excluded.source_id,tape_id=excluded.tape_id",
                params![snapshot_id.0, path_id, source_id.0, tape_id.map(|id| id.0)],
            )?;
            stored.push(StoredFile {
                source: source_id,
                tape: tape_id,
            });
        }
        self.commit(transaction)?;
        Ok(stored)
    }
}

/// Records the snapshot over `root_tree` while that tree is complete; `None` when it is not.
fn insert_snapshot(
    transaction: &Connection,
    root_tree: HashKey,
    scanner_version: i64,
    grammar_set: HashKey,
    tape_format_version: i64,
) -> StoreResult<Option<SnapshotId>> {
    let Some(tree_id) = transaction
        .query_row(
            concat!(
                "SELECT t.tree_id FROM hashes h INDEXED BY hashes_by_prefix \
                 JOIN git_trees t ON t.tree_hash_id=h.hash_id AND ",
                complete_git_tree!(),
                " WHERE h.algorithm_id=?1 AND h.lane0=?2 AND h.lane1=?3 AND h.lane2=?4 AND h.lane3=?5"
            ),
            hash_params(root_tree),
            |row| row.get::<_, i64>(0),
        )
        .optional()?
    else {
        return Ok(None);
    };
    let grammar_hash_id = intern_hash(transaction, grammar_set)?;
    transaction.execute_cached(
        "INSERT INTO snapshots(root_tree_id,scanner_version,grammar_set_hash_id,tape_format_version)\
         VALUES (?1,?2,?3,?4) ON CONFLICT(root_tree_id,scanner_version,grammar_set_hash_id,tape_format_version) DO NOTHING",
        params![tree_id, scanner_version, grammar_hash_id, tape_format_version],
    )?;
    let snapshot_id = transaction.query_row_cached(
        "SELECT snapshot_id FROM snapshots WHERE root_tree_id=?1 AND scanner_version=?2 AND grammar_set_hash_id=?3 AND tape_format_version=?4",
        params![tree_id, scanner_version, grammar_hash_id, tape_format_version],
        |row| row.get(0),
    )?;
    Ok(Some(SnapshotId(snapshot_id)))
}
