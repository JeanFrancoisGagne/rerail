import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import type { CodeRule } from "../../src/engine/index.js";
import { CLEARED_AGENT_SESSION_VARIABLES } from "../../test/support/environment/agent-session-variables.js";
import { setUpTestRepository } from "../../test/support/repository-rules.js";
import { answerOf, makePlace, PACKAGE_ROOT, recorded, removePlaces, rerail, type Place } from "../support/rerail-place.js";
import { atTerminal } from "../support/terminal.js";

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
async function windowsGitStandIn(bin: string): Promise<void> {
  const system = process.env.SystemRoot;
  if (system === undefined) throw new Error("SystemRoot is needed to compile the Git stand-in");
  const source = join(bin, "guard.cs");
  writeFileSync(source, `class Guard {
    static int Main(string[] args) {
      foreach (string arg in args) {
        if (arg != "-c" && arg != "-C") continue;
        System.Console.Error.WriteLine("${REFUSAL}");
        return 1;
      }
      return 0;
    }
  }`);
  await promisify(execFile)(join(system, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
    ["/nologo", `/out:${join(bin, "git.exe")}`, source], { windowsHide: true });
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
  const path = Object.entries(place.env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  return `${bin}${delimiter}${path}`;
}

function withSearchPath(env: NodeJS.ProcessEnv, PATH: string): NodeJS.ProcessEnv {
  const present = Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "PATH"));
  return { ...present, PATH };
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

async function daemonAnswers(place: Place): Promise<boolean> {
  const daemon = recorded(place);
  return daemon !== undefined && await answerOf(new URL("/healthz", daemon.url).href) === "answers";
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
  await expect.poll(() => daemonAnswers(place), { timeout: 30_000 }).toBe(true);
  const answers = await writeAndEndTurn(place);
  const log = join(place.home, "hook-failures.jsonl");
  expect(answers, existsSync(log) ? readFileSync(log, "utf8") : undefined).toEqual(expect.arrayContaining([expect.stringContaining(STEER)]));
}, 60_000);

function terminalSetup(place: Place, extra: string[] = []): Promise<{ code: number; stdout: string }> {
  const cli = join(PACKAGE_ROOT, "dist", "cli", "cli.js");
  return atTerminal([process.execPath, cli, "setup", "--json", ...extra], { cwd: place.repo, env: place.env, scratch: place.root });
}

function personEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !CLEARED_AGENT_SESSION_VARIABLES.includes(key.toUpperCase())));
}

async function terminalDescriptors(place: Place): Promise<string> {
  const probe = join(place.root, "terminal-probe.cjs");
  writeFileSync(probe, 'console.log(JSON.stringify({ input: process.stdin.isTTY === true, output: process.stdout.isTTY === true }));\n');
  const result = await atTerminal([process.execPath, probe], { cwd: place.repo, env: place.env, scratch: place.root });
  return result.stdout;
}

test("terminal setup records its Git and relayed, agent and piped setup leave it alone", async () => {
  const place = makePlace({ autostart: "0" });
  symlinkSync(PACKAGE_ROOT, join(place.home, "current"), "junction");
  const terminal = { ...place, repo: place.user, env: personEnvironment(place.env) };
  const customPath = await wrapperPath(place);
  const windows = process.platform === "win32";
  const bin = join(place.root, "guarded-bin");
  const customGit = join(bin, windows ? "git.exe" : "git");
  const customGh = join(bin, windows ? "gh.exe" : "gh");
  const configDir = join(place.root, "github-cli-config");
  writeFileSync(customGh, "", { mode: 0o755 });
  const record = join(place.home, "daemon-git.json");
  const choice = (): unknown => JSON.parse(readFileSync(record, "utf8"));
  const options = { ...withSearchPath(terminal.env, customPath), GH_CONFIG_DIR: configDir };

  const result = await terminalSetup({ ...terminal, env: options });
  expect(result.code, result.stdout).toBe(0);
  if (!existsSync(record)) {
    throw new Error(`terminal setup did not record Git\n${result.stdout}\n${await terminalDescriptors(terminal)}`);
  }
  expect(choice()).toBe(customGit);
  const githubCli = join(place.home, "daemon-github-cli.json");
  const githubChoice = (): unknown => JSON.parse(readFileSync(githubCli, "utf8"));
  expect(githubChoice()).toEqual({ executable: customGh, configDir });

  const relayed = await terminalSetup(terminal, ["--relay"]);
  expect(relayed.code, relayed.stdout).toBe(0);
  expect(choice()).toBe(customGit);
  const agent = await terminalSetup({ ...terminal, env: { ...terminal.env, CLAUDECODE: "1" } });
  expect(agent.code, agent.stdout).toBe(0);
  expect(choice()).toBe(customGit);
  const piped = await rerail(PACKAGE_ROOT, terminal, ["setup", "--json"]);
  expect(piped.code, piped.stdout).toBe(0);
  expect(choice()).toBe(customGit);
}, 60_000);
