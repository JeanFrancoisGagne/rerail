import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SIZES = [10, 1_000, 11_000];
const ROUNDS = 3;
const FILE_BYTES = 40 * 1024;
const GROUP_BYTES = 8 * 1024 * 1024;
const MIB = 1024 * 1024;
const checkout = process.argv[2];
mkdirSync(join(homedir(), ".cache"), { recursive: true });
const work = mkdtempSync(join(homedir(), ".cache", "reading-cost-"));
try {
  await measure(checkout, work);
} finally {
  rmSync(work, { recursive: true, force: true });
}

async function measure(built, root) {
  const log = join(root, "git.log");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${realGit}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const repo = makeRepository(join(root, "repo"), Math.max(...SIZES));
  const git = await import(pathToFileURL(join(built, "dist", "engine", "git.js")).href);
  const results = [];
  for (const files of SIZES) {
    const questions = repo.paths.slice(0, files).map(path => [`:2:./${path}`, `:3:./${path}`, `HEAD:./${path}`, `${repo.before}:./${path}`]);
    for (let round = 1; round <= ROUNDS; round += 1) {
      for (const way of round % 2 === 1 ? ["main", "head"] : ["head", "main"]) {
        const line = await timed(way, git, repo.root, questions, log);
        results.push({ way, files, round, ...line });
        console.log(JSON.stringify({ way, files, round, ...line }));
      }
    }
  }
  for (const files of SIZES) for (const way of ["main", "head"]) console.log(JSON.stringify({ median: true, way, files, ...medians(results.filter(r => r.way === way && r.files === files)) }));
}

/** One reading's Git part, `way`'s: its time, its Git processes, and the most blob bytes and array buffers held at once. */
async function timed(way, git, repo, questions, log) {
  globalThis.gc?.();
  const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n").length : 1;
  let held = 0;
  let buffers = process.memoryUsage().arrayBuffers;
  const hashHeads = blobs => {
    held = Math.max(held, [...blobs.values()].reduce((sum, blob) => sum + blob.length, 0));
    buffers = Math.max(buffers, process.memoryUsage().arrayBuffers);
    for (const [revision, blob] of blobs) if (revision.startsWith("HEAD:")) createHash("sha256").update(blob).digest("hex");
  };
  const began = performance.now();
  if (way === "main") hashHeads(await git.readGitBlobs(repo, questions.flat(), { maxBlobBytes: 1_000_000 }));
  else await git.readGitBlobGroups(repo, questions, hashHeads, { maxBlobBytes: 1_000_000, groupBytes: GROUP_BYTES });
  const ms = performance.now() - began;
  const started = readFileSync(log, "utf8").split("\n").length - lines;
  return { ms: Math.round(ms), gitProcesses: started, heldMiB: +(held / MIB).toFixed(1), arrayBuffersMiB: +(buffers / MIB).toFixed(1) };
}

function medians(rows) {
  const median = key => rows.map(r => r[key]).sort((a, b) => a - b)[Math.floor(rows.length / 2)];
  return { ms: median("ms"), gitProcesses: median("gitProcesses"), heldMiB: median("heldMiB"), arrayBuffersMiB: median("arrayBuffersMiB") };
}

/** A repository of `count` Python files of FILE_BYTES on `main`, every one with other text on `alt`, switched to `alt`. */
function makeRepository(root, count) {
  const run = (...args) => execFileSync("git", ["-c", "user.name=cost", "-c", "user.email=cost@local", ...args], { cwd: root, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
  mkdirSync(root);
  run("init", "-q", "-b", "main");
  const paths = Array.from({ length: count }, (_, n) => `src/area${Math.floor(n / 100)}/module${n}.py`);
  const write = side => paths.forEach((path, n) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    const line = `    value = value ${side} ${n}\n`;
    writeFileSync(join(root, path), `def f${n}(value):\n${line.repeat(Math.floor(FILE_BYTES / line.length))}    return value\n`);
  });
  write("+");
  run("add", "-A");
  run("commit", "-qm", "base");
  const before = run("rev-parse", "HEAD").trim();
  run("switch", "-qc", "alt");
  write("-");
  run("commit", "-qam", "alt");
  return { root, paths, before };
}
