"use strict";
const path = require("node:path");
const log = process.env.JUMPS_LOG;
if (log && /daemon-entry\.js$/u.test(process.argv[1] ?? "")) {
  const fs = require("node:fs");
  const v8 = require("node:v8");
  const fd = fs.openSync(log, "a");
  const write = text => { try { fs.writeSync(fd, text); } catch { /* full disk: lose the line */ } };
  let binding = null;
  const originalDlopen = process.dlopen;
  process.dlopen = function measuredDlopen(module, filename, ...rest) {
    const result = originalDlopen.call(this, module, filename, ...rest);
    try {
      if (binding === null && typeof module.exports?.nativeMemoryProfile === "function") {
        binding = module.exports;
        write(`E\t${Date.now()}\tengine add-on ${path.basename(String(filename))}\n`);
      }
    } catch { /* not ours */ }
    return result;
  };
  let malloc = null;
  try { malloc = require(path.join(process.env.WT_ROOT, "malloc.node")); } catch (error) { write(`E\t${Date.now()}\tmalloc.node: ${String(error).slice(0, 160)}\n`); }
  write(`START\t${JSON.stringify({ node: process.version, v8: process.versions.v8, pid: process.pid, threads: process.env.RERAIL_THREADS ?? null })}\n`);
  let ticks = 0;
  const timer = setInterval(() => {
    const m = process.memoryUsage();
    write(`M\t${Date.now()}\t${m.rss}\t${m.heapTotal}\t${m.heapUsed}\t${m.external}\t${m.arrayBuffers}\t${process.pid}\n`);
    ticks += 1;
    if (ticks % 4 !== 0) return;
    const out = {};
    try { if (binding !== null) out.native = JSON.parse(String(binding.nativeMemoryProfile())); } catch (error) { out.nativeError = String(error).slice(0, 160); }
    try { if (malloc !== null) out.glibc = malloc(); } catch (error) { out.glibcError = String(error).slice(0, 160); }
    const h = v8.getHeapStatistics();
    out.v8 = { malloced: h.malloced_memory, peakMalloced: h.peak_malloced_memory, physical: h.total_physical_size, external: h.external_memory };
    write(`N\t${Date.now()}\t${JSON.stringify(out)}\n`);
  }, 250);
  timer.unref();
}
