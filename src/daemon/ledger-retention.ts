/**
 * How long a session's ledger stays in its records folder (`SESSION_LEDGER` and the watermarks beside it,
 * `<storage root>/<session folder>/`): the day limit of the database's history decides it (`history-retention.ts`), so
 * one setting bounds everything a hook records. A ledger goes once nothing wrote it for the day limit and its session is
 * neither open nor ended within the day limit in the database. A session its agent resumes within the day limit reads
 * its ledger back whole, its conversation rules, open calls and what it owes its agent included, though the size limit
 * removed its record from the database; a session the database holds open keeps its ledger however old. The size limit
 * counts the database alone.
 *
 * Only the records folders of the places the database records are read: each checkout's and each session folder's
 * `.rerail/sessions`, and the root `RERAIL_STORAGE_ROOT` names for them in this process. Below the innermost `.rerail`
 * every folder must be a real one, as for every session record (`ledger-paths.ts`): a committed link there could point
 * the removal anywhere. Only a session's own files go, then its folder once that leaves it empty, so a file a person
 * put there stays, and a folder that holds none of them is left as it is: a session that opens makes its folder just
 * before its first line. A folder that cannot be read (a disk away, a checkout removed) is passed over. The daemon's
 * upkeep runs this on its own thread with the file system's synchronous calls, which take none of the threads that
 * serve the daemon's own reads and writes.
 */
import { existsSync, lstatSync, readdirSync, rmdirSync, type Stats, unlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { openRerailDatabase, type RerailDatabase } from "../engine/storage/database.js";
import { historyCutoff, readHistoryLimits } from "../engine/storage/retention/history-retention.js";
import { defaultStorageRoot, resolveSessionPaths, sessionDirectory } from "../runtime/session-paths.js";
import { SESSION_RECORD_STORES } from "../runtime/session-records.js";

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
/** The files a session's own folder holds: all a removal takes. */
const SESSION_FILES = SESSION_RECORD_STORES.filter(store => store.folder === "session").map(store => store.file);
/** Codes of a folder's removal another pass got to first (`ENOENT`), or that met a file a person put there (`ENOTEMPTY`). */
// not checkout-keyed: two error codes, fixed.
const PASSED = new Set(["ENOENT", "ENOTEMPTY"]);

/** What the database says of the ledgers: the sessions that keep theirs, the places it records, and the window. */
interface Recorded {
  /** The folder names of the sessions open, or ended within the day limit. */
  readonly kept: ReadonlySet<string>;
  readonly places: readonly string[];
  readonly cutoff: number;
  readonly now: number;
}

function recorded(database: RerailDatabase, now: number): Recorded {
  const client = database.$client;
  const cutoff = historyCutoff(readHistoryLimits(database), now);
  // An id is a string column of the session table, as is a checkout's path and a session's folder.
  const kept = client.prepare("SELECT session_id FROM sessions WHERE ended_at IS NULL OR ended_at >= ?").pluck().all(cutoff) as string[];
  const places = client.prepare("SELECT checkout_path FROM checkouts UNION SELECT cwd FROM sessions").pluck().all() as string[];
  // A session's records folder in an empty root is its folder's name.
  return { kept: new Set(kept.map(id => sessionDirectory("", id))), places, cutoff, now };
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

/** The session folders in `root` whose session the database keeps no longer; none when `root` cannot be read. */
function unkeptFolders(root: string, kept: ReadonlySet<string>, files: LedgerFiles): string[] {
  if (!realBelowRerail(root, files)) return [];
  let names: string[];
  try {
    names = files.readdir(root);
  } catch {
    return [];
  }
  return names.filter(name => SESSION_FOLDER.test(name) && !kept.has(name)).map(name => join(root, name));
}

/** A session's own file in its folder. */
interface LedgerFile {
  readonly path: string;
  readonly stats: Stats;
}

/**
 * The session's own files in `folder`, and when its session last wrote them: their newest change. Undefined when
 * `folder` is no real folder or holds none of them.
 */
function ledgerIn(folder: string, files: LedgerFiles): { files: LedgerFile[]; lastWrite: number } | undefined {
  if (found(files, folder)?.isDirectory() !== true) return undefined;
  const own = SESSION_FILES.flatMap(name => {
    const stats = found(files, join(folder, name));
    return stats === undefined ? [] : [{ path: join(folder, name), stats }];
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
  const code = failure(() => files.rmdir(folder));
  return code === undefined || PASSED.has(code) ? { bytes } : { code };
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

/** Keeps or removes the ledger of each session folder `known` does not keep, in each records folder of its places. */
function sweepAll(known: Recorded, env: NodeJS.ProcessEnv, files: LedgerFiles, sweep: Sweep): void {
  for (const root of recordsFolders(known.places, env)) {
    for (const folder of unkeptFolders(root, known.kept, files)) sweepFolder(folder, known, files, sweep);
  }
}

/**
 * Removes the ledgers past the day limit of the database's history (see the module's comment), one folder at a time,
 * reading the database once first.
 */
export function keepLedgersWithin(database: RerailDatabase, options: LedgerUpkeepOptions = {}): LedgerUpkeep {
  const known = recorded(database, options.now ?? Date.now());
  const sweep: Sweep = { removed: 0, bytes: 0, failed: [], dueAt: undefined };
  sweepAll(known, options.env ?? process.env, options.files ?? NODE_LEDGER_FILES, sweep);
  const { dueAt, ...done } = sweep;
  return dueAt === undefined ? done : { ...done, dueAt };
}

/** {@link keepLedgersWithin} on a read-only connection to the file at `path`; nothing for a file not there yet. */
export function keepLedgersWithinFile(path: string, options: LedgerUpkeepOptions = {}): LedgerUpkeep | undefined {
  if (!existsSync(path)) return undefined;
  const database = openRerailDatabase(path, { readonly: true });
  try {
    return keepLedgersWithin(database, options);
  } finally {
    database.$client.close();
  }
}
