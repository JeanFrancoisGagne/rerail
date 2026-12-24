import { describe, expect, test } from "vitest";
import { join } from "node:path";
import { createClaudeEventHandler } from "../src/hosts/claude/index.js";
import { createCodexEventHandler } from "../src/hosts/codex/index.js";
import { RerailRuntime } from "../src/runtime/index.js";
import { sessionDatabaseQuery, temporaryDirectories, testEmbedder } from "../test/support/hook-events.js";

const temporaryDirectory = temporaryDirectories("rerail-adapter-parity-");

function testRuntime(root: string): RerailRuntime {
  return new RerailRuntime({
    storageRoot: join(root, "sessions"),
    databasePath: join(root, "rerail.sqlite"),
    workspaceRoot: root,
    embedder: testEmbedder,
  });
}

/** The text of each prompt the database keeps for session `sessionId`, sorted: a hook host's ledger keeps no sample's text. */
function promptTexts(root: string, sessionId: string): string[] {
  const sql = `SELECT json_extract(payload_json, '$.text') AS text FROM events WHERE session_id = '${sessionId}' AND kind = 'user-prompt'`;
  return sessionDatabaseQuery<{ text: string }>(root, sql).map(row => row.text).sort();
}

describe("event adapter parity", () => {
  test("Claude and Codex drive the same runtime interface", async () => {
    const root = await temporaryDirectory();
    const runtime = testRuntime(root);
    const claude = createClaudeEventHandler(runtime);
    const codex = createCodexEventHandler(runtime);
    try {
      await claude({ hook_event_name: "SessionStart", session_id: "claude", cwd: root });
      await codex({ hook_event_name: "SessionStart", session_id: "codex", cwd: root, source: "startup" });
      await Promise.all(Array.from({ length: 48 }, async (_, index) => {
        await claude({
          hook_event_name: "UserPromptSubmit",
          session_id: "claude",
          cwd: root,
          prompt_id: String(index),
          prompt: `claude-${index}`,
        });
        await codex({
          hook_event_name: "UserPromptSubmit",
          session_id: "codex",
          cwd: root,
          turn_id: String(index),
          prompt: `codex-${index}`,
        });
      }));
    } finally {
      await runtime.dispose();
    }
    expect(promptTexts(root, "claude")).toEqual(Array.from({ length: 48 }, (_, index) => `claude-${index}`).sort());
    expect(promptTexts(root, "codex")).toEqual(Array.from({ length: 48 }, (_, index) => `codex-${index}`).sort());
  });
});
