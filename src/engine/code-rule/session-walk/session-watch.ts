/**
 * Watches one session folder through the daemon's shared `TreeWatch` so later walks inspect only files and folders
 * the operating system reported changed, instead of re-walking the whole checkout on every shell command and turn end.
 *
 * Disabled on macOS (where FSEvents batches events across ~100 ms, which could miss an immediate shell-command write)
 * unless a caller supplies a custom platform or test watch. Non-notice inputs (folder replacement, `.git/info/exclude`,
 * `core.excludesFile`, Git config, tracked-ignored index entries, and Linux mounts) are read as each full walk begins
 * and verified on every take, so a change the file watcher does not emit, made while a walk ran or after, falls back
 * cleanly to a full walk. A notice that arrives while a full walk runs may name a file the walk already passed, so the
 * next take hands it on; on Linux a folder the watch follows only once a walk has read it is read again at the next take.
 */
import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import { checkoutLayout } from "../../git-head-reader.js";
import type { GitReads } from "../../git.js";
import type { WalkView } from "../code-rule.js";
import { IGNORED_DIRECTORIES } from "../ignored-directories.js";
import type { TreeNotice, TreeWatch } from "../tree-watch.js";
import { lookMoved, type WorktreeLook, WorktreeLooks } from "../worktree-look.js";
import { indexTreeKept, type IndexTreeState, readIndexTreeState } from "./git-index-baseline.js";

const GITIGNORE = ".gitignore";
/** Maximum age before a watched session folder runs a full walk as a safety net (matches `WORKTREE_FULL_WALK_MS`). */
export const SESSION_FULL_WALK_MS = 600_000;

export type SessionWatchChange =
  | { readonly kind: "none" }
  | { readonly kind: "full" }
  | { readonly kind: "incremental"; readonly paths: string[]; readonly dirs: string[] };

export interface SessionWatchOptions {
  readonly root: string;
  readonly treeWatch: TreeWatch | undefined;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly fullWalkMs?: number;
}

function isTopLevelGit(path: string): boolean {
  return path === ".git" || path.startsWith(".git/");
}

function isNestedGit(path: string): boolean {
  return path.endsWith("/.git") || path.includes("/.git/");
}

function inIgnoredFolder(path: string): boolean {
  let start = 0;
  for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", start)) {
    if (IGNORED_DIRECTORIES.has(path.slice(start, slash))) return true;
    start = slash + 1;
  }
  return IGNORED_DIRECTORIES.has(path.slice(start));
}

function underAnyWorktree(worktrees: ReadonlySet<string>, path: string): boolean {
  if (worktrees.size === 0) return false;
  if (worktrees.has(path)) return true;
  for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
    if (worktrees.has(path.slice(0, slash))) return true;
  }
  return false;
}

function parentFolder(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** Whether a folder above `path` is in `folders`. */
function hasFolderAbove(folders: ReadonlySet<string>, path: string): boolean {
  for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
    if (folders.has(path.slice(0, slash))) return true;
  }
  return false;
}

/** The folders of `folders` with none of the others above them: reading those reads the rest. */
function topmostFolders(folders: ReadonlySet<string>): string[] {
  return [...folders].filter(folder => !hasFolderAbove(folders, folder));
}

function noticeHasActivity(notice: TreeNotice): boolean {
  return notice.ended || notice.lost || notice.changed.length > 0 || notice.renamed.length > 0;
}

interface ClassifyContext {
  readonly folders: ReadonlySet<string>;
  readonly worktrees: ReadonlySet<string>;
  readonly view: WalkView;
  readonly paths: Set<string>;
  readonly dirs: Set<string>;
}

/** Handles a noticed `.gitignore` path; returns false for the root `.gitignore` (requires full walk). */
function classifyGitignorePath(path: string, ctx: ClassifyContext): boolean {
  if (path === GITIGNORE) return false;
  ctx.dirs.add(parentFolder(path));
  ctx.paths.add(path);
  return true;
}

/** Whether a non-`.git`, non-`.gitignore` noticed path should be ignored without inspecting disk. */
function skipNoticedPath(path: string, event: "change" | "rename", ctx: ClassifyContext): boolean {
  if (inIgnoredFolder(path) || underAnyWorktree(ctx.worktrees, path)) return true;
  const isKnownFolder = ctx.folders.has(path);
  if (event === "change" && isKnownFolder) return true;
  return !isKnownFolder && ctx.view.ignoresPath?.(path, false) === true;
}

/** Classifies one noticed path; returns false when the whole session folder must be re-walked. */
function classifyPath(path: string, event: "change" | "rename", ctx: ClassifyContext): boolean {
  if (isTopLevelGit(path)) return true;
  if (isNestedGit(path)) return false;
  if (basename(path) === GITIGNORE) return classifyGitignorePath(path, ctx);
  if (!skipNoticedPath(path, event, ctx)) ctx.paths.add(path);
  return true;
}

function classifyPathList(items: readonly string[], event: "change" | "rename", ctx: ClassifyContext): boolean {
  for (const path of items) if (!classifyPath(path, event, ctx)) return false;
  return true;
}

/** The folders of `next` that `current` does not hold. */
function newFolders(current: ReadonlySet<string>, next: Iterable<string>): string[] {
  return [...next].filter(folder => !current.has(folder));
}

function plainFolderIdentity(root: string): string {
  try {
    const info = lstatSync(root, { bigint: true });
    return `${info.dev}:${info.ino}`;
  } catch {
    return "";
  }
}

async function resolveIndexPath(checkout: string): Promise<string | undefined> {
  const override = process.env["GIT_INDEX_FILE"];
  if (override !== undefined && override !== "") return override;
  const layout = await checkoutLayout(checkout);
  return layout === undefined ? undefined : join(layout.gitDir, "index");
}

export class SessionWatch {
  readonly #root: string;
  readonly #watch: TreeWatch | undefined;
  readonly #byFolder: boolean;
  readonly #enabled: boolean;
  readonly #now: () => number;
  readonly #fullWalkMs: number;
  readonly #looks = new WorktreeLooks();
  #watching = false;
  /** Set by `close`: no walk still in flight watches the folder again. */
  #closed = false;
  #folders = new Set<string>();
  /** The notices that arrived while the last full walk ran, which the next take hands on. */
  #held: TreeNotice[] = [];
  /** On Linux, the folders the watch began to follow after a walk read them, which the next take reads again. */
  readonly #unread = new Set<string>();
  #lastFullAt = 0;
  #lastLook: WorktreeLook | undefined;
  #lastPlainFolder: string | undefined;
  #indexCheckout: string | undefined;
  #indexPath: string | undefined;
  #lastIndex: IndexTreeState | undefined;

  constructor(options: SessionWatchOptions) {
    const platform = options.platform ?? process.platform;
    this.#root = options.root;
    this.#watch = options.treeWatch;
    this.#byFolder = platform === "linux";
    this.#enabled = options.treeWatch !== undefined && platform !== "darwin";
    this.#now = options.now ?? Date.now;
    this.#fullWalkMs = options.fullWalkMs ?? SESSION_FULL_WALK_MS;
  }

  /** Whether the session folder is actively watched and ready for incremental takes. */
  get active(): boolean {
    return this.#enabled && this.#watching;
  }

  /** Whether `rel` was a known non-ignored folder under the session root. */
  hadFolder(rel: string): boolean {
    return this.#folders.has(rel);
  }

  /** Starts watching `root` with `folders` (on Linux) before a baseline or full walk begins; false once closed. */
  start(folders: ReadonlySet<string>): boolean {
    if (this.#closed || !this.#enabled || this.#watch === undefined) return false;
    const list = this.#byFolder ? [...folders] : [""];
    if (!this.#watch.watch(this.#root, list)) {
      this.#watching = false;
      return false;
    }
    this.#watching = true;
    this.#folders = new Set(folders);
    this.#drain();
    return true;
  }

  /**
   * A full walk begins: the notices queued so far are its to answer, and what no notice tells of (the look, the Git
   * index's tree) is read now, before the walk reads any file, so a change to it while the walk runs shows at the next
   * take. `index`: the index as the walk's own read of it found it, when it read it.
   */
  async beginFullWalk(git: GitReads, checkout: string | undefined, index?: IndexTreeState): Promise<void> {
    if (!this.#watching) return;
    this.#drain();
    this.#held = [];
    this.#unread.clear();
    await this.#recordLooks(git, checkout, index);
  }

  /**
   * Finishes a full walk: keeps the notices that arrived while it ran for the next take, updates Linux folder watches,
   * and reports whether any notice arrived or a new folder was added while the walk ran.
   */
  async endFullWalk(folders: ReadonlySet<string>): Promise<boolean> {
    this.#lastFullAt = this.#now();
    const during = this.#watching ? this.#drain() : [];
    this.#held.push(...during);
    const added = this.#updateFolders(folders);
    return added || during.some(noticeHasActivity);
  }

  /** Adds newly discovered subfolders from an incremental walk; on Linux the next take reads them again. */
  followAddedFolders(added: ReadonlySet<string>): boolean {
    if (!this.#watching) return false;
    const fresh = newFolders(this.#folders, added);
    if (fresh.length === 0) return false;
    for (const folder of fresh) this.#folders.add(folder);
    if (this.#byFolder) this.#followFolders(fresh);
    return true;
  }

  /** Removes a deleted folder and its descendants from the tracked folder set. */
  forgetFolder(rel: string): void {
    const prefix = `${rel}/`;
    for (const folder of [...this.#folders]) {
      if (folder === rel || folder.startsWith(prefix)) this.#folders.delete(folder);
    }
  }

  /** Takes queued OS notices, those a full walk held, and non-notice checks since the last walk. */
  async take(
    git: GitReads,
    checkout: string | undefined,
    worktrees: ReadonlySet<string>,
    view: WalkView,
  ): Promise<SessionWatchChange> {
    if (!this.active || this.#now() - this.#lastFullAt >= this.#fullWalkMs) return { kind: "full" };
    if (await this.#externalStateMoved(git, checkout)) return { kind: "full" };
    const notices = [...this.#held, ...this.#drain()];
    const unread = topmostFolders(this.#unread);
    this.#held = [];
    this.#unread.clear();
    return this.#classifyNotices(notices, worktrees, view, unread);
  }

  /** Releases the watch handle for the session folder; a later `start` watches nothing. */
  close(): void {
    this.#closed = true;
    this.#held = [];
    this.#unread.clear();
    this.#dropWatch();
  }

  #dropWatch(): void {
    if (!this.#watching) return;
    this.#watching = false;
    this.#watch?.unwatch(this.#root);
  }

  #drain(): TreeNotice[] {
    if (this.#watch === undefined) return [];
    return this.#watch.take().filter(notice => notice.root === this.#root);
  }

  /** On Linux, watches `added` beside the folders followed: the next take reads them, which no watch covered before. */
  #followFolders(added: readonly string[]): void {
    if (!this.#watch!.watch(this.#root, [...this.#folders])) {
      this.#dropWatch();
      return;
    }
    for (const folder of added) this.#unread.add(folder);
  }

  #updateFolders(folders: ReadonlySet<string>): boolean {
    if (!this.#watching) return false;
    if (!this.#byFolder) {
      this.#folders = new Set(folders);
      return false;
    }
    const added = newFolders(this.#folders, folders);
    if (added.length === 0 && folders.size === this.#folders.size) return false;
    return this.#rewatchFolders(folders, added);
  }

  #rewatchFolders(folders: ReadonlySet<string>, added: readonly string[]): boolean {
    if (!this.#watch!.watch(this.#root, [...folders])) {
      this.#dropWatch();
      return true;
    }
    this.#folders = new Set(folders);
    for (const folder of added) this.#unread.add(folder);
    return added.length > 0;
  }

  async #ensureIndexPath(checkout: string): Promise<string | undefined> {
    if (this.#indexCheckout !== checkout || this.#indexPath === undefined) {
      this.#indexCheckout = checkout;
      this.#indexPath = await resolveIndexPath(checkout);
    }
    return this.#indexPath;
  }

  async #readIndex(checkout: string): Promise<IndexTreeState | undefined> {
    const path = await this.#ensureIndexPath(checkout);
    return path === undefined ? undefined : await readIndexTreeState(path);
  }

  async #recordLooks(git: GitReads, checkout: string | undefined, index: IndexTreeState | undefined): Promise<void> {
    this.#lastPlainFolder = checkout === undefined ? plainFolderIdentity(this.#root) : undefined;
    this.#lastLook = checkout === undefined ? undefined : await this.#looks.look(git, this.#looks.begin(), this.#root, []);
    this.#lastIndex = checkout === undefined ? undefined : index ?? await this.#readIndex(checkout);
  }

  /** Whether the Git index moved its tree since the walk began; a rewrite that kept it (a stat refresh) is kept as the new stamp. */
  async #indexMoved(): Promise<boolean> {
    const kept = this.#lastIndex === undefined ? undefined : await indexTreeKept(this.#lastIndex);
    if (kept !== undefined) this.#lastIndex = kept;
    return kept === undefined;
  }

  async #externalStateMoved(git: GitReads, checkout: string | undefined): Promise<boolean> {
    if (checkout === undefined) return this.#lastPlainFolder === undefined || plainFolderIdentity(this.#root) !== this.#lastPlainFolder;
    if (this.#lastLook === undefined) return true;
    const nowLook = await this.#looks.look(git, this.#looks.begin(), this.#root, []);
    return lookMoved(this.#lastLook, nowLook) || await this.#indexMoved();
  }

  #classifyNotices(
    notices: readonly TreeNotice[],
    worktrees: ReadonlySet<string>,
    view: WalkView,
    unread: readonly string[],
  ): SessionWatchChange {
    const paths = new Set<string>(unread);
    const dirs = new Set<string>();
    const ctx: ClassifyContext = { folders: this.#folders, worktrees, view, paths, dirs };
    for (const notice of notices) {
      if (!this.#classifyOneNotice(notice, ctx)) return { kind: "full" };
    }
    return paths.size === 0 && dirs.size === 0
      ? { kind: "none" }
      : { kind: "incremental", paths: [...paths], dirs: [...dirs] };
  }

  #classifyOneNotice(notice: TreeNotice, ctx: ClassifyContext): boolean {
    if (notice.ended) {
      this.#watching = false;
      return false;
    }
    if (notice.lost) return false;
    return classifyPathList(notice.renamed, "rename", ctx) && classifyPathList(notice.changed, "change", ctx);
  }
}
