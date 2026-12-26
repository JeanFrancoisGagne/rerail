"use strict";
const path = require("node:path");
const log = process.env.JUMPS_LOG;
if (log && /daemon-entry\.js$/u.test(process.argv[1] ?? "")) {
  const fs = require("node:fs");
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
  let ticks = 0;
  const timer = setInterval(() => {
    const m = process.memoryUsage();
    write(`M\t${Date.now()}\t${m.rss}\t${m.heapTotal}\t${m.heapUsed}\t${m.external}\t${m.arrayBuffers}\t${process.pid}\n`);
    ticks += 1;
    if (ticks % 8 === 0 && binding !== null) {
      try { write(`N\t${Date.now()}\t${String(binding.nativeMemoryProfile()).replace(/\s*\n\s*/gu, " ")}\n`); } catch (error) { write(`E\t${Date.now()}\tnative profile: ${String(error).slice(0, 160)}\n`); }
    }
  }, 250);
  timer.unref();
  write(`P\t${Date.now()}\t${process.pid}\t${require("node:v8").getHeapStatistics().heap_size_limit}\n`);
}
