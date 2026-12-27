import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { idleMemory } from "../../src/daemon/idle-memory.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
});

function request(url = "/event"): { response: ServerResponse } {
  const req = new IncomingMessage(new Socket());
  req.method = url === "/event" ? "POST" : "GET";
  req.url = url;
  return { response: new ServerResponse(req) };
}

it("saves memory only between requests, after the last answer has been quiet", () => {
  const setFlags = vi.fn();
  const start = idleMemory({ options: "", after: setTimeout, setFlags });
  start(request("/api/changes?repository=one"));
  vi.advanceTimersByTime(100);
  const first = request(), second = request();
  start(first);
  start(second);
  first.response.emit("close");
  vi.advanceTimersByTime(150);
  expect(setFlags.mock.calls).toEqual([]);
  second.response.emit("close");
  vi.advanceTimersByTime(149);
  expect(setFlags.mock.calls).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(setFlags.mock.calls).toEqual([["--memory-saver-mode"]]);
  start(request());
  expect(setFlags.mock.calls).toEqual([["--memory-saver-mode"], ["--no-memory-saver-mode"]]);
});

it.each([
  { choice: "tolerates a refusal", options: "--max-old-space-size=512", requests: [["--memory-saver-mode"]] },
  { choice: "keeps an explicit opt-out", options: "--no_memory_saver_mode", requests: [] },
  { choice: "leaves frozen flags alone", options: "--freeze-flags-after-init", requests: [] },
])("the daemon $choice", ({ options, requests }) => {
  const setFlags = vi.fn(() => { throw new Error("unsupported option"); });
  const event = request();
  idleMemory({ options, setFlags })(event);
  event.response.emit("close");
  vi.advanceTimersByTime(150);
  expect(setFlags.mock.calls).toEqual(requests);
});
