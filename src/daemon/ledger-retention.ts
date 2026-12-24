/**
 * How long a session's ledger stays in its records folder (`SESSION_LEDGER` and the watermarks beside it,
 * `<storage root>/<session folder>/`): the day limit of the database's history decides it (`history-retention.ts`), so
 * one setting bounds everything a hook records. A ledger goes once nothing wrote it for the day limit and its session is
 * neither open nor ended within the day limit in the database. A session its agent resumes within the day limit reads
 * its ledger back whole, its conversation rules, open calls and what it owes its agent included, though the size limit
 * removed its record from the database; a session the database holds open keeps its ledger however old. The size limit
 * counts the database alone.
 *
 * Only the session folders the database records are read: each one a session's open recorded (`ledger_folders`), and
 * those in each checkout's and each session folder's `.rerail/sessions` and in the root `RERAIL_STORAGE_ROOT` names for
 * them in this process. A pass records each folder it finds there and forgets each recorded one that was removed, so a
 * ledger stays found after the size limit or `rerail reset` removed its session's row. Below the innermost `.rerail`
 * every folder must be a real one, as for every session record (`ledger-paths.ts`): a committed link there could point
 * the removal anywhere. Only a session's own files go, with the two Cursor keeps for it beside its folder, then its
 * folder once that leaves it empty, so a file a person put there stays, and a folder that holds none of them is left
 * as it is: a session that opens makes its folder just before its first line. A folder that cannot be read (a disk
 * away, a checkout removed) is passed over, and stays recorded while it may be on a disk that is away, as checkout
 * pruning keeps a checkout (`checkout-pruning.ts`). The daemon's upkeep runs this on a thread of its own with the file
 * system's synchronous calls, which take none of the threads that serve the daemon's own reads and writes, and goes on
 * without it when a share does not answer (`history-upkeep.ts`).
 */
import { existsSync, lstatSync, readdirSync, rmdirSync, type Stats, unlinkSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { MOUNT_FOLDERS } from "../engine/catalog/repository-registry.js";
import { openRerailDatabase, type RerailDatabase } from "../engine/storage/database.js";
import { historyCutoff, readHistoryLimits } from "../engine/storage/retention/history-retention.js";
import { defaultStorageRoot, resolveSessionPaths, sessionDirectory } from "../runtime/session-paths.js";
import { CURSOR_CLOUD_START, CURSOR_TRANSCRIPT_MARK, SESSION_RECORD_STORES } from "../runtime/session-records.js";

/** The synchronous file calls a sweep makes; tests pass their own. */
export interface LedgerFiles {
  readonly readdir: (path: string) => string[];
  readonly lstat: (path: string) => Stats;
  readonly unlink: (path: string) => void;
  readonly rmdir: (path: string) => void;
}

/** The file system's own calls, which a sweep makes unless given others. */
export const NODE_LEDGER_FILES: LedgerFiles = {
  readdir: path => readdirSync(path),
  lstat: path => lstatSync(path),
  unlink: path => unlinkSync(path),
  rmdir: path => rmdirSync(path),
};

/** A session folder whose files a sweep could not remove, with the system's code for why. */
export interface LedgerFailure {
  readonly folder: string;
  readonly code: string;
}

/** What a sweep did. */
export interface LedgerUpkeep {
  /** The session folders whose ledger it removed. */
  readonly removed: number;
  /** The bytes their files held. */
  readonly bytes: number;
  /** The folders it could not remove; the next pass tries again. */
  readonly failed: readonly LedgerFailure[];
  /** When the first ledger it kept, of a session the database keeps no longer, is due (epoch ms); now after a failure. */
  readonly dueAt?: number;
}

export interface LedgerUpkeepOptions {
  /** The window's end, epoch ms. */
  readonly now?: number;
  /** Where `RERAIL_STORAGE_ROOT` is read. */
  readonly env?: NodeJS.ProcessEnv;
  readonly files?: LedgerFiles;
}

/** A session's folder is named by its id's SHA-256 (`sessionDirectory`). */
const SESSION_FOLDER = /^[0-9a-f]{64}$/u;
/** The files a session's own folder holds: all a removal takes there. */
const SESSION_FILES = SESSION_RECORD_STORES.filter(store => store.folder === "session").map(store => store.file);
/**
 * The files Cursor keeps for a session beside its folder, `<records folder>/cursor-pending/<session folder's name><file>`
 * (`pendingPath`), that nothing else removes once the session ends: its transcript mark and its cloud start file.
 */
const CURSOR_FILES = [CURSOR_TRANSCRIPT_MARK.file, CURSOR_CLOUD_START.file];

/** The paths of a session's own files: in `folder`, and Cursor's beside it while the folder that holds them is a real one. */
function ownPaths(folder: string, files: LedgerFiles): string[] {
  const pending = join(dirname(folder), "cursor-pending");
  const cursor = found(files, pending)?.isDirectory() === true ? CURSOR_FILES.map(file => join(pending, `${basename(folder)}${file}`)) : [];
  return [...SESSION_FILES.map(name => join(folder, name)), ...cursor];
}

/** What the database says of the ledgers: the sessions that keep theirs, the places and folders it records, and the window. */
interface Recorded {
  /** The folder names of the sessions open, or ended within the day limit. */
  readonly kept: ReadonlySet<string>;
  readonly places: readonly string[];
  /** The session folders recorded in `ledger_folders`, each with the rowid of its row. */
  readonly folders: ReadonlyMap<string, number>;
  readonly cutoff: number;
  readonly now: number;
}

function recorded(database: RerailDatabase, now: number): Recorded {
  const client = database.$client;
  const cutoff = historyCutoff(readHistoryLimits(database), now);
  // An id is a string column of the session table, as is a checkout's path, a session's folder and a ledger's folder.
  const kept = client.prepare("SELECT session_id FROM sessions WHERE ended_at IS NULL OR ended_at >= ?").pluck().all(cutoff) as string[];
  const places = client.prepare("SELECT checkout_path FROM checkouts UNION SELECT cwd FROM sessions").pluck().all() as string[];
  const folders = client.prepare("SELECT folder, rowid AS row FROM ledger_folders").all() as Array<{ folder: string; row: number }>;
  const byFolder = new Map(folders.map(({ folder, row }) => [folder, row]));
  // A session's records folder in an empty root is its folder's name.
  return { kept: new Set(kept.map(id => sessionDirectory("", id))), places, folders: byFolder, cutoff, now };
}

/** The records folders of `places`: each one's own, and the one `RERAIL_STORAGE_ROOT` names for it in `env`. */
function recordsFolders(places: readonly string[], env: NodeJS.ProcessEnv): string[] {
  const folders = new Set<string>();
  for (const place of places) {
    folders.add(defaultStorageRoot(place));
    folders.add(resolveSessionPaths(place, {}, env).storageRoot);
  }
  return [...folders];
}

/** `path` as `lstat` finds it; undefined when it cannot be read. */
function found(files: LedgerFiles, path: string): Stats | undefined {
  try {
    return files.lstat(path);
  } catch {
    return undefined;
  }
}

/** Whether every folder of `root` below its innermost `.rerail` is a real one; a root outside any `.rerail` is used as it is. */
function realBelowRerail(root: string, files: LedgerFiles): boolean {
  const segments = root.split(sep);
  const start = segments.lastIndexOf(".rerail");
  if (start <= 0) return true;
  for (let end = start + 1; end <= segments.length; end += 1) {
    if (found(files, segments.slice(0, end).join(sep))?.isDirectory() !== true) return false;
  }
  return true;
}

/** The names in folder `path`; none when it cannot be read. */
function listed(files: LedgerFiles, path: string): string[] {
  try {
    return files.readdir(path);
  } catch {
    return [];
  }
}

/** The session folders in `root`; none when `root` cannot be read. */
function sessionFolders(root: string, files: LedgerFiles): string[] {
  if (!realBelowRerail(root, files)) return [];
  return listed(files, root).filter(name => SESSION_FOLDER.test(name)).map(name => join(root, name));
}

/** A session's own file in its folder. */
interface LedgerFile {
  readonly path: string;
  readonly stats: Stats;
}

/**
 * The session's own files ({@link ownPaths}), and when its session last wrote them: their newest change. Undefined when
 * `folder` is no real folder or none of them is there.
 */
function ledgerIn(folder: string, files: LedgerFiles): { files: LedgerFile[]; lastWrite: number } | undefined {
  if (found(files, folder)?.isDirectory() !== true) return undefined;
  const own = ownPaths(folder, files).flatMap(path => {
    const stats = found(files, path);
    return stats === undefined ? [] : [{ path, stats }];
  });
  if (own.length === 0) return undefined;
  return { files: own, lastWrite: Math.max(...own.map(file => file.stats.mtimeMs)) };
}

/** The code of the error `call` threw; undefined when it threw none. */
function failure(call: () => void): string | undefined {
  try {
    call();
    return undefined;
  } catch (error) {
    return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : String(error);
  }
}

/**
 * Removes `folder` once the session's files are gone: the code of a removal that failed, none when another pass took
 * the folder first or a person's file keeps it. Windows lists a removed file until every program holding it open lets
 * go, so a folder that still lists one is due again.
 */
function folderLeft(folder: string, files: LedgerFiles): string | undefined {
  const code = failure(() => files.rmdir(folder));
  if (code !== "ENOTEMPTY") return code === "ENOENT" ? undefined : code;
  return listed(files, folder).some(name => SESSION_FILES.includes(name)) ? code : undefined;
}

/**
 * Removes the session's own files, then its folder: the bytes this removal took, none when another pass took them
 * first, or the code of the call that failed.
 */
function removeLedger(folder: string, own: readonly LedgerFile[], files: LedgerFiles): { bytes: number } | { code: string } {
  let bytes = 0;
  for (const file of own) {
    const code = failure(() => files.unlink(file.path));
    if (code === undefined) bytes += file.stats.size;
    else if (code !== "ENOENT") return { code };
  }
  const code = folderLeft(folder, files);
  return code === undefined ? { bytes } : { code };
}

/** What a sweep has done so far. */
interface Sweep {
  removed: number;
  bytes: number;
  readonly failed: LedgerFailure[];
  dueAt: number | undefined;
}

/** Keeps or removes the ledger in `folder`, of a session the database keeps no longer, as its last write decides. */
function sweepFolder(folder: string, known: Recorded, files: LedgerFiles, sweep: Sweep): void {
  const ledger = ledgerIn(folder, files);
  if (ledger === undefined) return;
  if (ledger.lastWrite >= known.cutoff) {
    sweep.dueAt = Math.min(sweep.dueAt ?? Number.POSITIVE_INFINITY, ledger.lastWrite + known.now - known.cutoff);
    return;
  }
  const removal = removeLedger(folder, ledger.files, files);
  if ("code" in removal) {
    sweep.failed.push({ folder, code: removal.code });
    sweep.dueAt = known.now;
  } else {
    // A ledger another pass took between this pass's reads and its removal is that pass's to count.
    sweep.removed += removal.bytes > 0 ? 1 : 0;
    sweep.bytes += removal.bytes;
  }
}

/**
 * Keeps or removes the ledger of each session folder `known` does not keep, among those recorded and those in the
 * records folders of its places: the latter, which the pass then records.
 */
function sweepAll(known: Recorded, env: NodeJS.ProcessEnv, files: LedgerFiles, sweep: Sweep): string[] {
  const seen = recordsFolders(known.places, env).flatMap(root => sessionFolders(root, files));
  const folders = new Set([...seen, ...[...known.folders.keys()].filter(folder => realBelowRerail(dirname(folder), files))]);
  for (const folder of folders) {
    if (!known.kept.has(basename(folder))) sweepFolder(folder, known, files, sweep);
  }
  return seen;
}

/** The codes of an `lstat` that found nothing at its path: ENOTDIR where a part of the path is a file. */
// not checkout-keyed: the error codes of a file system call
const NOTHING_THERE: ReadonlySet<string | undefined> = new Set(["ENOENT", "ENOTDIR"]);

/** The nearest folder above `folder` that `lstat` finds; undefined where one on the way does not answer, or none is there. */
function nearestAbove(folder: string, files: LedgerFiles): string | undefined {
  for (let above = dirname(folder); above !== dirname(above); above = dirname(above)) {
    const code = failure(() => files.lstat(above));
    if (code === undefined) return above;
    if (!NOTHING_THERE.has(code)) return undefined;
  }
  return undefined;
}

/** Whether `folder` may be where a drive was mounted: a folder drives mount in, or an empty one, as an unplugged drive leaves. */
function mountPoint(folder: string, files: LedgerFiles): boolean {
  return MOUNT_FOLDERS[process.platform]?.test(folder) === true || listed(files, folder).length === 0;
}

/**
 * Whether listed `folder` was removed, as checkout pruning tells a removed checkout (`checkout-pruning.ts`): it is not
 * there, and its disk answers. Where its records folder is gone too, the nearest folder above that is there decides,
 * unless a drive may have been mounted there. A folder whose disk does not answer, or with no folder above it there, as
 * a Windows drive letter nothing is mounted at, stays listed.
 */
function removedFolder(folder: string, files: LedgerFiles): boolean {
  if (!NOTHING_THERE.has(failure(() => files.lstat(folder)))) return false;
  const above = nearestAbove(folder, files);
  if (above === undefined) return false;
  if (above === dirname(folder)) return true;
  return !mountPoint(above, files);
}

/**
 * Records each folder of `seen` still there that the database does not list, and forgets each listed folder of a
 * session it keeps no longer that was removed. The folders are read before the write lock is taken, so a share that is
 * slow to answer holds no lock. A session that opens meanwhile records its folder again under a new rowid
 * (`recordLedgerFolder`), and a row is forgotten only under the rowid the pass read, so its row stays. A kept session's
 * folder is not read; nothing takes the lock when nothing changes.
 */
function recordFolders(database: RerailDatabase, known: Recorded, seen: readonly string[], files: LedgerFiles): void {
  const added = seen.filter(folder => !known.folders.has(folder) && found(files, folder)?.isDirectory() === true);
  const removed = [...known.folders].filter(([folder]) => !known.kept.has(basename(folder)) && removedFolder(folder, files));
  if (added.length === 0 && removed.length === 0) return;
  const client = database.$client;
  const add = client.prepare("INSERT INTO ledger_folders (folder) VALUES (?) ON CONFLICT DO NOTHING");
  const forget = client.prepare("DELETE FROM ledger_folders WHERE folder = ? AND rowid = ?");
  client.transaction(() => {
    for (const folder of added) add.run(folder);
    for (const [folder, row] of removed) forget.run(folder, row);
  }).immediate();
}

/**
 * Removes the ledgers past the day limit of the database's history (see the module's comment), one folder at a time,
 * reading the database once first and recording the folders it found once done.
 */
export function keepLedgersWithin(database: RerailDatabase, options: LedgerUpkeepOptions = {}): LedgerUpkeep {
  const known = recorded(database, options.now ?? Date.now());
  const files = options.files ?? NODE_LEDGER_FILES;
  const sweep: Sweep = { removed: 0, bytes: 0, failed: [], dueAt: undefined };
  recordFolders(database, known, sweepAll(known, options.env ?? process.env, files, sweep), files);
  const { dueAt, ...done } = sweep;
  return dueAt === undefined ? done : { ...done, dueAt };
}

/** {@link keepLedgersWithin} on a connection of its own to the file at `path`; nothing for a file not there yet. */
export function keepLedgersWithinFile(path: string, options: LedgerUpkeepOptions = {}): LedgerUpkeep | undefined {
  if (!existsSync(path)) return undefined;
  const database = openRerailDatabase(path);
  try {
    return keepLedgersWithin(database, options);
  } finally {
    database.$client.close();
  }
}
