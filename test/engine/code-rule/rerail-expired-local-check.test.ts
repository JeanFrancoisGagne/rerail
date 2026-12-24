import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AuditAttributed, AuditInput, AuditRecorder, AuditResult } from "../../../src/engine/audit/audit.js";
import type { RuleSteerDelivery, SteerMetadata } from "../../../src/engine/code-rule/code-rule.js";
import { claimantSteer } from "../../../src/engine/code-rule/edit-findings/steer-publication.js";
import type { CodeRuleDslCatalog, RerailRuleEntry } from "../../../src/engine/code-rule/code-rule-dsl-catalog.js";
import { bundledCodeRuleDslDirectory } from "../../../src/engine/code-rule/code-rule-compile.js";
import { NativeCodeRuleEnforcer } from "../../../src/engine/code-rule/code-rule-enforcer.js";
import { testCodeRuleCatalog } from "../../support/repository-rules.js";
import { removeFolder } from "../../support/platform/remove-folder.js";
import { droppedSteers } from "../../support/steers.js";

/**
 * The checkout's only file-local worker: each run it is given waits until the case lets it end, then finds each line
 * that starts with `assert` in each file it was given, as the file is on disk.
 */
const worker = vi.hoisted(() => ({ gate: Promise.withResolvers<void>(), runs: [] as (readonly string[])[] }));

// The pool every session's file-local checks share, with that one worker, and a queue wait of 0 ms in place of the
// machine's: a check asked while the worker runs waits past its deadline at once.
vi.mock("../../../src/engine/rr/rr-local-pool.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/engine/rr/rr-local-pool.js")>();
  const { PoolMemory } = await import("../../../src/engine/rr/rr-run-slots.js");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const asserts = (root: string, path: string) => {
    let startByte = 0;
    return readFileSync(join(root, path), "utf8").split(/(?<=\n)/u).flatMap((line, startLine) => {
      const at = startByte;
      startByte += Buffer.byteLength(line);
      const endColumn = line.trimEnd().length;
      if (!line.startsWith("assert")) return [];
      return [{
        policy: "no-assert", clause: "Assert", code: "assert", message: "avoid assert", path, line: startLine + 1,
        span: { startByte: at, endByte: at + endColumn, startLine, startColumn: 0, endLine: startLine, endColumn }, tag: null, parameters: {}, fix: null,
      }];
    });
  };
  const session = {
    lost: undefined,
    forget: () => undefined,
    close: async () => undefined,
    async run(root: string, run: { readonly inputFiles?: readonly string[] }) {
      worker.runs.push(run.inputFiles ?? []);
      await worker.gate.promise;
      const findings = (run.inputFiles ?? []).flatMap(path => asserts(root, path));
      return { status: "completed" as const, files: findings.length, wallMs: 1, peakRssBytes: 1024, failures: [], findings };
    },
  };
  return { ...actual, LOCAL_POOL: new actual.RrLocalPool(() => session, new PoolMemory(), () => 1, () => 0) };
});

const roots: string[] = [];
afterEach(async () => {
  worker.gate = Promise.withResolvers<void>();
  worker.runs.length = 0;
  while (roots.length > 0) await removeFolder(roots.pop()!);
});

/** Who a write's change is attributed to, and why its text could not be read after it, where it could not. */
interface WriteBatch {
  readonly mode?: "log";
  readonly attributed?: AuditAttributed;
  readonly readError?: string;
}

/**
 * An enforcer of session `sessionId` in ai-output scope over a new checkout, or another session's at `at`, whose one
 * `.rerail` rule is file-local, its audits and steers recorded, and its writes of a file: each puts `generatedText` on
 * disk, then reports the edit.
 */
async function rerailEnforcer(sessionId: string, delivery: Omit<RuleSteerDelivery, "requestSteer"> = {}, at?: string) {
  const root = at ?? await realpath(await mkdtemp(join(tmpdir(), "rerail-expired-local-")));
  if (at === undefined) roots.push(root);
  const capabilitiesPath = join(root, "capabilities.json");
  await writeFile(capabilitiesPath, await readFile(join(bundledCodeRuleDslDirectory(), "capabilities.json")));
  const json = testCodeRuleCatalog([], capabilitiesPath);
  const rule: RerailRuleEntry = {
    id: "no-assert", fileLocal: true, placement: [{ folder: "", mode: "steer" }], files: [], config: null,
    documents: [{ path: join(root, "no-assert.rerail"), scope: { include: ["**/*.py"], exclude: [], text: [] }, language: "python" }],
    provenance: { ruleId: "no-assert", revision: 1, payloadHash: "hash", source: { kind: "pack", id: "rr", packId: "rr" }, repositoryKey: "repository", checkoutPath: root, placement: [] },
  };
  const catalog: CodeRuleDslCatalog = {
    get status() { return json.status; },
    snapshot: () => ({ ...json.snapshot(), rerailRules: [rule] }),
    provenance: () => json.provenance(),
    quarantined: () => json.quarantined(),
    refresh: () => json.refresh(),
  };
  const audits: (AuditInput & { result?: AuditResult })[] = [];
  const recorder: AuditRecorder = {
    start: input => String(audits.push({ ...input })),
    finish: (auditId, result) => { audits[Number(auditId) - 1]!.result = result; },
    progress: () => undefined,
    interrupt: () => undefined,
  };
  const steers: (SteerMetadata | undefined)[] = [];
  const enforcer = new NativeCodeRuleEnforcer(catalog, {
    workspaceRoot: root, audits: recorder, scope: "ai-output", mode: "steer",
    steerDelivery: { ...delivery, requestSteer: async (_sessionId, _delivery, _content, metadata) => { steers.push(metadata); } },
  });
  await enforcer.openWorkspace(sessionId);
  const write = async (path: string, revision: number, generatedText: string, previousText = "", batch: WriteBatch = {}) => {
    await writeFile(join(root, path), generatedText);
    const edit = batch.readError === undefined ? { generatedText } : { readError: batch.readError };
    await enforcer.auditGeneratedEdits(sessionId, {
      revision, checkpoints: ["edit"], edits: [{ path, language: "python", previousText, ...edit }],
      ...(batch.mode === undefined ? {} : { mode: batch.mode }),
      ...(batch.attributed === undefined ? {} : { attributed: batch.attributed }),
    });
  };
  return { root, enforcer, audits, steers, write };
}

it("steers a .rerail finding of an edit whose file-local check outwaited the busy worker, with no other write of the file", async () => {
  const { enforcer, audits, steers, write } = await rerailEnforcer("expired-local");
  try {
    // b.py's check takes the worker; a.py's waits behind it past its deadline and its audit ends with that gap.
    await write("b.py", 1, "assert x\n");
    await write("a.py", 2, "assert x\n");
    await vi.waitFor(() => expect(audits.map(audit => [audit.paths, audit.result?.status])).toEqual([[["b.py"], undefined], [["a.py"], "completed"]]));
    worker.gate.resolve();
    await vi.waitFor(() => expect(steers.map(steer => [steer?.revision, steer?.scope, steer?.ruleIds])).toEqual([[1, ["b.py"], ["no-assert"]], [2, ["a.py"], ["no-assert"]]]));
    expect(worker.runs).toEqual([["b.py"], ["a.py"]]);
  } finally {
    worker.gate.resolve();
    await enforcer.close();
  }
});

// The agent's write of a.py steers; another agent's session writes the file, and the runtime drops that steer. Each
// event reads the rules before its own check. At the agent's next write of a.py that reading checks nothing: the write's
// own check reports the line and steers at its revision. A write whose text could not be read back runs no check, and a
// change no agent made is the repository's to check, so either leaves the dropped steer to that reading, which checks
// the line again and steers it at the file's revision then.
it.each([
  { write: "the agent's write", batch: {}, runs: 2 },
  { write: "the agent's write it could not read back", batch: { readError: "a.py is locked" }, runs: 2 },
  { write: "a change no agent made", batch: { attributed: { attribution: "unattributed" } }, runs: 3 },
  { write: "a log check without attribution", batch: { mode: "log" }, runs: 3 },
] as const)("checks a.py once per check owed at $write after its steer was dropped", async ({ batch, runs }) => {
  worker.gate.resolve();
  const drops = droppedSteers();
  const { enforcer, steers, write } = await rerailEnforcer("written-again", drops);
  try {
    await write("a.py", 1, "assert x\n");
    await vi.waitFor(() => expect(steers).toHaveLength(1));
    // The runtime advances the file's revision before the next batch reads the rules.
    const revision = 3;
    drops.drop(steers[0], revision);
    await write("a.py", revision, "assert x\ny = 2\n", "assert x\n", batch);
    const checked = Array.from({ length: runs }, () => ["a.py"]);
    await vi.waitFor(() => expect([steers.map(steer => steer?.revision), worker.runs]).toEqual([[1, 3], checked]));
  } finally {
    await enforcer.close();
  }
});

type TieScene = Awaited<ReturnType<typeof rerailEnforcer>> & { readonly drops: ReturnType<typeof droppedSteers> };
/** What became of a steer the session's runtime held: none was sent, the agent heard it, or a newer revision dropped it. */
type Fate = "none" | "heard" | "dropped";

/** Waits for the checks the enforcer started, and the steers they send. */
async function settled({ enforcer }: TieScene): Promise<void> {
  await enforcer.settleGeneratedEdits();
  await enforcer.settleUnwaitedChecks();
}

/** The text before the tie: the session's own `assert x` below `x = 1`, unless `earlier` is none, its steer dropped by the tie's revision where `earlier` says. */
async function writeEarlier(scene: TieScene, earlier: Fate): Promise<string> {
  const before = earlier === "none" ? "x = 1\n" : "x = 1\nassert x\n";
  if (earlier !== "none") await scene.write("a.py", 1, before, "x = 1\n");
  await settled(scene);
  if (earlier === "dropped") scene.drops.drop(scene.steers[0], 2);
  return before;
}

/** The steers revision 3 drops before the agent hears them: the one said again at revision 2, and the tie's as this session's runtime holds it. */
function droppedAt3(scene: TieScene, again: Fate, tie: Fate | "not steered"): (SteerMetadata | undefined)[] {
  const tied = { revision: 2, scope: ["a.py"], lane: "rr-local:tied" };
  return [...again === "dropped" ? [scene.steers[1]] : [], ...tie === "dropped" ? [tied] : []];
}

/** How revision 3 comes: the session's next write, or another program's `import os` above, found at an event or the turn's end. */
const REVISION_3 = {
  "write": { other: false, end: (scene: TieScene, tied: string) => scene.write("a.py", 3, `${tied}assert y\n`, tied) },
  "event": { other: true, end: (scene: TieScene) => scene.enforcer.refreshCodeRules() },
  "turn end": { other: true, end: (scene: TieScene) => void scene.enforcer.turnEnded() },
} as const;

// The session's own `assert x` steered at revision 1, unless it wrote none. Another session's evaluator then checked a
// tie, `assert t` below it, that this session took as its own at revision 2: that check's steer reached this session in
// the file-local lane, its drops kept under a name of their own, "rr-local:tied". The tie's revision drops the session's
// own steer if the agent had not heard it, and the adoption's own reading of the rules says `assert x` again at
// revision 2 (`again`). Revision 3 then drops each steer still waiting, or the agent heard it, or the tie's check has not
// steered it yet. Each line the agent has not heard is said once, and none it heard is said again.
it.each([
  { earlier: "none", again: "none", tie: "dropped", end: "write", steered: [[3, [1, 2]]] },
  { earlier: "none", again: "none", tie: "not steered", end: "write", steered: [[3, [1, 2]]] },
  { earlier: "none", again: "none", tie: "dropped", end: "event", steered: [[3, [2]]] },
  { earlier: "none", again: "none", tie: "heard", end: "turn end", steered: [] },
  { earlier: "heard", again: "none", tie: "dropped", end: "turn end", steered: [[1, [1]], [3, [3]]] },
  { earlier: "dropped", again: "heard", tie: "dropped", end: "write", steered: [[1, [1]], [2, [1]], [3, [2, 3]]] },
  { earlier: "dropped", again: "heard", tie: "heard", end: "write", steered: [[1, [1]], [2, [1]], [3, [3]]] },
  { earlier: "dropped", again: "heard", tie: "dropped", end: "event", steered: [[1, [1]], [2, [1]], [3, [3]]] },
  { earlier: "dropped", again: "dropped", tie: "heard", end: "turn end", steered: [[1, [1]], [2, [1]], [3, [2]]] },
  { earlier: "dropped", again: "dropped", tie: "dropped", end: "event", steered: [[1, [1]], [2, [1]], [3, [2, 3]]] },
  { earlier: "dropped", again: "dropped", tie: "dropped", end: "write", steered: [[1, [1]], [2, [1]], [3, [1, 2, 3]]] },
  { earlier: "dropped", again: "dropped", tie: "heard", end: "write", steered: [[1, [1]], [2, [1]], [3, [1, 3]]] },
] as const)("says each line once at the $end after a tie: the earlier steer $earlier, said again $again, the tie's $tie", async ({ earlier, again, tie, end, steered }) => {
  worker.gate.resolve();
  const drops = droppedSteers();
  const scene: TieScene = { ...await rerailEnforcer("tied", drops), drops };
  try {
    const before = await writeEarlier(scene, earlier);
    const tied = `${before}assert t\n`;
    await writeFile(join(scene.root, "a.py"), tied);
    await scene.enforcer.adoptEdits("tied", { revision: 2, edits: [{ path: "a.py", language: "python", previousText: before, generatedText: tied }] });
    if (tie !== "not steered") scene.enforcer.tieSteered("rr-local", 2, ["a.py"]);
    await settled(scene);
    if (REVISION_3[end].other) await writeFile(join(scene.root, "a.py"), `import os\n${tied}`);
    drops.move("a.py", 3);
    for (const steer of droppedAt3(scene, again, tie)) drops.drop(steer, 3);
    await REVISION_3[end].end(scene, tied);
    await settled(scene);
    expect(scene.steers.map(steer => [steer?.revision, steer?.generatedEdit?.violations.map(item => item.span?.startLine)])).toEqual(steered);
  } finally {
    await scene.enforcer.close();
  }
});

/** How the file moves past the tie this session took at revision 2 before that tie's steer reaches it, if it does. */
const PAST_THE_TIE = {
  "another program's change": async (scene: TieScene, tied: string) => {
    await writeFile(join(scene.root, "a.py"), `import os\n${tied}`);
    scene.drops.move("a.py", 3);
  },
  "nothing": async (scene: TieScene) => scene.drops.move("a.py", 2),
};

// Another session's evaluator checks a tie, `assert t` below the session's text, that this session took as its own at
// revision 2, its drops kept under "rr-local:tied". Before that check's steer reaches the session, another program's
// `import os` above takes the file to revision 3, and the session refuses the late steer. The next event or turn's end
// says `assert t` once, where the file holds it; a tie still at its revision is left to its own steer. A newer tie in
// place of that program's change is the case after this one.
it.each([
  { next: "another program's change", end: "event", steered: [[3, [2]]] },
  { next: "another program's change", end: "turn end", steered: [[3, [2]]] },
  { next: "nothing", end: "event", steered: [] },
] as const)("says a tie's line the session refused once at the $end after $next", async ({ next, end, steered }) => {
  worker.gate.resolve();
  const drops = droppedSteers();
  const scene: TieScene = { ...await rerailEnforcer("refused", drops), drops };
  try {
    const tied = "x = 1\nassert t\n";
    await writeFile(join(scene.root, "a.py"), tied);
    await scene.enforcer.adoptEdits("refused", { revision: 2, edits: [{ path: "a.py", language: "python", previousText: "x = 1\n", generatedText: tied }] });
    await settled(scene);
    await PAST_THE_TIE[next](scene, tied);
    await REVISION_3[end].end(scene);
    await settled(scene);
    expect(scene.steers.map(steer => [steer?.revision, steer?.generatedEdit?.violations.map(item => item.span?.startLine)])).toEqual(steered);
  } finally {
    await scene.enforcer.close();
  }
});

// A tie's `assert t` is handed to this session again: the first handing's check threw (once or twice), so its steer
// never came, or that steer came and dropped as the change was handed again (a walk put it back). The session takes the
// change at each handing, the last one's steer comes, and the next event says nothing: that steer carries the line.
it.each([
  { first: "check threw", handings: 2 },
  { first: "check threw", handings: 3 },
  { first: "steer dropped", handings: 2 },
] as const)("owes a tie handed $handings times once, its first handing's $first", async ({ first, handings }) => {
  worker.gate.resolve();
  const drops = droppedSteers();
  const scene: TieScene = { ...await rerailEnforcer("again", drops), drops };
  try {
    const tied = "x = 1\nassert t\n";
    const handed = async (revision: number) =>
      await scene.enforcer.adoptEdits("again", { revision, edits: [{ path: "a.py", language: "python", previousText: "x = 1\n", generatedText: tied }] });
    await writeFile(join(scene.root, "a.py"), tied);
    const last = 1 + handings;
    for (let revision = 2; revision < last; revision += 1) {
      await handed(revision);
      if (first === "steer dropped") scene.enforcer.tieSteered("rr-local", revision, ["a.py"]);
    }
    if (first === "steer dropped") drops.drop({ revision: 2, scope: ["a.py"], lane: "rr-local:tied" }, last);
    else drops.move("a.py", last);
    await handed(last);
    scene.enforcer.tieSteered("rr-local", last, ["a.py"]);
    await settled(scene);
    await scene.enforcer.refreshCodeRules();
    await settled(scene);
    expect(scene.steers).toEqual([]);
  } finally {
    await scene.enforcer.close();
  }
});

// Sessions A and B both claim two changes of a.py, each a tie A checks at A's revision and B takes as its own at the
// next: `assert t`, then `assert u`. A's steer of the first drops unheard as the second comes, and so does B's, so A's
// check of the second says both lines. B hears of it, as the runtime hands it on (`claimantSteer`), only what the second
// tie wrote, and its own next event says `assert t` once.
it("says a newer tie's line once and the older one's once to the other claimant when the checker still owed the older", async () => {
  worker.gate.resolve();
  const drops = { a: droppedSteers(), b: droppedSteers() };
  const a: TieScene = { ...await rerailEnforcer("a", drops.a), drops: drops.a };
  const b: TieScene = { ...await rerailEnforcer("b", drops.b, a.root), drops: drops.b };
  const toB: SteerMetadata[] = [];
  // B took each tie one revision after A checked it; nothing else moved B's file in between.
  const handOn = (metadata: SteerMetadata | undefined) => {
    const heard = claimantSteer("", metadata!);
    if (heard === undefined) return;
    b.enforcer.tieSteered("rr-local", metadata!.revision + 1, metadata!.scope);
    toB.push({ ...heard.metadata, revision: metadata!.revision + 1 });
  };
  const attributed = { attribution: "tie", claimants: [{ sessionId: "a" }, { sessionId: "b" }] } as const;
  const lines = (steers: readonly (SteerMetadata | undefined)[]) => steers.map(steer => [steer?.revision, steer?.generatedEdit?.violations.map(item => item.span?.startLine)]);
  try {
    const first = "x = 1\nassert t\n";
    await a.write("a.py", 1, first, "x = 1\n", { attributed });
    await b.enforcer.adoptEdits("b", { revision: 2, edits: [{ path: "a.py", language: "python", previousText: "x = 1\n", generatedText: first }] });
    await settled(a);
    handOn(a.steers[0]);
    drops.a.drop(a.steers[0], 2);
    drops.b.drop({ revision: 2, scope: ["a.py"], lane: "rr-local:tied" }, 3);
    const second = `${first}assert u\n`;
    await a.write("a.py", 2, second, first, { attributed });
    await b.enforcer.adoptEdits("b", { revision: 3, edits: [{ path: "a.py", language: "python", previousText: first, generatedText: second }] });
    await settled(a);
    handOn(a.steers[1]);
    b.enforcer.refreshCodeRules();
    await settled(b);
    expect({ ownOfA: lines(a.steers), toB: lines(toB), ownOfB: lines(b.steers) })
      .toEqual({ ownOfA: [[1, [1]], [2, [1, 2]]], toB: [[2, [1]], [3, [2]]], ownOfB: [[3, [1]]] });
  } finally {
    await a.enforcer.close();
    await b.enforcer.close();
  }
});
