const {isMainThread} = require('node:worker_threads');
if (isMainThread && /daemon-entry\.js$/u.test(process.argv[1] ?? '')) {
  const fs = require('node:fs');
  const log = process.env.WAIT_LOG;
  const entry = require('node:url').pathToFileURL(fs.realpathSync(process.argv[1])).href;
  require('node:v8').setFlagsFromString('--trace-gc');
  fs.appendFileSync(log, JSON.stringify({pid:process.pid, node:process.version, v8:process.versions.v8, nice:require('node:os').getPriority()})+'\n');
  globalThis.measureCommand = run => {
    const at = Date.now();
    const start = performance.now();
    const promise = run();
    promise.then(() => fs.appendFileSync(log, JSON.stringify({pid:process.pid, at, ms:performance.now()-start})+'\n'), () => {});
    return promise;
  };
  require('node:module').registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url !== entry) return result;
      const source = Buffer.from(result.source).toString();
      const call = /this\.#awaitDiscovery\([\w$]+, "edit", "command"\)/gu;
      if (source.match(call)?.length !== 1) throw Error('Cannot locate the command discovery wait');
      return {...result, source:source.replace(call,'globalThis.measureCommand(() => $&)')};
    }
  });
}
