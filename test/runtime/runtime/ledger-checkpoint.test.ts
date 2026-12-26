import { appendFile, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { RerailRuntime } from "../../../src/runtime/runtime.js";
import { sessionDirectory } from "../../../src/runtime/session-paths.js";
import { removeFolder } from "../../support/platform/remove-folder.js";

async function sessionWith(history: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rerail-reopen-")));
  onTestFinished(() => removeFolder(root));
  const session = { host: "claude-code" as const, sessionId: "long", cwd: root };
  const storageRoot = join(root, "sessions");
  const path = join(sessionDirectory(storageRoot, session.sessionId), "events.jsonl");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, history);
  const runtime = new RerailRuntime({
    workspaceRoot: root, storageRoot, databasePath: join(root, "rerail.sqlite"), autostart: false,
    createAuditor: () => ({
      openWorkspace: async () => undefined,
      acceptsPath: () => false,
      auditGeneratedEdits: async (_id, batch) => ({ revision: batch.revision, disposition: "continue", violations: [], failures: [] }),
      close: async () => undefined,
    }),
  });
  onTestFinished(() => runtime.dispose());
  return { session, path, runtime };
}

// Leading whitespace distinguishes the original lines from any JSON round trips after validation.
const event = (eventId: string) => `  ${JSON.stringify({ type: "event", eventId })}\n`;

it("parses only the ledger bytes added after an idle close", async () => {
  const ids = Array.from({ length: 1_000 }, (_, index) => `hook-${index}`);
  const { session, path, runtime } = await sessionWith(ids.map(event).join(""));
  await runtime.openSession(session);
  expect((await runtime.closeIdleSession(session.sessionId)).kind).toBe("suspended");
  const added = event("later");
  await appendFile(path, added);
  const parsed = vi.spyOn(JSON, "parse");
  onTestFinished(() => parsed.mockRestore());
  expect((await runtime.openSession(session)).processedEventIds).toEqual([...ids, "later"]);
  const lines = parsed.mock.calls.map(([text]) => text).filter(text => text.startsWith('  {"type":"event"'));
  expect(lines.reduce((sum, line) => sum + Buffer.byteLength(line), 0)).toBe(Buffer.byteLength(added) - 1);
});
