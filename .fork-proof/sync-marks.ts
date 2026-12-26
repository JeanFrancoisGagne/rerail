// Measurement only: with SYNC_LOG set, writes a line to that file as each case begins and ends, so the shim's sync
// lines between them count for that case. Hooks of a setup file run first before a case and last after it.
import { appendFileSync } from "node:fs";
import { afterEach, beforeEach } from "vitest";

interface Named {
  readonly name: string;
  readonly suite?: Named;
  readonly file?: { readonly name: string };
}

function names(task: Named): string {
  const parts: string[] = [];
  // The outermost suite is the file's own, named by its path: left out.
  for (let at: Named | undefined = task; at?.suite !== undefined; at = at.suite) parts.unshift(at.name);
  return parts.join(" > ");
}

const log = process.env.SYNC_LOG;
if (log !== undefined && log !== "") {
  const mark = (kind: string, task: Named): void => appendFileSync(log, `${kind}\t${task.file?.name ?? ""}\t${names(task)}\n`);
  beforeEach(context => mark("B", context.task as unknown as Named));
  afterEach(context => mark("E", context.task as unknown as Named));
}
