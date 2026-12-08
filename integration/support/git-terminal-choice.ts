import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { shellWord } from "../../src/engine/index.js";
import { compileWindowsFixture, windowsArgumentQuoter } from "./windows-program.js";

export const SETUP_MARKER = "TEST_SETUP_TERMINAL_ONLY";
const windows = process.platform === "win32";
const git = windows ? "git.exe" : "git";

export function searchPath(env: NodeJS.ProcessEnv): string {
  return Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
}

export function withSearchPath(env: NodeJS.ProcessEnv, PATH: string): NodeJS.ProcessEnv {
  const present = Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "PATH"));
  return { ...present, PATH };
}

function forwardingProgram(realGit: string, evidence: string): string {
  return `using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
class ForwardGit {
    ${windowsArgumentQuoter}
    static int Main(string[] args) {
        if (Environment.GetEnvironmentVariable("${SETUP_MARKER}") == null) {
            File.WriteAllText(Path.Combine(${JSON.stringify(evidence)}, Process.GetCurrentProcess().Id.ToString()), "ran");
        }
        var start = new ProcessStartInfo(${JSON.stringify(realGit)}, string.Join(" ", args.Select(Quote)));
        start.UseShellExecute = false;
        using (var child = Process.Start(start)) {
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}`;
}

/** Put a Git beside the repository, not in it. Only a call outside the setup environment leaves a receipt. */
export async function chooseGit(root: string, env: NodeJS.ProcessEnv, name = "selected-git"): Promise<{
  executable: string;
  env: NodeJS.ProcessEnv;
  usedOutsideSetup(): boolean;
}> {
  const previous = searchPath(env);
  const realGit = previous.split(delimiter).map(entry => entry.replace(/^"(.*)"$/u, "$1"))
    .filter(isAbsolute).map(entry => join(entry, git)).find(existsSync);
  if (realGit === undefined) throw new Error("The integration host needs Git on PATH");
  const bin = join(root, name);
  const evidence = join(root, `${name}-calls`);
  mkdirSync(bin);
  mkdirSync(evidence);
  const executable = join(bin, git);
  if (windows) await compileWindowsFixture(executable, forwardingProgram(realGit, evidence));
  else writeFileSync(executable, `#!/bin/sh
if [ -z "\${${SETUP_MARKER}+set}" ]; then
  printf 'ran\\n' > ${shellWord("posix", evidence)}/"$$"
fi
exec ${shellWord("posix", realGit)} "$@"
`, { mode: 0o755 });
  return {
    executable,
    env: { ...withSearchPath(env, `${bin}${delimiter}${previous}`), [SETUP_MARKER]: "1" },
    usedOutsideSetup: () => readdirSync(evidence).length > 0,
  };
}
