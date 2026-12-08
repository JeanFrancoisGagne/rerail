import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";

/** A real Git checkout for tests that need a repository but no commit history. */
export function initGitRepository(path: string): string {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: path, stdio: "ignore" });
  return path;
}
