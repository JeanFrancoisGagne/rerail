/**
 * Fast baseline observation for a Git checkout whose index vouches for clean tracked files.
 *
 * Instead of opening, reading, double-lstatting, and SHA-256 hashing every clean tracked file in a large repository,
 * this module parses `.git/index` (versions 2, 3, and 4, SHA-1 and SHA-256) in event-loop-yielding chunks, walks only
 * directories (using `Dirent` types without file `lstat`s) to find empty folders, unreadable folders, nested `.git`
 * checkouts, and `.gitignore` files, and combines that with one `git ls-files --modified --others --exclude-standard`.
 * Clean tracked files stay represented compactly as path -> byte offset into the raw index buffer; only dirty,
 * untracked, racy, uncompared, or oversize files are stat'd and read on the first walk.
 */
import type { Stats } from "node:fs";
import { lstat, opendir, readFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { checkoutConfiguration } from "../../git-head-reader.js";
import { gitHome } from "../../git.js";
import { IGNORED_DIRECTORIES } from "../ignored-directories.js";
import type { WalkView } from "../code-rule.js";

const INDEX_SIGNATURE = 0x44495243; // "DIRC"
const CHUNK_ENTRIES = 16_384;
const MODE_KIND_SHIFT = 12;
const MODE_REGULAR = 0o10;
const MODE_GITLINK = 0o16;
const FLAG_ASSUME_VALID = 0x8000;
const FLAG_EXTENDED = 0x4000;
const EXT_UNCOMPARED = 0x6000; // skip-worktree (0x4000) | intent-to-add (0x2000)
const CUSTOM_FILTER_ATTR = /(?:^|\s)(?:filter=|-?ident(?:\s|$))/mu;
const MAX_ATTR_BYTES = 1024 * 1024;

/** Compact baseline of clean tracked regular files vouched for by `.git/index`. */
export interface GitIndexBaseline {
  readonly checkout: string;
  /** Session root relative to `checkout` with trailing `/` when inside a subfolder, else `""`. */
  readonly prefix: string;
  readonly startedAt: number;
  readonly observedAt: number;
  /** Session-relative path -> byte offset of the blob OID inside the raw index buffer. */
  readonly entries: Map<string, number>;
  /** Unique non-ignored folders under the session root (relative, `""` for root). */
  readonly folders: Set<string>;
  /** Tracked paths in session scope that cannot be vouched (racy, unmerged, assume-unchanged, oversize, `.gitignore`). */
  readonly unvouched: string[];
  /** Extra `.gitignore` files discovered by the directory-only scan (including self-ignoring ones). */
  readonly extraIgnoreFiles: string[];
  /** Checkouts whose `.git` entry was passed at the root. */
  readonly checkouts: Set<string>;
  /** Lowercase hex Git blob OID for a vouched session-relative path, or undefined. */
  blobOid(path: string): string | undefined;
  /** Whether disk `info` still matches the vouched entry's cached stat and precedes `startedAt`. */
  matchesStat(path: string, info: Pick<Stats, "size" | "mtimeMs" | "ctimeMs" | "birthtimeMs">): boolean;
  /** Converts a session-relative path to its checkout-relative Git path. */
  inCheckout(path: string): string;
}

export interface ReadGitIndexBaselineOptions {
  readonly checkout: string;
  readonly sessionRoot: string;
  readonly head: string;
  readonly startedAt: number;
  readonly observedAt: number;
  readonly maxSourceBytes: number;
  readonly worktrees: ReadonlySet<string>;
  readonly view: WalkView;
  readonly signal?: AbortSignal;
}

interface ParsedHeader {
  readonly version: 2 | 3 | 4;
  readonly count: number;
}

interface EntryMeta {
  readonly ctimeMs: number;
  readonly mtimeMs: number;
  readonly hasStat: boolean;
  readonly modeKind: number;
  readonly fileSize: number;
  readonly oidOffset: number;
  readonly stage: number;
  readonly uncompared: boolean;
  readonly pathStart: number;
}

interface ParseState {
  readonly entries: Map<string, number>;
  readonly folders: Set<string>;
  readonly unvouched: string[];
  readonly attrPaths: string[];
  hasSubmodules: boolean;
}

function yieldLoop(): Promise<void> {
  return new Promise(resolve => { setImmediate(resolve); });
}

function hashLengthForHead(head: string): 20 | 32 | undefined {
  if (head.length === 40) return 20;
  if (head.length === 64) return 32;
  return undefined;
}

function parseHeader(buf: Buffer): ParsedHeader | undefined {
  if (buf.length < 12 || buf.readUInt32BE(0) !== INDEX_SIGNATURE) return undefined;
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3 && version !== 4) return undefined;
  return { version, count: buf.readUInt32BE(8) };
}

function readVarInt(buf: Buffer, start: number): { value: number; next: number } | undefined {
  if (start >= buf.length) return undefined;
  let offset = start;
  let byte = buf[offset++]!;
  let value = byte & 0x7f;
  while ((byte & 0x80) !== 0) {
    if (offset >= buf.length) return undefined;
    byte = buf[offset++]!;
    value = ((value + 1) << 7) | (byte & 0x7f);
  }
  return { value, next: offset };
}

function readEntryPath(
  buf: Buffer,
  entryStart: number,
  pathStart: number,
  version: 2 | 3 | 4,
  prevPath: string,
): { path: string; next: number } | undefined {
  if (version === 4) {
    const strip = readVarInt(buf, pathStart);
    if (strip === undefined || strip.value > prevPath.length) return undefined;
    const nul = buf.indexOf(0, strip.next);
    if (nul < 0) return undefined;
    const suffix = buf.toString("utf8", strip.next, nul);
    return { path: `${prevPath.slice(0, prevPath.length - strip.value)}${suffix}`, next: nul + 1 };
  }
  const nul = buf.indexOf(0, pathStart);
  if (nul < 0) return undefined;
  const next = entryStart + (((nul - entryStart) + 8) & ~7);
  return next <= buf.length ? { path: buf.toString("utf8", pathStart, nul), next } : undefined;
}

function parseEntryHeader(buf: Buffer, offset: number, version: 2 | 3 | 4, hashBytes: 20 | 32): EntryMeta | undefined {
  const flagsOffset = offset + 40 + hashBytes;
  if (flagsOffset + 2 > buf.length) return undefined;
  const ctimeSec = buf.readUInt32BE(offset);
  const ctimeNsec = buf.readUInt32BE(offset + 4);
  const mtimeSec = buf.readUInt32BE(offset + 8);
  const mtimeNsec = buf.readUInt32BE(offset + 12);
  const modeKind = buf.readUInt32BE(offset + 24) >>> MODE_KIND_SHIFT;
  const fileSize = buf.readUInt32BE(offset + 36);
  const flags = buf.readUInt16BE(flagsOffset);
  const extended = version >= 3 && (flags & FLAG_EXTENDED) !== 0;
  if (extended && flagsOffset + 4 > buf.length) return undefined;
  const extFlags = extended ? buf.readUInt16BE(flagsOffset + 2) : 0;
  return {
    ctimeMs: ctimeSec * 1000 + ctimeNsec / 1e6,
    mtimeMs: mtimeSec * 1000 + mtimeNsec / 1e6,
    hasStat: ctimeSec !== 0 || mtimeSec !== 0,
    modeKind,
    fileSize,
    oidOffset: offset + 40,
    stage: (flags >>> 12) & 0x3,
    uncompared: (flags & FLAG_ASSUME_VALID) !== 0 || (extFlags & EXT_UNCOMPARED) !== 0,
    pathStart: flagsOffset + (extended ? 4 : 2),
  };
}

function hasSplitOrInvalidExtensions(buf: Buffer, start: number, hashBytes: 20 | 32): boolean {
  const end = buf.length - hashBytes;
  let offset = start;
  while (offset < end) {
    if (offset + 8 > end) return true;
    const sig = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32BE(offset + 4);
    if (sig === "link" || offset + 8 + size > end) return true;
    offset += 8 + size;
  }
  return offset !== end;
}

function inIgnoredDir(relPath: string): boolean {
  let start = 0;
  for (let slash = relPath.indexOf("/"); slash >= 0; slash = relPath.indexOf("/", start)) {
    const part = relPath.slice(start, slash);
    if (part === ".git" || IGNORED_DIRECTORIES.has(part)) return true;
    start = slash + 1;
  }
  return false;
}

function underAnyRoot(roots: ReadonlySet<string>, relPath: string): boolean {
  if (roots.size === 0) return false;
  for (let slash = relPath.indexOf("/"); slash >= 0; slash = relPath.indexOf("/", slash + 1)) {
    if (roots.has(relPath.slice(0, slash))) return true;
  }
  return false;
}

function recordParentFolders(folders: Set<string>, relPath: string): void {
  for (let slash = relPath.lastIndexOf("/"); slash > 0; slash = relPath.lastIndexOf("/", slash - 1)) {
    const dir = relPath.slice(0, slash);
    if (folders.has(dir)) return;
    folders.add(dir);
  }
}

function sessionPrefix(checkout: string, sessionRoot: string): string | undefined {
  const rel = relative(checkout, sessionRoot).split(sep).join("/");
  if (rel === "") return "";
  if (rel === ".." || rel.startsWith("../")) return undefined;
  return `${rel}/`;
}

function sessionRelPath(gitPath: string, prefix: string): string | undefined {
  if (prefix === "") return gitPath;
  return gitPath.startsWith(prefix) ? gitPath.slice(prefix.length) : undefined;
}

function isVouchableMeta(meta: EntryMeta, relPath: string, startedAt: number, maxSourceBytes: number): boolean {
  if (meta.stage !== 0 || meta.uncompared || !meta.hasStat) return false;
  if (meta.mtimeMs >= startedAt || meta.ctimeMs >= startedAt) return false;
  return meta.fileSize <= maxSourceBytes && basename(relPath) !== ".gitignore";
}

function classifyEntry(
  gitPath: string,
  meta: EntryMeta,
  opts: { prefix: string; startedAt: number; maxSourceBytes: number; worktrees: ReadonlySet<string> },
  state: ParseState,
): void {
  if (basename(gitPath) === ".gitattributes") state.attrPaths.push(gitPath);
  const relPath = sessionRelPath(gitPath, opts.prefix);
  if (relPath === undefined || relPath === "") return;
  if (meta.modeKind === MODE_GITLINK) {
    state.hasSubmodules = true;
    return;
  }
  if (meta.modeKind !== MODE_REGULAR || inIgnoredDir(relPath) || underAnyRoot(opts.worktrees, relPath)) return;
  if (isVouchableMeta(meta, relPath, opts.startedAt, opts.maxSourceBytes)) {
    state.entries.set(relPath, meta.oidOffset);
    recordParentFolders(state.folders, relPath);
  } else {
    state.unvouched.push(relPath);
  }
}

async function parseEntries(
  buf: Buffer,
  header: ParsedHeader,
  hashBytes: 20 | 32,
  opts: { prefix: string; startedAt: number; maxSourceBytes: number; worktrees: ReadonlySet<string> },
  signal?: AbortSignal,
): Promise<{ state: ParseState; endOffset: number } | undefined> {
  const state: ParseState = { entries: new Map(), folders: new Set([""]), unvouched: [], attrPaths: [], hasSubmodules: false };
  let offset = 12;
  let prevPath = "";
  for (let i = 0; i < header.count; i += 1) {
    if (i > 0 && i % CHUNK_ENTRIES === 0) {
      await yieldLoop();
      if (signal?.aborted === true) return undefined;
    }
    const meta = parseEntryHeader(buf, offset, header.version, hashBytes);
    if (meta === undefined) return undefined;
    const named = readEntryPath(buf, offset, meta.pathStart, header.version, prevPath);
    if (named === undefined) return undefined;
    prevPath = named.path;
    offset = named.next;
    classifyEntry(named.path, meta, opts, state);
    if (state.hasSubmodules) return undefined;
  }
  return { state, endOffset: offset };
}

async function fileHasCustomFilter(path: string): Promise<boolean | undefined> {
  try {
    const raw = await readFile(path);
    if (raw.length > MAX_ATTR_BYTES) return true;
    return CUSTOM_FILTER_ATTR.test(raw.toString("utf8"));
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? false : undefined;
  }
}

function globalAttributesPath(): string {
  const xdg = process.env["XDG_CONFIG_HOME"];
  const base = xdg !== undefined && xdg !== "" ? xdg : join(gitHome(), ".config");
  return join(base, "git", "attributes");
}

async function hasCustomFilterAttributes(checkout: string, commonDir: string, attrPaths: readonly string[]): Promise<boolean> {
  const candidates = [
    join(commonDir, "info", "attributes"),
    join(checkout, ".gitattributes"),
    globalAttributesPath(),
    ...attrPaths.map(rel => join(checkout, rel)),
  ];
  for (const candidate of new Set(candidates)) {
    const found = await fileHasCustomFilter(candidate);
    if (found !== false) return true;
  }
  return false;
}

interface DirScanResult {
  readonly folders: Set<string>;
  readonly extraIgnoreFiles: string[];
  readonly checkouts: Set<string>;
}

async function isUnknownDir(absolute: string): Promise<boolean | undefined> {
  try {
    const info = await lstat(absolute);
    return info.isSymbolicLink() ? false : info.isDirectory();
  } catch {
    return undefined;
  }
}

async function scanDirectoriesOnly(
  sessionRoot: string,
  checkout: string,
  worktreeAbs: ReadonlySet<string>,
  view: WalkView,
  signal?: AbortSignal,
): Promise<DirScanResult | undefined> {
  const folders = new Set<string>([""]);
  const extraIgnoreFiles: string[] = [];
  const checkouts = new Set<string>();
  const stack: Array<{ abs: string; rel: string }> = [{ abs: sessionRoot, rel: "" }];
  while (stack.length > 0) {
    if (signal?.aborted === true) return undefined;
    const dir = stack.pop()!;
    const ok = await expandDirOnly(dir, { checkout, worktreeAbs, view, folders, extraIgnoreFiles, checkouts, stack });
    if (!ok) return undefined;
  }
  return { folders, extraIgnoreFiles, checkouts };
}

async function expandDirOnly(
  dir: { abs: string; rel: string },
  ctx: {
    checkout: string;
    worktreeAbs: ReadonlySet<string>;
    view: WalkView;
    folders: Set<string>;
    extraIgnoreFiles: string[];
    checkouts: Set<string>;
    stack: Array<{ abs: string; rel: string }>;
  },
): Promise<boolean> {
  let listing;
  try {
    listing = await opendir(dir.abs);
  } catch {
    return false;
  }
  try {
    for await (const entry of listing) {
      if (!await handleDirEntry(dir, entry, ctx)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function handleDirEntry(
  dir: { abs: string; rel: string },
  entry: { name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean },
  ctx: {
    checkout: string;
    worktreeAbs: ReadonlySet<string>;
    view: WalkView;
    folders: Set<string>;
    extraIgnoreFiles: string[];
    checkouts: Set<string>;
    stack: Array<{ abs: string; rel: string }>;
  },
): Promise<boolean> {
  if (entry.name === ".git") {
    if (dir.abs !== ctx.checkout) return false;
    ctx.checkouts.add(ctx.checkout);
    return true;
  }
  const rel = dir.rel === "" ? entry.name : `${dir.rel}/${entry.name}`;
  if (entry.name === ".gitignore" && !entry.isSymbolicLink() && !entry.isDirectory()) {
    ctx.extraIgnoreFiles.push(rel);
    return true;
  }
  if (entry.isFile() || entry.isSymbolicLink()) return true;
  const childAbs = join(dir.abs, entry.name);
  const isDir = entry.isDirectory() ? true : await isUnknownDir(childAbs);
  if (isDir === undefined) return false;
  if (!isDir || IGNORED_DIRECTORIES.has(entry.name) || ctx.worktreeAbs.has(childAbs)) return true;
  if (ctx.view.ignoresPath?.(rel, true) === true) return true;
  ctx.folders.add(rel);
  ctx.stack.push({ abs: childAbs, rel });
  return true;
}

function statMatchesRawIndex(
  buf: Buffer,
  oidOffset: number,
  startedAt: number,
  info: Pick<Stats, "size" | "mtimeMs" | "ctimeMs" | "birthtimeMs">,
): boolean {
  if (Math.max(info.mtimeMs, info.ctimeMs) >= startedAt) return false;
  const entryStart = oidOffset - 40;
  if (info.size !== buf.readUInt32BE(entryStart + 36)) return false;
  if (Math.floor(info.mtimeMs / 1000) !== buf.readUInt32BE(entryStart + 8)) return false;
  const ctimeSec = buf.readUInt32BE(entryStart);
  if (Math.floor(info.ctimeMs / 1000) === ctimeSec) return true;
  return process.platform === "win32" && Math.floor(info.birthtimeMs / 1000) === ctimeSec;
}

/**
 * Reads `.git/index` and scans directories only (zero file `lstat`s or `open`s) to produce a compact baseline of clean
 * tracked regular files. Returns `undefined` when any precondition is not met (split index, custom filters, submodules,
 * nested `.git`, unreadable folder, or custom `GIT_INDEX_FILE`), so the caller falls back to a full walk.
 */
export async function readGitIndexBaseline(options: ReadGitIndexBaselineOptions): Promise<GitIndexBaseline | undefined> {
  if (process.env["GIT_INDEX_FILE"] !== undefined && process.env["GIT_INDEX_FILE"] !== "") return undefined;
  const hashBytes = hashLengthForHead(options.head);
  const prefix = sessionPrefix(options.checkout, options.sessionRoot);
  if (hashBytes === undefined || prefix === undefined) return undefined;
  const config = await checkoutConfiguration(options.checkout, options.signal);
  if (config === undefined) return undefined;
  let raw: Buffer;
  try {
    raw = await readFile(join(config.layout.gitDir, "index"));
  } catch {
    return undefined;
  }
  const header = parseHeader(raw);
  if (header === undefined) return undefined;
  const parsed = await parseEntries(raw, header, hashBytes, {
    prefix,
    startedAt: options.startedAt,
    maxSourceBytes: options.maxSourceBytes,
    worktrees: options.worktrees,
  }, options.signal);
  if (parsed === undefined || hasSplitOrInvalidExtensions(raw, parsed.endOffset, hashBytes)) return undefined;
  if (await hasCustomFilterAttributes(options.checkout, config.layout.commonDir, parsed.state.attrPaths)) return undefined;
  const worktreeAbs = new Set([...options.worktrees].map(rel => join(options.sessionRoot, rel)));
  const dirs = await scanDirectoriesOnly(options.sessionRoot, options.checkout, worktreeAbs, options.view, options.signal);
  if (dirs === undefined) return undefined;
  for (const folder of parsed.state.folders) dirs.folders.add(folder);
  const { entries, unvouched } = parsed.state;
  return {
    checkout: options.checkout,
    prefix,
    startedAt: options.startedAt,
    observedAt: options.observedAt,
    entries,
    folders: dirs.folders,
    unvouched,
    extraIgnoreFiles: dirs.extraIgnoreFiles,
    checkouts: dirs.checkouts,
    blobOid: path => {
      const oidOffset = entries.get(path);
      return oidOffset === undefined ? undefined : raw.subarray(oidOffset, oidOffset + hashBytes).toString("hex");
    },
    matchesStat: (path, info) => {
      const oidOffset = entries.get(path);
      return oidOffset !== undefined && statMatchesRawIndex(raw, oidOffset, options.startedAt, info);
    },
    inCheckout: path => (prefix === "" ? path : `${prefix}${path}`),
  };
}
