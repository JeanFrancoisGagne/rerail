import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const [tree, repo, bytesText] = process.argv.slice(2);
const load = async path => await import(pathToFileURL(`${tree}/${path}`).href);
const engine = await load("dist/engine/index.js");
const runtime = await load("dist/runtime/index.js");
const { SqliteSessionStore } = await load("dist/runtime/session-store.js");
const path = engine.defaultRerailDatabasePath();
const RULE = {
  format: "rerail.policy/v1", id: "personal:no-print", revision: 1, mode: "steer",
  scope: { include: ["**/*.py"], exclude: [] },
  clauses: [{ id: "no-print", forbid: { regex: { pattern: "print\\(", source: "file.content" } },
    violation: { anchor: "witness.span", code: "NO_PRINT", message: "print call" } }],
};
const database = engine.openRerailDatabase(path);
try {
  const { repositoryKey } = engine.recordCheckout(database, repo, "person");
  engine.upsertLibraryRule(database, engine.loadRuleCatalog(), RULE, "code");
  engine.setUpRepository(database, repositoryKey, { packs: [], rules: [{ sourceKind: "library_rule", sourceId: RULE.id, folder: "" }] });
  runtime.setRepositoryStarted(database, repositoryKey, true);
} finally {
  database.$client.close();
}
const content = "line of a sample file, about forty bytes long\n".repeat(30);
const store = new SqliteSessionStore(path);
try {
  store.openSession({ sessionId: "earlier", host: "claude", cwd: repo }, 1_700_000_000_000);
  for (let i = 0; i < 1000; i += 1) {
    store.append({ sessionId: "earlier", eventId: `e${i}`, kind: "call",
      payload: { tool: "Write", toolUseId: `t${i}`, input: { file_path: `${repo}/pkg/m${i}.py`, content } }, observedAt: 1_700_000_000_000 + i });
  }
  store.closeSession("earlier", 1_700_000_001_000);
} finally {
  store.close();
}
const db = new (createRequire(`${tree}/package.json`)("better-sqlite3"))(path);
const columns = table => db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name).filter(name => name !== "sequence");
const copySql = table => {
  const names = columns(table);
  const select = names.map(name => (name === "session_id" ? "session_id || @suffix" : `"${name}"`)).join(", ");
  return db.prepare(`INSERT INTO "${table}" (${names.map(n => `"${n}"`).join(", ")}) SELECT ${select} FROM "${table}" WHERE session_id = 'earlier'`);
};
const copies = [copySql("sessions"), copySql("events")];
const size = () => db.pragma("page_count", { simple: true }) * db.pragma("page_size", { simple: true });
const batch = db.transaction(from => { for (let k = from; k < from + 50; k += 1) for (const c of copies) c.run({ suffix: `~${k}` }); });
let k = 1;
while (size() < Number(bytesText)) { batch(k); k += 50; }
db.pragma("wal_checkpoint(TRUNCATE)");
const counts = db.prepare("SELECT (SELECT count(*) FROM sessions) AS sessions, (SELECT count(*) FROM events) AS events").get();
db.close();
console.log(`rerail.sqlite: ${statSync(path).size} bytes, ${counts.sessions} sessions, ${counts.events} events, 1 personal rule, no rules.json`);
