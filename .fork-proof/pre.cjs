"use strict";
const path = require("node:path");
const log = process.env.JUMPS_LOG;
if (log && /daemon-entry\.js$/u.test(process.argv[1] ?? "")) {
  const fs = require("node:fs");
  const fd = fs.openSync(log, "a");
  const write = text => { try { fs.writeSync(fd, text); } catch { /* full disk: lose the line */ } };
  const entry = require("node:url").pathToFileURL(fs.realpathSync(process.argv[1])).href;
  globalThis.__measureWalk = (kind, run) => {
    const begin = Date.now();
    const started = performance.now();
    const work = run();
    write(`B\t${begin}\t${process.pid}\t${kind}\n`);
    work.then(() => write(`W\t${begin}\t${(performance.now() - started).toFixed(3)}\t${process.pid}\t${kind}\n`),
      () => write(`E\t${begin}\t${kind} rejected\t${process.pid}\n`));
    return work;
  };
  require("node:module").registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== entry) return loaded;
      let code = Buffer.from(loaded.source).toString("utf8");
      for (const [kind, call] of [
        ["command", /this\.#awaitDiscovery\([\w$]+, "edit", "command"\)/gu],
        ["stop", /this\.#walksWithin\([\w$]+\)/gu],
        ["promise", /\b[\w$]+\.awaitWalks\(\)/gu],
      ]) {
        const hits = code.match(call) ?? [];
        if (hits.length !== 1) throw new Error(`expected one ${kind} walk call, got ${hits.length}`);
        code = code.replace(call, `globalThis.__measureWalk("${kind}", () => $&)`);
      }
      return { ...loaded, source: code };
    },
  });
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
  const v8 = require('node:v8');
  const malloc = require(path.join(process.env.WT_ROOT, 'malloc.node'));
  v8.setFlagsFromString('--trace-gc --trace-memory-reducer');
  let pending = 0;
  require('node:diagnostics_channel').subscribe('http.server.request.start', ({response}) => {
    write(`REQ\t${Date.now()}\t${++pending}\n`);
    response.once('close', () => write(`END\t${Date.now()}\t${--pending}\n`));
  });
  const originalFlags = v8.setFlagsFromString;
  v8.setFlagsFromString = function (flags) {
    const result = originalFlags(flags);
    if (flags.includes('memory-saver-mode')) write(`FLAG\t${Date.now()}\t${flags}\t${pending}\n`);
    return result;
  };
  require('node:module').syncBuiltinESMExports();
  write(`START\t${JSON.stringify({ node: process.version, v8: process.versions.v8, origin: performance.timeOrigin, pid: process.pid, nice: require('node:os').getPriority() })}\n`);
  function spaces() {
    const m = process.memoryUsage();
    const h = v8.getHeapStatistics();
    const heaps = Object.fromEntries(v8.getHeapSpaceStatistics().map(s =>
      [s.space_name, [s.space_used_size, s.space_size, s.physical_space_size]]));
    write(`HEAPS\t${JSON.stringify({ at: Date.now(), ...m, heaps, malloc: malloc(), v8Malloc: h.malloced_memory, physical: h.total_physical_size })}\n`);
  }
  spaces();
  setInterval(spaces, 10000).unref();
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
