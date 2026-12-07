import { execFile, type ExecFileOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { commandLine } from "../../src/engine/index.js";
import { conptySource } from "./conpty.js";
import { compileWindowsFixture } from "./windows-program.js";

const run = promisify(execFile);

interface TerminalOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  scratch: string;
}

async function windowsTerminal(scratch: string, options: ExecFileOptions): Promise<string> {
  const terminal = join(scratch, "terminal.exe");
  if (existsSync(terminal)) return terminal;
  await compileWindowsFixture(terminal, conptySource, options);
  return terminal;
}

async function terminalCommand(argv: [string, ...string[]], scratch: string, options: ExecFileOptions): Promise<[string, string[]]> {
  if (process.platform === "win32") return [await windowsTerminal(scratch, options), argv];
  const args = process.platform === "darwin"
    ? ["-q", "/dev/null", ...argv]
    : ["-qec", `exec ${commandLine("posix", argv)}`, "/dev/null"];
  return ["/usr/bin/script", args];
}

function terminalExit(error: unknown): { code: number; stdout: string } {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "number") throw error;
  if (!("stdout" in error) || typeof error.stdout !== "string") throw error;
  return { code: error.code, stdout: error.stdout };
}

/** Runs a noninteractive command on a real pseudo-terminal. The terminal joins its output and error streams. */
export async function atTerminal(argv: [string, ...string[]], { cwd, env, scratch }: TerminalOptions): Promise<{ code: number; stdout: string }> {
  const options: ExecFileOptions = { cwd, env, timeout: 40_000, windowsHide: true };
  const [command, args] = await terminalCommand(argv, scratch, options);
  try {
    return { code: 0, stdout: (await run(command, args, { ...options, encoding: "utf8" })).stdout };
  } catch (error) {
    return terminalExit(error);
  }
}
