/**
 * Watches one session folder through the daemon's shared `TreeWatch` so later walks inspect only files and folders
 * the operating system reported changed, instead of re-walking the whole checkout on every shell command and turn end.
 *
 * Disabled on macOS (where FSEvents batches events across ~100 ms, which could miss an immediate shell-command write)
 * unless a caller supplies a custom platform or test watch. Non-notice inputs (folder replacement, `.git/info/exclude`,
 * `core.excludesFile`, Git config, tracked-ignored index entries, and Linux mounts) are verified on every take so a
 * change the file watcher does not emit falls back cleanly to a full walk.
 */
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import { fileStamp } from "../../file-stamp.js";
import { checkoutConfiguration } from "../../git-head-reader.js";
import type { GitReads } from "../../git.js";
import type { WalkView } from "../code-rule.js";
import { IGNORED_DIRECTORIES } from "../ignored-directories.js";
import type { TreeNotice, TreeWatch } from "../tree-watch.js";
import { lookMoved, type WorktreeLook, WorktreeLooks } from "../worktree-look.js";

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

function mergeFolders(target: Set<string>, added: ReadonlySet<string>): boolean {
  let changed = false;
  for (const folder of added) {
    if (target.has(folder)) continue;
    target.add(folder);
    changed = true;
  }
  return changed;
}

function hasNewFolder(current: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
  for (const folder of next) if (!current.has(folder)) return true;
  return false;
}

function plainFolderIdentity(root: string): string {
  try {
    const info = lstatSync(root, { bigint: true });
    return `${info.dev}:${info.ino}`;
  } catch {
    return "";
  }
}

const INDEX_TAIL_BYTES = 65_536;

function indexFileStamp(indexPath: string): string {
  try {
    return fileStamp(lstatSync(indexPath));
  } catch {
    return "";
  }
}

function readFileTail(indexPath: string, size: number): Buffer | undefined {
  const start = Math.max(0, size - INDEX_TAIL_BYTES);
  const len = size - start;
  const fd = openSync(indexPath, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    const got = readSync(fd, buf, 0, len, start);
    return got === len ? buf : undefined;
  } finally {
    closeSync(fd);
  }
}

function formatRootTreeId(body: Buffer, nl: number): string | undefined {
  if (nl < 1 || nl > 40 || nl + 21 > body.length) return undefined;
  const header = body.toString("ascii", 1, nl);
  return /^\d+ \d+$/u.test(header) ? `${header}:${body.toString("hex", nl + 1, nl + 21)}` : undefined;
}

function parseRootTreeId(body: Buffer): string | undefined {
  if (body.length < 24 || body[0] !== 0) return undefined;
  return formatRootTreeId(body, body.indexOf(0x0a, 1));
}

function findTreeExtensionId(buf: Buffer): string | undefined {
  const idx = buf.lastIndexOf("TREE");
  if (idx < 0 || idx + 8 > buf.length) return undefined;
  const extSize = buf.readUInt32BE(idx + 4);
  if (idx + 8 + extSize > buf.length - 20) return undefined;
  return parseRootTreeId(buf.subarray(idx + 8, idx + 8 + extSize));
}

function readIndexState(indexPath: string): { readonly stamp: string; readonly treeId: string | undefined } {
  try {
    const info = lstatSync(indexPath);
    const tail = readFileTail(indexPath, info.size);
    return { stamp: fileStamp(info), treeId: tail === undefined ? undefined : findTreeExtensionId(tail) };
  } catch {
    return { stamp: "", treeId: undefined };
  }
}

async function resolveIndexPath(checkout: string): Promise<string | undefined> {
  const override = process.env["GIT_INDEX_FILE"];
  if (override !== undefined && override !== "") return override;
  const config = await checkoutConfiguration(checkout);
  return config === undefined ? undefined : join(config.layout.gitDir, "index");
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
  #folders = new Set<string>();
  #lastFullAt = 0;
  #lastLook: WorktreeLook | undefined;
  #lastPlainFolder: string | undefined;
  #indexCheckout: string | undefined;
  #indexPath: string | undefined;
  #lastIndexStamp: string | undefined;
  #lastIndexTreeId: string | undefined;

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

  /** Starts watching `root` with `folders` (on Linux) before a baseline or full walk begins. */
  start(folders: ReadonlySet<string>): boolean {
    if (!this.#enabled || this.#watch === undefined) return false;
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

  /** Drains notices queued before a full walk starts so notices arriving during it can be told apart. */
  beginFullWalk(): void {
    if (this.#watching) this.#drain();
  }

  /**
   * Finishes a full walk: records non-notice look state, updates Linux folder watches, and reports whether any notice
   * arrived or new folder was added while the walk ran.
   */
  async endFullWalk(git: GitReads, checkout: string | undefined, folders: ReadonlySet<string>): Promise<boolean> {
    this.#lastFullAt = this.#now();
    this.#lastLook = checkout === undefined ? undefined : await this.#looks.look(git, this.#looks.begin(), this.#root, []);
    this.#lastPlainFolder = checkout === undefined ? plainFolderIdentity(this.#root) : undefined;
    await this.#recordIndexState(checkout);
    const during = this.#watching ? this.#drain() : [];
    const added = this.#updateFolders(folders);
    return added || during.some(noticeHasActivity);
  }

  /** Adds newly discovered subfolders from an incremental walk on Linux. */
  followAddedFolders(added: ReadonlySet<string>): boolean {
    if (!this.#watching || added.size === 0) return false;
    if (!mergeFolders(this.#folders, added)) return false;
    if (this.#byFolder && !this.#watch!.watch(this.#root, [...this.#folders])) this.#dropWatch();
    return true;
  }

  /** Removes a deleted folder and its descendants from the tracked folder set. */
  forgetFolder(rel: string): void {
    const prefix = `${rel}/`;
    for (const folder of [...this.#folders]) {
      if (folder === rel || folder.startsWith(prefix)) this.#folders.delete(folder);
    }
  }

  /** Takes queued OS notices and non-notice checks since the last walk. */
  async take(
    git: GitReads,
    checkout: string | undefined,
    worktrees: ReadonlySet<string>,
    view: WalkView,
  ): Promise<SessionWatchChange> {
    if (!this.active || this.#now() - this.#lastFullAt >= this.#fullWalkMs) return { kind: "full" };
    if (await this.#externalStateMoved(git, checkout)) return { kind: "full" };
    const notices = this.#drain();
    return this.#classifyNotices(notices, worktrees, view);
  }

  /** Releases the watch handle for the session folder. */
  close(): void {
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

  #updateFolders(folders: ReadonlySet<string>): boolean {
    if (!this.#watching) return false;
    if (!this.#byFolder) {
      this.#folders = new Set(folders);
      return false;
    }
    const added = hasNewFolder(this.#folders, folders);
    if (!added && folders.size === this.#folders.size) return false;
    return this.#rewatchFolders(folders, added);
  }

  #rewatchFolders(folders: ReadonlySet<string>, added: boolean): boolean {
    if (!this.#watch!.watch(this.#root, [...folders])) {
      this.#dropWatch();
      return true;
    }
    this.#folders = new Set(folders);
    return added;
  }

  async #ensureIndexPath(checkout: string): Promise<string | undefined> {
    if (this.#indexCheckout !== checkout || this.#indexPath === undefined) {
      this.#indexCheckout = checkout;
      this.#indexPath = await resolveIndexPath(checkout);
    }
    return this.#indexPath;
  }

  async #recordIndexState(checkout: string | undefined): Promise<void> {
    if (checkout === undefined) {
      this.#lastIndexStamp = "";
      this.#lastIndexTreeId = undefined;
      return;
    }
    const path = await this.#ensureIndexPath(checkout);
    const state = path === undefined ? undefined : readIndexState(path);
    this.#lastIndexStamp = state?.stamp;
    this.#lastIndexTreeId = state?.treeId;
  }

  async #indexMoved(checkout: string): Promise<boolean> {
    const path = await this.#ensureIndexPath(checkout);
    if (path === undefined) return true;
    if (indexFileStamp(path) === this.#lastIndexStamp) return false;
    const now = readIndexState(path);
    if (this.#lastIndexTreeId !== undefined && now.treeId === this.#lastIndexTreeId) {
      this.#lastIndexStamp = now.stamp;
      return false;
    }
    return true;
  }

  async #externalStateMoved(git: GitReads, checkout: string | undefined): Promise<boolean> {
    if (checkout === undefined) return this.#lastPlainFolder === undefined || plainFolderIdentity(this.#root) !== this.#lastPlainFolder;
    if (this.#lastLook === undefined) return true;
    const nowLook = await this.#looks.look(git, this.#looks.begin(), this.#root, []);
    return lookMoved(this.#lastLook, nowLook) || await this.#indexMoved(checkout);
  }

  #classifyNotices(
    notices: readonly TreeNotice[],
    worktrees: ReadonlySet<string>,
    view: WalkView,
  ): SessionWatchChange {
    const paths = new Set<string>();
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
