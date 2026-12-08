import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, expect, test } from "vitest";
import type { CodeRule } from "../../src/engine/index.js";
import { CLEARED_AGENT_SESSION_VARIABLES } from "../../test/support/environment/agent-session-variables.js";
import { commit, git } from "../../test/support/merge-assist/git.js";
import { setUpTestRepository } from "../../test/support/repository-rules.js";
import { answerOf, makePlace, PACKAGE_ROOT, recorded, removePlaces, rerail, type Place } from "../support/rerail-place.js";
import { atTerminal } from "../support/terminal.js";
import { chooseGit, searchPath, withSearchPath } from "../support/git-terminal-choice.js";
import { compileWindowsFixture } from "../support/windows-program.js";

const HOOK = [join(PACKAGE_ROOT, "dist", "harness", "hook-launcher.js"), process.execPath, join(PACKAGE_ROOT, "dist", "hosts", "claude", "claude-hook.js")];
const REFUSAL = "guarded git: refused options that point elsewhere or change its settings";
const STEER = "Prefer logging to print";

const rule: CodeRule = {
  format: "rerail.policy/v1",
  id: "test:prefer-logging",
  revision: 1,
  mode: "steer",
  scope: { include: ["**/*.py"], exclude: [] },
  clauses: [{
    id: "print-call",
    violation: { code: "PRINT", anchor: "witness.span", message: STEER },
    forbid: { ast: { language: "python", rule: { pattern: "print($$$ARGS)" } } },
  }],
};

/** Git for Windows is started by absolute .exe path, so a .cmd wrapper would not be found. */
function windowsGitStandIn(bin: string): Promise<void> {
  return compileWindowsFixture(join(bin, "git.exe"), `class Guard {
    static int Main(string[] args) {
      foreach (string arg in args) {
        if (arg != "-c" && arg != "-C") continue;
        System.Console.Error.WriteLine("${REFUSAL}");
        return 1;
      }
      return 0;
    }
  }`);
}

async function wrapperPath(place: Place): Promise<string> {
  const bin = join(place.root, "guarded-bin");
  mkdirSync(bin);
  if (process.platform === "win32") await windowsGitStandIn(bin);
  else writeFileSync(join(bin, "git"), `#!/bin/sh
for arg in "$@"; do
  case "$arg" in -c|-C) printf '%s\\n' '${REFUSAL}' >&2; exit 1 ;; esac
done
PATH=\${PATH#*:} exec git "$@"
`, { mode: 0o755 });
  return `${bin}${delimiter}${searchPath(place.env)}`;
}

/** One event sent through the built Claude Code hook, as installed by setup. */
async function hook(place: Place, input: Record<string, unknown>, env = place.env): Promise<string> {
  const child = spawn(process.execPath, HOOK, {
    cwd: place.repo, env: { ...env, CLAUDE_PROJECT_DIR: place.repo }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  child.stdin.end(JSON.stringify({ cwd: place.repo, ...input }));
  const [stdout, stderr, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, "close")]);
  expect(code, stderr).toBe(0);
  return stdout;
}

async function answeringDaemonPid(place: Place): Promise<number | undefined> {
  const daemon = recorded(place);
  if (daemon === undefined || await answerOf(new URL("/healthz", daemon.url).href) !== "answers") return undefined;
  return daemon.pid;
}

async function daemonAnswers(place: Place): Promise<boolean> {
  return await answeringDaemonPid(place) !== undefined;
}

function modelContext(stdout: string, event: string): string {
  const answer: unknown = JSON.parse(stdout);
  if (typeof answer !== "object" || answer === null || !("hookSpecificOutput" in answer)) return "";
  const output = answer.hookSpecificOutput;
  if (typeof output !== "object" || output === null || !("additionalContext" in output)) return "";
  expect(output).toHaveProperty("hookEventName", event);
  return typeof output.additionalContext === "string" ? output.additionalContext : "";
}

async function writeAndEndTurn(place: Place): Promise<string[]> {
  const session = { session_id: "clean-session", prompt_id: "prompt-1" };
  await hook(place, { ...session, hook_event_name: "SessionStart", source: "startup" });
  await hook(place, { ...session, hook_event_name: "UserPromptSubmit", prompt: "Add a greeting." });
  const file = join(place.repo, "a.py");
  const content = "print('Hello')\n";
  const tool = { ...session, tool_name: "Write", tool_use_id: "write-greeting", tool_input: { file_path: file, content } };
  const before = await hook(place, { ...tool, hook_event_name: "PreToolUse" });
  writeFileSync(file, content);
  const after = await hook(place, { ...tool, hook_event_name: "PostToolUse", tool_response: { type: "update", filePath: file, content } });
  const stop = await hook(place, { ...session, hook_event_name: "Stop", last_assistant_message: "Done." });
  return [modelContext(before, "PreToolUse"), modelContext(after, "PostToolUse"), modelContext(stop, "Stop")];
}

afterEach(removePlaces);

test("a hook with a guarded Git can start a daemon that still steers another session's Write", async () => {
  const place = makePlace();
  setUpTestRepository(place.repo, { library: [{ kind: "code", rule }] }, join(place.home, "rerail.sqlite"));
  const path = await wrapperPath(place);
  expect((await rerail(PACKAGE_ROOT, place, ["daemon", "start", "--port", "0"])).code).toBe(0);
  expect((await rerail(PACKAGE_ROOT, place, ["daemon", "stop"])).code).toBe(0);
  expect(recorded(place)).toBeUndefined();
  await hook(place, { session_id: "guarded-session", hook_event_name: "SessionStart", source: "startup" }, withSearchPath(place.env, path));
  let started: number | undefined;
  await expect.poll(async () => {
    started = await answeringDaemonPid(place);
    return started;
  }, { timeout: 30_000 }).toEqual(expect.any(Number));
  const answers = await writeAndEndTurn(place);
  const log = join(place.home, "hook-failures.jsonl");
  expect(answers, existsSync(log) ? readFileSync(log, "utf8") : undefined).toEqual(expect.arrayContaining([expect.stringContaining(STEER)]));
  expect(recorded(place)?.pid, "the clean session must use the daemon started by the guarded hook").toBe(started);
}, 60_000);

function terminalSetup(place: Place, extra: string[] = [], nodeArgs: string[] = []): Promise<{ code: number; stdout: string }> {
  const cli = join(PACKAGE_ROOT, "dist", "cli", "cli.js");
  return atTerminal([process.execPath, ...nodeArgs, cli, "setup", "--json", ...extra], { cwd: place.repo, env: place.env, scratch: place.root });
}

function personEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !CLEARED_AGENT_SESSION_VARIABLES.includes(key.toUpperCase())));
}

async function withFreshDaemon(place: Place, sessionId: string, observe: () => void | Promise<void>): Promise<void> {
  const start = await rerail(PACKAGE_ROOT, place, ["daemon", "start", "--port", "0"]);
  expect(start.code, start.stdout).toBe(0);
  try {
    await hook(place, { session_id: sessionId, hook_event_name: "SessionStart", source: "startup" });
    await observe();
  } finally {
    const stop = await rerail(PACKAGE_ROOT, place, ["daemon", "stop"]);
    expect(stop.code, stop.stdout).toBe(0);
  }
}

const GH_RECEIPT = "rerail-test-gh-ran";

/** Stand in for the signed-out CLI without reading sign-in or making a network request. */
async function githubCliFixture(executable: string): Promise<void> {
  if (process.platform === "win32") {
    await compileWindowsFixture(executable, `using System;
using System.IO;
class SignedOut {
    static int Main() {
        var folder = Environment.GetEnvironmentVariable("GH_CONFIG_DIR");
        if (!String.IsNullOrEmpty(folder)) File.WriteAllText(Path.Combine(folder, "${GH_RECEIPT}"), "ran");
        Console.Error.WriteLine("not logged in");
        return 1;
    }
}`);
  } else {
    writeFileSync(executable, `#!/bin/sh
if [ -n "$GH_CONFIG_DIR" ]; then printf 'ran' > "$GH_CONFIG_DIR/${GH_RECEIPT}"; fi
printf '%s\\n' 'not logged in' >&2
exit 1
`, { mode: 0o755 });
  }
}

async function expectDaemonToKeepToolChoices(place: Place, bin: string, configDir: string, usedGit: () => boolean): Promise<void> {
  const env = Object.fromEntries(Object.entries(place.env).filter(([key]) => !/^(GH_CONFIG_DIR|GH_TOKEN|GITHUB_TOKEN)$/i.test(key)));
  const starterConfig = join(place.root, "starter-github-cli-config");
  mkdirSync(starterConfig);
  const resident = {
    ...place, env: { ...env, GH_CONFIG_DIR: starterConfig, RERAIL_EXPERIMENTAL_MERGE_ASSIST: "1" },
  };
  git(place.repo, "remote", "add", "origin", "https://github.example.invalid/rerail/test.git");
  const setupEnv = { ...resident.env, GH_CONFIG_DIR: place.user };
  const enabled = await mergeAssist({
    ...resident, env: withSearchPath(setupEnv, `${bin}${delimiter}${searchPath(setupEnv)}`),
  }, "on");
  expect(enabled).toMatchObject({ enabled: true });
  const receipt = join(configDir, GH_RECEIPT);
  const starterReceipt = join(starterConfig, GH_RECEIPT);
  expect(existsSync(receipt)).toBe(false);
  expect(usedGit(), "setup must not leave a Git receipt for the daemon").toBe(false);
  await withFreshDaemon(resident, "after-excluded-setup", async () => {
    expect(usedGit(), "the daemon did not keep the Git chosen before relayed, agent and piped setup").toBe(true);
    await expect.poll(() => existsSync(receipt) || existsSync(starterReceipt), {
      timeout: 15_000, message: "the daemon did not run the GitHub CLI chosen in setup",
    }).toBe(true);
    expect(existsSync(receipt), "the daemon's chosen GitHub CLI did not use the folder saved by setup").toBe(true);
  });
}

test("the daemon keeps the terminal's Git through relayed, agent and piped setup and uses a new terminal choice", async () => {
  const place = makePlace({ autostart: "0" });
  symlinkSync(PACKAGE_ROOT, join(place.home, "current"), "junction");
  const terminal = { ...place, repo: place.user, env: personEnvironment(place.env) };
  const selected = await chooseGit(place.root, terminal.env);
  const bin = join(place.root, "github-tools");
  const customGh = join(bin, process.platform === "win32" ? "gh.exe" : "gh");
  const configDir = join(place.root, "github-cli-config");
  for (const folder of [bin, configDir]) mkdirSync(folder);
  await githubCliFixture(customGh);
  const setupPath = `${bin}${delimiter}${searchPath(selected.env)}`;
  const options = { ...withSearchPath(selected.env, setupPath), GH_CONFIG_DIR: configDir };

  const result = await terminalSetup({ ...terminal, env: options });
  expect(result.code, result.stdout).toBe(0);
  const relayed = await terminalSetup(terminal, ["--relay"]);
  expect(relayed.code, relayed.stdout).toBe(0);
  const agent = await terminalSetup({ ...terminal, env: { ...terminal.env, CLAUDECODE: "1" } });
  expect(agent.code, agent.stdout).toBe(0);
  const piped = await rerail(PACKAGE_ROOT, terminal, ["setup", "--json"]);
  expect(piped.code, piped.stdout).toBe(0);
  await expectDaemonToKeepToolChoices(place, bin, configDir, selected.usedOutsideSetup);

  const next = await chooseGit(place.root, terminal.env, "next-git");
  const later = await terminalSetup({ ...terminal, env: next.env });
  expect(later.code, later.stdout).toBe(0);
  expect(next.usedOutsideSetup(), "setup must not leave a Git receipt for the daemon").toBe(false);
  await withFreshDaemon(place, "after-reselection", () => {
    expect(next.usedOutsideSetup(), "the daemon did not run the newly selected Git").toBe(true);
  });
}, 60_000);

test("the daemon that terminal setup starts uses the Git that setup chose", async () => {
  const place = makePlace();
  symlinkSync(PACKAGE_ROOT, join(place.home, "current"), "junction");
  const selected = await chooseGit(place.root, personEnvironment(place.env));
  expect(recorded(place)).toBeUndefined();
  const setup = await terminalSetup({ ...place, env: selected.env }, ["--port", "0"]);
  expect(setup.code, setup.stdout).toBe(0);
  expect(await daemonAnswers(place), setup.stdout).toBe(true);
  await hook(place, { session_id: "after-setup", hook_event_name: "SessionStart", source: "startup" });
  expect(selected.usedOutsideSetup(), "setup's daemon did not run the selected Git").toBe(true);
}, 60_000);

test.skipIf(process.platform !== "win32")("terminal setup's portable Git keeps working when Windows replaces its build", async () => {
  const place = makePlace({ autostart: "0" });
  symlinkSync(PACKAGE_ROOT, join(place.home, "current"), "junction");
  const env = personEnvironment(place.env);
  const before = await chooseGit(place.root, env, "old-git");
  const after = await chooseGit(place.root, env, "new-git");
  const install = join(place.root, "portable-git");
  const cmd = join(install, "cmd");
  const oldBuild = join(install, "mingw64");
  const newBin = join(install, "ucrt64", "bin");
  for (const folder of [cmd, join(oldBuild, "bin"), newBin, join(install, "etc")]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(install, "etc", "gitconfig"), "");
  copyFileSync(before.executable, join(cmd, "git.exe"));
  copyFileSync(before.executable, join(oldBuild, "bin", "git.exe"));
  const path = `${cmd}${delimiter}${searchPath(env)}`;
  const setup = await terminalSetup({ ...place, env: withSearchPath(before.env, path) });
  expect(setup.code, setup.stdout).toBe(0);
  expect(recorded(place)).toBeUndefined();

  renameSync(oldBuild, join(install, "retired"));
  copyFileSync(after.executable, join(newBin, "git.exe"));
  expect((await rerail(PACKAGE_ROOT, place, ["daemon", "start", "--port", "0"])).code).toBe(0);
  expect(await daemonAnswers(place)).toBe(true);
  await hook(place, { session_id: "after-git-upgrade", hook_event_name: "SessionStart", source: "startup" });
  expect(after.usedOutsideSetup(), "daemon did not run the upgraded portable Git").toBe(true);
}, 60_000);

const CONFLICT_COMMAND = "rerail-test-conflict-command";
const CONFLICT_NOTE = "The terminal's conflict hook ran with the daemon's PATH";

async function conflictCommand(bin: string): Promise<void> {
  mkdirSync(bin);
  if (process.platform === "win32") {
    await compileWindowsFixture(join(bin, `${CONFLICT_COMMAND}.exe`), `using System;
class ConflictCommand {
    static int Main(string[] args) {
        var path = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';');
        foreach (var entry in path) {
            foreach (var folder in args) {
                if (String.Equals(entry, folder, StringComparison.OrdinalIgnoreCase)) return 23;
            }
        }
        Console.WriteLine(${JSON.stringify(JSON.stringify({ note: CONFLICT_NOTE }))});
        return 0;
    }
}`);
  } else {
    writeFileSync(join(bin, CONFLICT_COMMAND), `#!/bin/sh
for folder do
  case ":$PATH:" in *":$folder:"*) exit 23 ;; esac
done
printf '%s\\n' ${JSON.stringify(JSON.stringify({ note: CONFLICT_NOTE }))}
`, { mode: 0o755 });
  }
}

function conflictingBranches(repo: string): void {
  git(repo, "branch", "-M", "main");
  git(repo, "switch", "-qc", "peer");
  git(repo, "update-ref", "refs/remotes/origin/peer", commit(repo, { "a.py": "x = 2\n" }));
  git(repo, "switch", "-qc", "mine", "main");
  commit(repo, { "a.py": "x = 3\n" });
}

async function mergeAssist(place: Place, ...args: string[]): Promise<unknown> {
  const result = await rerail(PACKAGE_ROOT, place, ["merge-assist", ...args, "--json"]);
  expect(result.code, result.stdout).toBe(0);
  return JSON.parse(result.stdout);
}

test("a daemon runs the terminal's bare conflict hook without forwarding either PATH", async () => {
  const base = makePlace({ autostart: "0" });
  const place = { ...base, env: { ...personEnvironment(base.env), RERAIL_EXPERIMENTAL_MERGE_ASSIST: "1" } };
  symlinkSync(PACKAGE_ROOT, join(place.home, "current"), "junction");
  const terminalBin = join(place.root, "terminal tools");
  const starterBin = join(place.root, "starter tools");
  await conflictCommand(terminalBin);
  mkdirSync(starterBin);
  const path = searchPath(place.env);
  const setup = await terminalSetup({ ...place, env: withSearchPath(place.env, `${terminalBin}${delimiter}${path}`) });
  expect(setup.code, setup.stdout).toBe(0);
  await mergeAssist(place, "on");
  await mergeAssist(place, "settings", "--hook-command", JSON.stringify([CONFLICT_COMMAND, terminalBin, starterBin]));
  conflictingBranches(place.repo);

  const starter = { ...place, env: withSearchPath(place.env, `${starterBin}${delimiter}${path}`) };
  const started = await rerail(PACKAGE_ROOT, starter, ["daemon", "start", "--port", "0"]);
  expect(started.code, started.stdout).toBe(0);
  expect(await daemonAnswers(place)).toBe(true);
  await hook(place, { session_id: "conflict-hook-session", hook_event_name: "SessionStart", source: "startup" });
  let status: unknown;
  await expect.poll(async () => {
    status = await mergeAssist(place, "conflicts");
    return status;
  }, { timeout: 15_000 }).toMatchObject({ conflicts: [{ hook: { ok: expect.any(Boolean) } }] });
  expect(status, JSON.stringify(status)).toMatchObject({ conflicts: [{ hook: { ok: true, note: CONFLICT_NOTE } }] });
}, 60_000);

function withoutSystemGit(root: string): string {
  const preload = join(root, "git-not-installed.cjs");
  // The child has an empty PATH directory and home. Only the host's fixed install paths need hiding.
  writeFileSync(preload, `const fs = require('node:fs');
const os = require('node:os');
const { basename, isAbsolute, join } = require('node:path');
const { fileURLToPath } = require('node:url');
const { promisify } = require('node:util');
const absent = join(__dirname, 'absent', 'git');
const userInfo = os.userInfo;
os.userInfo = options => ({ ...userInfo(options), homedir: process.env.HOME });
function withoutGit(probe) {
  return new Proxy(probe, {
    apply(target, receiver, args) {
      const [file] = args;
      const name = file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString() : file;
      if (typeof name === 'string' && isAbsolute(name) && /^git(?:\\.exe)?$/i.test(basename(name))) args[0] = absent;
      return Reflect.apply(target, receiver, args);
    },
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      return (key === 'native' || key === promisify.custom) && typeof value === 'function' ? withoutGit(value) : value;
    },
  });
}
for (const api of [fs, fs.promises]) {
  for (const [name, probe] of Object.entries(api)) {
    if (/^[a-z]/.test(name) && typeof probe === 'function') api[name] = withoutGit(probe);
  }
}
require('node:module').syncBuiltinESMExports();
`);
  return preload;
}

function linuxSetupWithoutGit(place: Place): Promise<{ code: number; stdout: string }> {
  const bwrap = place.env.RERAIL_TEST_BWRAP ?? "bwrap";
  const node = realpathSync.native(process.execPath);
  const shell = realpathSync.native("/bin/sh");
  const libraries = new Set(execFileSync("/usr/bin/ldd", [node, shell], { encoding: "utf8" })
    .split("\n").flatMap(line => line.match(/^\s+(?:\S+ => )?(\/.*)(?= \()/u)?.[1] ?? []));
  // Bubblewrap mounts only the runtime and fixture. Native lookups and children also see no installed Git.
  const runtime = ["dist", "native", "node_modules", "package.json"].flatMap(entry =>
    ["--ro-bind", realpathSync.native(join(PACKAGE_ROOT, entry)), `/package/${entry}`]);
  return atTerminal([
    bwrap, "--die-with-parent", "--clearenv", "--unshare-pid", "--dev", "/dev", "--proc", "/proc",
    "--bind", place.root, "/case", "--ro-bind", node, "/bin/node", "--ro-bind", shell, "/bin/sh", ...runtime,
    ...Array.from(libraries, file => ["--ro-bind", file, file]).flat(),
    "--ro-bind-try", "/etc/os-release", "/etc/os-release", "--chdir", "/case/user-home",
    "--setenv", "HOME", "/case/user-home", "--setenv", "RERAIL_HOME", "/case/empty-rerail-home",
    "--setenv", "RERAIL_AUTOSTART", "0", "--setenv", "PATH", "/case/empty-path",
    "/bin/node", "/package/dist/cli/cli.js", "setup", "--json",
  ], { cwd: place.user, env: place.env, scratch: place.root });
}

test("first terminal setup with no eligible Git leaves the Rerail home empty", async () => {
  const place = makePlace({ autostart: "0" });
  const emptyHome = join(place.root, "empty-rerail-home");
  const emptyPath = join(place.root, "empty-path");
  for (const folder of [emptyHome, emptyPath]) mkdirSync(folder);
  const env = { ...withSearchPath(personEnvironment(place.env), emptyPath), RERAIL_HOME: emptyHome };
  // Windows runners share an installed Git. This fixture has no supported way to hide it from the whole process.
  // Keep the JavaScript lookup stand-in there and on macOS.
  const setup = await (process.platform === "linux"
    ? linuxSetupWithoutGit(place)
    : terminalSetup({ ...place, repo: place.user, env }, [], ["--require", withoutSystemGit(place.root)]));
  expect(setup.code, setup.stdout).toBe(1);
  expect(setup.stdout, setup.stdout).toContain("Rerail needs Git, and found none where it looks");
  expect(readdirSync(emptyHome)).toEqual([]);
}, 60_000);
