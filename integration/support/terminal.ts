import { execFile, type ExecFileOptions } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { commandLine } from "../../src/engine/index.js";
import { conptySource } from "./conpty.js";

const run = promisify(execFile);

interface TerminalOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  scratch: string;
}

async function windowsTerminal(scratch: string, options: ExecFileOptions): Promise<string> {
  const terminal = join(scratch, "terminal.exe");
  if (existsSync(terminal)) return terminal;
  const system = process.env.SystemRoot;
  if (system === undefined) throw new Error("SystemRoot is needed to compile the pseudo-terminal helper");
  const source = join(scratch, "terminal.cs");
  writeFileSync(source, conptySource);
  await run(join(system, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"), ["/nologo", `/out:${terminal}`, source], options);
  return terminal;
}

/** Runs a noninteractive command on a real pseudo-terminal: both stdin and stdout are terminal descriptors. */
export async function atTerminal(argv: [string, ...string[]], { cwd, env, scratch }: TerminalOptions): Promise<void> {
  const options: ExecFileOptions = { cwd, env, timeout: 40_000, windowsHide: true };
  if (process.platform === "win32") {
    await run(await windowsTerminal(scratch, options), argv, options);
    return;
  }
  const args = process.platform === "darwin"
    ? ["-q", "/dev/null", ...argv]
    : ["-qec", `exec ${commandLine("posix", argv)}`, "/dev/null"];
  await run("/usr/bin/script", args, options);
}
