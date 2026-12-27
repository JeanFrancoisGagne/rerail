// The newest version of a Rerail pack whose core range, its peer dependency on @neralabs/rerail, admits a given Rerail
// version, read from what `npm view <pack>@>=0.0.0 version peerDependencies --json` printed: an array of
// { version, peerDependencies }, or one such object when a single version is published. A version with no peer
// dependency on Rerail admits any. Ranges are read with npm's own semver, the one npm checks peer dependencies with,
// prereleases included, as a pack's ">=0.1.5-0" asks.
// Why: `rerail packs add <name>` takes a pack's newest version whatever its core range, and Rerail 0.1.1, which the
// reviewer workflow names, cannot load complexity 0.1.8 (published 17 November, core range >=0.1.5-0), so every
// rules review set-up after it failed.
//   node rr-pack-version.mjs <semver module folder> <Rerail version> <npm view json file>
// Prints the version. Exit 1: no version admits that Rerail; 2: a bad call.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const [semverFolder, rerail, listing] = process.argv.slice(2);
if (listing === undefined) {
  console.error("usage: node rr-pack-version.mjs <semver module folder> <Rerail version> <npm view json file>");
  process.exit(2);
}
const semver = createRequire(import.meta.url)(semverFolder);
const read = JSON.parse(readFileSync(listing, "utf8"));
const admits = entry => semver.satisfies(rerail, entry.peerDependencies?.["@neralabs/rerail"] ?? "*", { includePrerelease: true });
const newest = semver.rsort((Array.isArray(read) ? read : [read]).filter(admits).map(entry => entry.version))[0];
if (newest === undefined) {
  console.error(`no version of the pack admits Rerail ${rerail}`);
  process.exit(1);
}
console.log(newest);
