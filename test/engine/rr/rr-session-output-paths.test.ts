import { ChildProcess } from "node:child_process";
import { join, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { rrBudgets } from "../../../src/engine/rr/rr-budgets.js";
import { RrSession } from "../../../src/engine/rr/rr-session.js";

// The child answers only runs. Like the native worker, it can report an old finding if given its old output path.
function worker() {
  const child = new ChildProcess();
  const paths: string[] = [];
  const oldFindings = new Map<string, { path: string; message: string }>();
  child.send = (message: unknown) => {
    if (typeof message !== "object" || message === null || !("run" in message) || !("id" in message)) throw new Error("expected a run");
    const run = message.run;
    if (typeof run !== "object" || run === null || !("out" in run) || typeof run.out !== "string") throw new Error("expected an output path");
    paths.push(run.out);
    if ("root" in run && run.root === "bad") oldFindings.set(run.out, { path: "bad.py", message: "shout() is called here" });
    const finding = oldFindings.get(run.out);
    child.emit("message", { id: message.id, ok: true, value: { findings: finding === undefined ? [] : [finding], failures: [], files: 1 } });
    return true;
  };
  child.kill = () => child.emit("close", 0, null);
  return {
    paths,
    start: () => ({ child, directory: join("scratch", "worker"), removed: Promise.resolve() }),
    removeOutput: async (out: string) => {
      for (const path of oldFindings.keys()) {
        if (path === out || path.startsWith(out + sep)) oldFindings.delete(path);
      }
    },
  };
}

it("sends two output paths over repeated file-local checks across checkouts", async () => {
  const child = worker();
  const removals: string[] = [];
  const session = new RrSession(rrBudgets(), undefined, {
    start: child.start,
    removeOutput: async out => {
      removals.push(out);
      await child.removeOutput(out);
    },
  });
  try {
    for (let i = 0; i < 8; i++) {
      const answer = await session.run(`checkout-${i % 2}`, { policies: [], inputFiles: ["edit.py"] }, 1_000);
      expect(answer.status).toBe("completed");
    }
    expect(new Set(child.paths).size).toBe(2);
    const beforeForget = removals.length;
    session.forget("checkout-1");
    await setImmediate();
    expect(removals.slice(beforeForget)).toEqual([child.paths.at(-1)]);
  } finally {
    await session.close();
  }
});

it("checks while a folder removal is pending, then reuses only the slot whose removal succeeded", async () => {
  const child = worker();
  const held = Promise.withResolvers<void>();
  void held.promise.catch(() => {});
  const session = new RrSession(rrBudgets(), undefined, {
    start: child.start,
    removeOutput: out => child.paths[0]?.startsWith(out + sep) === true || child.paths[0] === out ? held.promise : child.removeOutput(out),
  });
  try {
    const run = (root: string) => session.run(root, { policies: [] }, 1_000);
    expect(await run("bad")).toMatchObject({ status: "completed", findings: [{ path: "bad.py", message: "shout() is called here" }] });
    session.forget("bad");
    expect(await Promise.race([run("clean"), setImmediate("still waiting")])).toMatchObject({ status: "completed", findings: [] });
    held.reject(new Error("folder is held"));
    await setImmediate();
    expect(await run("another")).toMatchObject({ status: "completed", findings: [] });
    session.forget("clean");
    await setImmediate();
    expect(await run("last")).toMatchObject({ status: "completed", findings: [] });
    expect(child.paths[3]).toBe(child.paths[1]);
  } finally {
    held.resolve();
    await session.close();
  }
});
