import { expect, it, vi } from "vitest";

// Observe the request without changing V8 for the test process. Stop before the entry wraps its streams or starts Git.
const setFlags = vi.hoisted(() => vi.fn(() => { throw new Error("unsupported option"); }));
vi.mock("node:v8", async original => ({ ...await original<typeof import("node:v8")>(), setFlagsFromString: setFlags }));
vi.mock("../../../src/cli/daemon-log.js", () => ({ stampLines() { throw new Error("reached daemon logging"); } }));

it.each([
  { choice: "asks V8 to save memory even if V8 refuses", args: ["--max-old-space-size=512"], requests: [["--memory-saver-mode"]] },
  { choice: "keeps an explicit opt-out", args: ["--no_memory_saver_mode"], requests: [] },
  { choice: "leaves frozen flags alone", args: ["--freeze-flags-after-init"], requests: [] },
])("the daemon $choice", async ({ args, requests }) => {
  vi.resetModules();
  setFlags.mockClear();
  const previous = process.execArgv;
  process.execArgv = args;
  try {
    await expect(import("../../../src/cli/daemon-entry.js")).rejects.toThrow("reached daemon logging");
    expect(setFlags.mock.calls).toEqual(requests);
  } finally {
    process.execArgv = previous;
  }
});
