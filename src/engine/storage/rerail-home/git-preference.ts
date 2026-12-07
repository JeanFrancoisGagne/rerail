import { closeSync, constants, fstatSync, lstatSync, readSync } from "node:fs";
import { join } from "node:path";
import { replaceFile } from "../../file-replace.js";
import { openNoFollowSync } from "../../no-follow.js";
import { makeRerailHome } from "../private-files.js";
import { DAEMON_GIT_FILE } from "../rerail-home.js";
import { namesOneFile } from "../../system-programs.js";

/** Save the Git a person's set-up found without leaving a partial path for a daemon to read. */
export async function recordDaemonGit(home: string, git: string): Promise<void> {
  makeRerailHome(home);
  await replaceFile(join(home, DAEMON_GIT_FILE), `${JSON.stringify(git)}\n`, { mode: 0o600 });
}

/** A record that is absent, damaged or unreadable leaves the daemon's normal fallbacks in place. */
export function readDaemonGit(home: string): string | undefined {
  try {
    const text = recordText(join(home, DAEMON_GIT_FILE));
    if (text === undefined) return undefined;
    const value: unknown = JSON.parse(text);
    return typeof value === "string" && namesOneFile(value) && !value.includes("\0") ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Read at most one path and never wait for the writer of a pipe. */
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
