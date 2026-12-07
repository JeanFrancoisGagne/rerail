import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import type { CodeRule } from "../../src/engine/index.js";
import { setUpTestRepository } from "../../test/support/repository-rules.js";
import { answerOf, makePlace, PACKAGE_ROOT, recorded, removePlaces, rerail, type Place } from "../support/rerail-place.js";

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
  return `${bin}${delimiter}${place.env.PATH ?? ""}`;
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

async function writeAndEndTurn(place: Place): Promise<string> {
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
  return [before, after, stop].join("\n");
}

afterEach(removePlaces);

test("a hook with a guarded Git can start a daemon that still steers another session's Write", async () => {
  const place = makePlace();
  setUpTestRepository(place.repo, { library: [{ kind: "code", rule }] }, join(place.home, "rerail.sqlite"));
  const path = await wrapperPath(place);
  expect((await rerail(PACKAGE_ROOT, place, ["daemon", "start", "--port", "0"])).code).toBe(0);
  expect((await rerail(PACKAGE_ROOT, place, ["daemon", "stop"])).code).toBe(0);
  expect(recorded(place)).toBeUndefined();
  await hook(place, { session_id: "guarded-session", hook_event_name: "SessionStart", source: "startup" }, { ...place.env, PATH: path });
  await expect.poll(() => daemonAnswers(place), { timeout: 30_000 }).toBe(true);
  const answers = await writeAndEndTurn(place);
  const log = join(place.home, "hook-failures.jsonl");
  expect(answers, existsSync(log) ? readFileSync(log, "utf8") : undefined).toContain(STEER);
}, 60_000);

function setupAtTerminal(place: Place): Place {
  // The CLI does not ask questions in JSON mode. Only its terminal detection needs a stand-in.
  const preload = join(place.root, "terminal.cjs");
  writeFileSync(preload, `for (const stream of [process.stdin, process.stdout]) {
  Object.defineProperty(stream, "isTTY", { value: true });
}\n`);
  const option = `--require ${JSON.stringify(preload.replaceAll("\\", "/"))}`;
  const env = { ...place.env, NODE_OPTIONS: [place.env.NODE_OPTIONS, option].filter(Boolean).join(" "), RERAIL_AUTOSTART: "0" };
  return { ...place, repo: place.user, env };
}

test("terminal setup records its Git and relayed, agent and piped setup leave it alone", async () => {
  const place = makePlace();
  symlinkSync(PACKAGE_ROOT, join(place.home, "current"), "junction");
  const terminal = setupAtTerminal(place);
  const customPath = await wrapperPath(place);
  const customGit = join(place.root, "guarded-bin", process.platform === "win32" ? "git.exe" : "git");
  const record = join(place.home, "daemon-git.json");
  const setup = async (invocation: Place, extra: string[] = []): Promise<void> => {
    const result = await rerail(PACKAGE_ROOT, invocation, ["setup", "--json", ...extra]);
    expect(result.code, result.stdout).toBe(0);
  };

  await setup({ ...terminal, env: { ...terminal.env, PATH: customPath } });
  expect(existsSync(record), "terminal setup did not record Git").toBe(true);
  expect(JSON.parse(readFileSync(record, "utf8"))).toBe(customGit);

  await setup(terminal, ["--relay"]);
  expect(JSON.parse(readFileSync(record, "utf8"))).toBe(customGit);
  await setup({ ...terminal, env: { ...terminal.env, CLAUDECODE: "1" } });
  expect(JSON.parse(readFileSync(record, "utf8"))).toBe(customGit);
  await setup({ ...terminal, env: { ...place.env, RERAIL_AUTOSTART: "0" } });
  expect(JSON.parse(readFileSync(record, "utf8"))).toBe(customGit);
}, 60_000);
