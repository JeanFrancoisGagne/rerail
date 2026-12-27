import { channel } from "node:diagnostics_channel";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { expect, it, vi } from "vitest";

// Observe the request without changing V8 for the test process. Stop before the entry wraps its streams or starts Git.
const setFlags = vi.hoisted(() => vi.fn());
vi.mock("node:v8", async original => ({ ...await original<typeof import("node:v8")>(), setFlagsFromString: setFlags }));
vi.mock("../../../src/cli/daemon-log.js", () => ({ stampLines() { throw new Error("reached daemon logging"); } }));

it("saves memory only between requests, after the last answer has been quiet", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await expect(import("../../../src/cli/daemon-entry.js")).rejects.toThrow("reached daemon logging");
    const start = channel("http.server.request.start");
    const response = new ServerResponse(new IncomingMessage(new Socket()));
    start.publish({ response });
    vi.advanceTimersByTime(500);
    expect(setFlags.mock.calls).toEqual([]);
    response.emit("close");
    vi.advanceTimersByTime(500);
    expect(setFlags.mock.calls).toEqual([["--memory-saver-mode"]]);
    start.publish({ response });
    expect(setFlags.mock.calls).toEqual([["--memory-saver-mode"], ["--no-memory-saver-mode"]]);
  } finally {
    vi.useRealTimers();
  }
});
