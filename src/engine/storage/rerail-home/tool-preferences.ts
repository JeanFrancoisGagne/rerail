import { closeSync, constants, fstatSync, lstatSync, readSync } from "node:fs";
import { delimiter, join } from "node:path";
import { replaceFile } from "../../file-replace.js";
import { openNoFollowSync } from "../../no-follow.js";
import { makeRerailHome } from "../private-files.js";
import { DAEMON_CONFLICT_PATH_FILE, DAEMON_GITHUB_CLI_FILE, DAEMON_GIT_FILE } from "../rerail-home.js";
import { namesOneFile } from "../../system-programs.js";

/** A GitHub CLI choice stores paths only. Sign-in stays in the CLI's own storage or environment. */
export interface GithubCliPreference {
  readonly executable?: string | undefined;
  readonly configDir?: string | undefined;
}

export function recordDaemonGit(home: string, git: string): Promise<void> {
  return recordChoice(home, DAEMON_GIT_FILE, git);
}

export function recordDaemonGithubCli(home: string, choice: GithubCliPreference): Promise<void> {
  return recordChoice(home, DAEMON_GITHUB_CLI_FILE, choice);
}

export function recordDaemonConflictPath(home: string, folders: readonly string[]): Promise<void> {
  return recordChoice(home, DAEMON_CONFLICT_PATH_FILE, folders);
}

export function readDaemonConflictPath(home: string): string[] {
  const value = readChoice(home, DAEMON_CONFLICT_PATH_FILE);
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const folder = absolutePath(entry);
    return folder === undefined || folder.includes(delimiter) ? [] : [folder];
  });
}

export function readDaemonGit(home: string): string | undefined {
  return absolutePath(readChoice(home, DAEMON_GIT_FILE));
}

export function readDaemonGithubCli(home: string): GithubCliPreference {
  const value = readChoice(home, DAEMON_GITHUB_CLI_FILE);
  if (typeof value !== "object" || value === null) return {};
  return {
    executable: absolutePath("executable" in value ? value.executable : undefined),
    configDir: absolutePath("configDir" in value ? value.configDir : undefined),
  };
}

function absolutePath(value: unknown): string | undefined {
  return typeof value === "string" && namesOneFile(value) && !value.includes("\0") ? value : undefined;
}

/** Replace a complete choice so daemon startup never observes a partial write. */
async function recordChoice(home: string, file: string, choice: string | GithubCliPreference | readonly string[]): Promise<void> {
  makeRerailHome(home);
  await replaceFile(join(home, file), `${JSON.stringify(choice)}\n`, { mode: 0o600 });
}

/** A missing, damaged or unreadable choice leaves the normal fallbacks in place. */
function readChoice(home: string, file: string): unknown {
  try {
    const text = recordText(join(home, file));
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Bound the read and never wait for the writer of a pipe. */
function recordText(path: string): string | undefined {
  if (!lstatSync(path).isFile()) return undefined;
  const fd = openNoFollowSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 256 * 1024) return undefined;
    const bytes = Buffer.alloc(info.size + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    return count === info.size ? bytes.toString("utf8", 0, count) : undefined;
  } finally {
    closeSync(fd);
  }
}
