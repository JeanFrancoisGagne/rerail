"use strict";
if (process.argv.some(arg => arg.includes("daemon-entry")) && process.env.RRO_DIR) {
  const fs = require("node:fs");
  const { join } = require("node:path");
  const { pathToFileURL } = require("node:url");
  const inspector = require("node:inspector");
  const { monitorEventLoopDelay } = require("node:perf_hooks");
  const dir = process.env.RRO_DIR;
  const counting = process.env.RRO_COUNT === "1";
  const since = performance.now();
  const at = () => Math.round(performance.now() - since);
  const sessions = new Map();
  const perSession = root => {
    let s = sessions.get(root);
    if (s === undefined) {
      s = { takes: 0, takesInCommand: 0, sources: 0, missing: 0, asked: 0, askedInCommand: 0, rejected: 0, accepted: 0,
        same: 0, changed: 0, gone: 0, readError: 0, none: 0, ownerAccept: 0, ownerReal: 0, left: 0, views: 0, paths: new Map() };
      sessions.set(root, s);
    }
    return s;
  };
  const walks = new WeakMap();
  const pending = new Map();
  const pendingPaths = new Map();
  const takes = [];
  const rro = { errors: [], cur: undefined, inAccept: undefined, inReal: undefined, owners: 0, marked: false };
  globalThis.__rro = rro;
  rro.take = (discovery, walk, scan, previous, start) => {
    if (!rro.marked) return;
    const s = perSession(discovery.root);
    const command = discovery.toolCalls.commandSince(walk.callsEnded) !== undefined;
    const rec = { t: at(), s, root: discovery.root, n: scan.sources.size, prev: previous.size, command, missing: 0, asked: 0 };
    s.takes += 1;
    if (command) s.takesInCommand += 1;
    s.sources += scan.sources.size;
    takes.push(rec);
    walks.set(walk, rec);
  };
  rro.missing = (walk, after) => {
    const rec = walks.get(walk);
    rro.cur = undefined;
    if (rec === undefined || after.text !== undefined || after.digest === undefined || after.readError !== undefined) return;
    if (walk.previous.get(after.path)?.digest === after.digest) return;
    rec.missing += 1;
    rec.s.missing += 1;
    rro.cur = rec;
  };
  rro.reread = (discovery, after) => {
    const rec = rro.cur;
    rro.cur = undefined;
    if (rec === undefined) return;
    rec.asked += 1;
    rec.s.asked += 1;
    if (rec.command) rec.s.askedInCommand += 1;
    rec.s.paths.set(after.path, (rec.s.paths.get(after.path) ?? 0) + 1);
    rro.inAccept = rec;
    pending.set(after, rec);
    pendingPaths.set(after.path, rec);
  };
  rro.located = location => {
    const rec = rro.inAccept;
    rro.inAccept = undefined;
    if (rec === undefined) return;
    if (location === undefined) rec.s.rejected += 1;
    else rec.s.accepted += 1;
  };
  rro.owner = () => {
    rro.owners += 1;
    if (rro.inAccept !== undefined) rro.inAccept.s.ownerAccept += 1;
    else if (rro.inReal !== undefined) rro.inReal.s.ownerReal += 1;
  };
  rro.realStart = location => { rro.inReal = pendingPaths.get(location.path); };
  rro.realEnd = () => { rro.inReal = undefined; };
  rro.outcome = (after, read) => {
    const rec = pending.get(after);
    if (rec === undefined) return;
    pending.delete(after);
    pendingPaths.delete(after.path);
    const s = rec.s;
    if (read === undefined) s.none += 1;
    else if (read.deleted === true) s.gone += 1;
    else if (read.readError !== undefined) s.readError += 1;
    else if (read.digest === after.digest) s.same += 1;
    else s.changed += 1;
  };
  rro.left = root => { if (rro.marked) perSession(root).left += 1; };
  rro.views = (root, size) => { if (rro.marked) perSession(root).views += size; };

  const session = new inspector.Session();
  session.connect();
  const tally = { open: 0, realpath: 0, realpathSync: 0, existsSync: 0, lstat: 0, lstatSync: 0 };
  rro.tally = tally;
  if (counting) {
    const mover = process.env.RRO_MOVER ?? "\0";
    const wrap = (holder, name, key) => {
      const real = holder[name];
      const counted = function (...args) {
        if (rro.marked && String(args[0]).startsWith(mover)) tally[key] += 1;
        return real.apply(this, args);
      };
      holder[name] = Object.assign(counted, real);
    };
    wrap(fs.promises, "open", "open");
    wrap(fs.promises, "realpath", "realpath");
    wrap(fs.promises, "lstat", "lstat");
    wrap(fs, "existsSync", "existsSync");
    wrap(fs, "lstatSync", "lstatSync");
    wrap(fs, "realpathSync", "realpathSync");
    wrap(fs.realpathSync, "native", "realpathSync");
    require("node:module").syncBuiltinESMExports();
  }
  if (false) {
    const R = "globalThis.__rro";
    const points = [
      [bridge, find(bridgeLines, "const views = await this.#readTakenTexts(discovery, walk, scan, found);"), `(${R}.take(discovery, walk, scan, previous, start), false)`],
      [bridge, find(bridgeLines, "if (after.text !== undefined || after.digest === undefined || after.readError !== undefined)"), `(${R}.missing(walk, after), false)`],
      [bridge, find(bridgeLines, "const read = await this.#readSource(discovery.root, after.path);"), `(${R}.reread(discovery, after), false)`],
      [bridge, find(bridgeLines, "async #readSource(root, configuredPath) {", 2), `(${R}.located(location), false)`],
      [bridge, find(bridgeLines, "async #realPathInPlace(", 1), `(${R}.realStart(location), false)`],
      [bridge, find(bridgeLines, "async #realPathInPlace(", 2), `(${R}.realEnd(), false)`],
      [bridge, find(bridgeLines, "async #reread(discovery, after) {", 2), `(${R}.outcome(after, read), false)`],
      [bridge, find(bridgeLines, "if (toolChanged(path, take.scan.sources.get(path)))"),
        `(toolChanged(path, take.scan.sources.get(path)) && ${R}.left(discovery.root), false)`],
      [bridge, find(bridgeLines, "for (const [path, before] of take.views)"), `(${R}.views(discovery.root, take.views.size), false)`],
      [router, find(routerLines, "let owner = real(absolute) ? owners.ownerOfReal(absolute) : owners.ownerOf(absolute);"), `(${R}.owner(), false)`],
    ];
    session.post("Debugger.enable", () => {
      for (const [file, lineNumber, condition] of points) {
        if (lineNumber < 0) {
          rro.errors.push(`no line for: ${condition}`);
          continue;
        }
        session.post("Debugger.setBreakpointByUrl", { urlRegex: `${file.split("/").pop().replaceAll(".", "\\.")}$`, lineNumber, condition }, (error, result) => {
          rro.errors.push(error ? String(error) : `set ${file.split("/").pop()}:${lineNumber + 1} ${result.locations.length}`);
        });
      }
    });
  }
  const delay = monitorEventLoopDelay({ resolution: 10 });
  let cpuAtMark;
  const poll = setInterval(() => {
    if (!rro.marked && fs.existsSync(join(dir, "mark"))) {
      rro.marked = true;
      cpuAtMark = process.cpuUsage();
      delay.enable();
      session.post("Profiler.enable", () => {
        session.post("Profiler.setSamplingInterval", { interval: 1000 }, () => session.post("Profiler.start"));
      });
      return;
    }
    if (!rro.marked || !fs.existsSync(join(dir, "stop"))) return;
    clearInterval(poll);
    const cpu = process.cpuUsage(cpuAtMark);
    delay.disable();
    const loop = { p50: delay.percentile(50) / 1e6, p99: delay.percentile(99) / 1e6, max: delay.max / 1e6 };
    session.post("Profiler.stop", (error, result) => {
      fs.writeFileSync(join(dir, "daemon.cpuprofile"), JSON.stringify(error ? { error: String(error) } : result.profile));
      const bySession = [...sessions].map(([root, s]) => {
        const counts = [...s.paths.values()];
        const { paths: _paths, ...rest } = s;
        return { root, ...rest, distinctPaths: counts.length, mostAsksOfOne: Math.max(0, ...counts) };
      });
      const busyTakes = takes.filter(take => take.asked > 0).map(take => [take.t, take.root.split("/").pop(), take.n, take.command ? 1 : 0, take.missing, take.asked]);
      fs.writeFileSync(join(dir, "counts.json"), JSON.stringify({
        cpuMs: { user: cpu.user / 1000, system: cpu.system / 1000 }, loopMs: loop, tally, owners: rro.owners, errors: rro.errors, bySession,
        takes: takes.length, busyTakes: busyTakes.slice(0, 600),
      }));
      fs.writeFileSync(join(dir, "done"), "done\n");
    });
  }, 250);
  poll.unref();
}
