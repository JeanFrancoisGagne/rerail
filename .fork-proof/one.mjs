import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [built, repo, before, list, count, way] = process.argv.slice(2);
const git = await import(pathToFileURL(join(built, "dist", "engine", "git.js")).href);
const paths = readFileSync(list, "utf8").split("\n").filter(Boolean).slice(0, Number(count));
const questions = paths.map(path => [`:2:./${path}`, `:3:./${path}`, `HEAD:./${path}`, `${before}:./${path}`]);
const GROUP = 8 * 1024 * 1024, MAX = 1_000_000;
let hashed = 0, groups = 0, hashMs = 0;
const hashHeads = blobs => {
  groups += 1;
  const t = performance.now();
  for (const [revision, blob] of blobs) if (revision.startsWith("HEAD:")) { createHash("sha256").update(blob).digest("hex"); hashed += blob.length; }
  hashMs += performance.now() - t;
};
async function arena() {
  const flat = questions.flat();
  const child = spawn("git", ["-C", repo, "cat-file", "--batch"], { stdio: ["pipe", "pipe", "ignore"] });
  const room = Buffer.allocUnsafeSlow(GROUP + 5 * MAX);
  let at = 0, next = 0, header = "", body, blobs = new Map(), last = 0;
  const hand = () => { hashHeads(blobs); blobs = new Map(); at = 0; };
  child.stdout.on("data", chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      if (body !== undefined) {
        const take = Math.min(body.left, chunk.length - offset);
        if (body.keep) chunk.copy(room, body.from + body.size + 1 - body.left, offset, offset + take);
        body.left -= take; offset += take;
        if (body.left === 0) { if (body.keep) { blobs.set(body.revision, room.subarray(body.from, body.from + body.size)); at = body.from + body.size + 1; } body = undefined; }
        continue;
      }
      const end = chunk.indexOf(0x0a, offset);
      if (end === -1) { header += chunk.toString("latin1", offset); break; }
      const fields = (header + chunk.toString("latin1", offset, end)).split(" "); header = ""; offset = end + 1;
      const asked = next++;
      if (fields.length !== 3 || !/^[0-9a-f]+$/u.test(fields[0])) continue;
      const size = Number(fields[2]), change = asked >> 2, keep = fields[1] === "blob" && size <= MAX;
      if (keep && change !== last && at >= GROUP) hand();
      if (keep) last = change;
      body = { revision: flat[asked], size, keep, from: at, left: size + 1 };
    }
  });
  child.stdin.end(flat.map(r => `${r}\n`).join(""));
  await new Promise(done => child.on("close", done));
  hand();
}
globalThis.gc();
let buffers = 0;
const timer = setInterval(() => { buffers = Math.max(buffers, process.memoryUsage().arrayBuffers); }, 50);
const cpu = process.cpuUsage(), began = performance.now();
if (way === "main") hashHeads(await git.readGitBlobs(repo, questions.flat(), { maxBlobBytes: MAX }));
else if (way === "head") await git.readGitBlobGroups(repo, questions, hashHeads, { maxBlobBytes: MAX, groupBytes: GROUP });
else await arena();
const ms = performance.now() - began;
globalThis.gc();
const all = performance.now() - began, used = process.cpuUsage(cpu);
clearInterval(timer);
console.log(JSON.stringify({ way, files: Number(count), ms: Math.round(ms), msWithFree: Math.round(all), cpuMs: Math.round((used.user + used.system) / 1000), hashMs: Math.round(hashMs), groups, hashedMiB: Math.round(hashed / 1048576), peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024), arrayBuffersMiB: Math.round(buffers / 1048576) }));
