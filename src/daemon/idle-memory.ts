import { ServerResponse } from "node:http";
import { setFlagsFromString } from "node:v8";

// Leave V8 at full speed across back-to-back hooks, which normally arrive less than 150 ms apart.
const QUIET_MS = 150;

/** Both HTTP servers announce a request before handing it to the code that reads its body and runs the checks. */
export function idleMemory({
  options = [...process.execArgv, process.env.NODE_OPTIONS ?? ""].join(" "),
  after = setTimeout,
  setFlags = setFlagsFromString,
} = {}): (message: unknown) => void {
  const flags = options.replaceAll("_", "-");
  if (flags.includes("memory-saver-mode") || flags.includes("freeze-flags-after-init")) return () => {};

  let saving = false;
  let pending = 0;
  let timer: NodeJS.Timeout | undefined;
  function save(next: boolean): void {
    if (next === saving) return;
    try {
      setFlags(next ? "--memory-saver-mode" : "--no-memory-saver-mode");
      saving = next;
    } catch {
      // A Node version that refuses the option can still serve requests.
    }
  }
  function answered(): void {
    if (--pending === 0) timer = after(() => save(true), QUIET_MS).unref();
  }
  return message => {
    if (typeof message !== "object" || message === null || !("response" in message)) return;
    if (!(message.response instanceof ServerResponse)) return;
    save(false);
    clearTimeout(timer);
    pending++;
    // The dashboard keeps its change stream open for the life of the page, even when nothing changes.
    if (isChangeStream(message.response)) answered();
    else message.response.once("close", answered);
  };
}

function isChangeStream({ req }: ServerResponse): boolean {
  return req.method === "GET" && req.url?.split("?", 1)[0] === "/api/changes";
}
