//! The roots observers push (06 S3): a directory snapshot, hashed into Git trees here, and a Git
//! checkout's `HEAD` tree, read by W's `git_workspace`. Each stores its trees and the sources of
//! the files a family reads (paths with a tape dialect), each source under its Git blob id, so a
//! path name's digest finds its source (`families::blob_source`).

use crate::code_rule_dsl::language::label_of_path;
use crate::content_store::{FactStore, GitTree, GitTreeEntry, HashKey, StoreError, StoreResult};
use crate::git_workspace;
use std::path::Path;

const BLOB: u16 = 0o100644;
const EXECUTABLE: u16 = 0o100755;
const TREE: u16 = 0o040000;

fn git_hash(kind: gix::objs::Kind, bytes: &[u8]) -> StoreResult<[u8; 20]> {
    let id = gix::objs::compute_hash(gix::hash::Kind::Sha1, kind, bytes)
        .map_err(|error| StoreError::Invalid(format!("cannot hash a Git object: {error}")))?;
    Ok(id.as_bytes().try_into().expect("a SHA-1 is twenty bytes"))
}

/// Stores `bytes` under the Git blob id `blob` unless a source has that alias already.
fn store_source(store: &dyn FactStore, blob: HashKey, bytes: &[u8]) -> StoreResult<()> {
    if store.source_by_alias(blob)?.is_none() {
        store.put_source(bytes, &[blob])?;
    }
    Ok(())
}

/// Snapshots the directory `root` as Git trees (SHA-1, Git's own entry order and encoding, so a
/// clean checkout's snapshot is its `HEAD` tree), stores them and the sources of its files with a
/// language, and returns the root tree's id. `.git` and symbolic links are left out, and so are
/// empty directories, as Git leaves them out.
pub fn directory_root(store: &dyn FactStore, root: &Path) -> StoreResult<HashKey> {
    buffered_root(store, root, &std::collections::BTreeMap::new())
}

/// `directory_root` with editor buffers over it (the buffers observer, O2): each buffer's bytes
/// stand for the file at its path (relative, `/`-separated), on disk or not yet, in place of what
/// is on disk.
pub fn buffered_root(store: &dyn FactStore, root: &Path, buffers: &std::collections::BTreeMap<String, Vec<u8>>) -> StoreResult<HashKey> {
    let mut trees = Vec::new();
    let id = directory_tree(store, Some(root), "", buffers, &mut trees)?.unwrap_or(git_hash(gix::objs::Kind::Tree, b"")?);
    if trees.is_empty() {
        trees.push(GitTree { id: HashKey::git_sha1(id), prefix: String::new(), entries: Vec::new() });
    }
    store.put_git_trees_bulk(&trees)?;
    Ok(HashKey::git_sha1(id))
}

type Child = (String, bool, Option<std::path::PathBuf>);
type Buffers = std::collections::BTreeMap<String, Vec<u8>>;

fn disk_child(entry: std::fs::DirEntry) -> StoreResult<Option<Child>> {
    let Ok(name) = entry.file_name().into_string() else { return Ok(None) };
    let kind = entry.file_type().map_err(|e| StoreError::io("stat", &entry.path())(e))?;
    Ok((name != ".git" && !kind.is_symlink()).then(|| (name, kind.is_dir(), Some(entry.path()))))
}

fn disk_children(dir: &Path) -> StoreResult<Vec<Child>> {
    let mut children = Vec::new();
    let list = StoreError::io("list", dir);
    for entry in std::fs::read_dir(dir).map_err(list)? {
        let entry = entry.map_err(list)?;
        if let Some(child) = disk_child(entry)? {
            children.push(child);
        }
    }
    Ok(children)
}

fn include_buffers(children: &mut Vec<Child>, prefix: &str, buffers: &Buffers) {
    let below = if prefix.is_empty() { String::new() } else { format!("{prefix}/") };
    for path in buffers.keys().filter_map(|path| path.strip_prefix(below.as_str())) {
        let (name, is_dir) = path.split_once('/').map_or((path, false), |(name, _)| (name, true));
        if !name.is_empty() && !children.iter().any(|(held, _, _)| held == name) {
            children.push((name.to_owned(), is_dir, None));
        }
    }
    // Git orders a tree's entries by name, a directory's as if it ended in '/'.
    children.sort_by(|(a, a_dir, _), (b, b_dir, _)| {
        let key = |name: &str, dir: bool| [name.as_bytes(), if dir { b"/" } else { b"" }].concat();
        key(a, *a_dir).cmp(&key(b, *b_dir))
    });
}

fn file_bytes(buffer: Option<&Vec<u8>>, path: Option<&Path>) -> StoreResult<Option<Vec<u8>>> {
    match (buffer, path) {
        (Some(bytes), _) => Ok(Some(bytes.clone())),
        (None, Some(path)) => match std::fs::read(path) {
            Ok(bytes) => Ok(Some(bytes)),
            // Gone since its folder was listed (or under a folder now a file): no entry.
            Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => Ok(None),
            Err(e) => Err(StoreError::io("read", path)(e)),
        },
        (None, None) => Ok(None),
    }
}

fn file_entry(store: &dyn FactStore, child: &str, path: Option<&Path>, buffers: &Buffers) -> StoreResult<Option<(u16, [u8; 20])>> {
    let Some(bytes) = file_bytes(buffers.get(child), path)? else { return Ok(None) };
    let id = git_hash(gix::objs::Kind::Blob, &bytes)?;
    if label_of_path(child).is_some() {
        store_source(store, HashKey::git_sha1(id), &bytes)?;
    }
    Ok(Some((file_mode(path)?, id)))
}

fn file_mode(path: Option<&Path>) -> StoreResult<u16> {
    Ok(if path.map(executable).transpose()?.unwrap_or(false) { EXECUTABLE } else { BLOB })
}

/// The tree of `dir` at `prefix` (`None`: a directory only buffers hold), with `buffers` over
/// it, pushed onto `trees` after its subtrees; `None` when empty.
fn directory_tree(
    store: &dyn FactStore,
    dir: Option<&Path>,
    prefix: &str,
    buffers: &Buffers,
    trees: &mut Vec<GitTree>,
) -> StoreResult<Option<[u8; 20]>> {
    let mut children = dir.map(disk_children).transpose()?.unwrap_or_default();
    include_buffers(&mut children, prefix, buffers);
    let mut entries = Vec::with_capacity(children.len());
    let mut encoded = Vec::new();
    for (name, is_dir, path) in children {
        let child = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        let entry = if is_dir {
            directory_tree(store, path.as_deref(), &child, buffers, trees)?.map(|id| (TREE, id))
        } else {
            file_entry(store, &child, path.as_deref(), buffers)?
        };
        let Some((mode, id)) = entry else { continue };
        encoded.extend_from_slice(format!("{mode:o} {name}\0").as_bytes());
        encoded.extend_from_slice(&id);
        entries.push(GitTreeEntry { name, mode, target: HashKey::git_sha1(id) });
    }
    if entries.is_empty() {
        return Ok(None);
    }
    let id = git_hash(gix::objs::Kind::Tree, &encoded)?;
    trees.push(GitTree { id: HashKey::git_sha1(id), prefix: prefix.to_owned(), entries });
    Ok(Some(id))
}

#[cfg(unix)]
fn executable(path: &Path) -> StoreResult<bool> {
    use std::os::unix::fs::PermissionsExt as _;
    Ok(std::fs::metadata(path).map_err(StoreError::io("stat", path))?.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn executable(_: &Path) -> StoreResult<bool> {
    Ok(false)
}

/// The `HEAD` tree of the Git checkout containing `root` (W's discovery), stored with the
/// committed sources of its files with a language, as Git holds them; worktree edits are not
/// part of `HEAD` (a directory snapshot observes them).
pub fn git_root(store: &dyn FactStore, root: &Path) -> StoreResult<HashKey> {
    let workspace = git_workspace::discover(root).map_err(|error| StoreError::Invalid(format!("{error:?}")))?;
    store.put_git_trees_bulk(&workspace.trees)?;
    let repository = crate::git_access::opener::open(&workspace.worktree_root)
        .map_err(|error| StoreError::Invalid(format!("cannot open the Git repository: {error}")))?;
    for file in workspace.base_files.iter().filter(|file| label_of_path(&file.path).is_some()) {
        if store.source_by_alias(file.blob)?.is_some() {
            continue;
        }
        let id = gix::ObjectId::from_bytes_or_panic(&file.blob.git_sha1_bytes().ok_or_else(|| {
            StoreError::Invalid("only SHA-1 repositories are observed".to_owned())
        })?);
        let blob = repository
            .find_object(id)
            .map_err(|error| StoreError::Invalid(format!("cannot read a committed blob: {error}")))?;
        store.put_source(&blob.data, &[file.blob])?;
    }
    Ok(workspace.root_tree)
}
