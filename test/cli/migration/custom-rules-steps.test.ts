/**
 * `rerail migrate`'s two custom-rules steps through the runner: `personal-rules` (every database rule into the Rerail
 * home's files) stopped before each of its writes and run again, and `custom-rules` asking team or personal for each rule
 * a repository runs and never guessing.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { runMigrateCommand } from "../../../src/cli/migration/migrate-cli.js";
import { migrateLibraryRulesOnRefresh } from "../../../src/cli/migration/rule-migration-cli.js";
import { customRulesStep } from "../../../src/cli/migration/steps/custom-rules-step.js";
import { personalRulesStep } from "../../../src/cli/migration/steps/personal-rules-step.js";
import {
  physicalPath, recordCheckout, addAttachment, setUpRepository, upsertLibraryRule, loadRuleCatalog, getLibraryRule, setRuleSetting,
  applyMigration, planMigration, type MigrationWrite, openRerailDatabase, RERAIL_DATABASE_FILE,
} from "../../../src/engine/index.js";
import { runProgram } from "../../support/processes/run-program.js";
import { addRepository, codeRule, conversation, temporaryDatabase, temporaryDirectory } from "../../support/rule-configuration-builders.js";
import { filesHolding, restoreMigrationFiles } from "../../support/upgrade/migration-backup.js";

function git(cwd: string, ...args: string[]): string {
  return runProgram("git", ["-c", "user.name=Rerail", "-c", "user.email=rerail@local", ...args], { cwd }).trim();
}

/** A home whose database holds a repository's custom rules as 0.2.x left them, and that repository's checkout. */
async function machine(): Promise<{ home: string; repo: string }> {
  const home = await temporaryDirectory();
  const repo = physicalPath(await temporaryDirectory());
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "remote", "add", "origin", "https://github.com/acme/team-app.git");
  await writeFile(join(repo, "README.md"), "# app\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "initial");
  const db = openRerailDatabase(join(home, RERAIL_DATABASE_FILE));
  try {
    const installed = loadRuleCatalog(home);
    const checkout = recordCheckout(db, repo, "person");
    setUpRepository(db, checkout.repositoryKey, { packs: [], rules: [], settings: [] });
    upsertLibraryRule(db, installed, codeRule("local:no-print", { mode: "steer" }), "code");
    upsertLibraryRule(db, installed, conversation("local:schema-talk"), "conversation");
    for (const id of ["local:no-print", "local:schema-talk"]) {
      addAttachment(db, { repositoryKey: checkout.repositoryKey, folder: "", sourceKind: "library_rule", sourceId: id });
    }
  } finally {
    db.$client.close();
  }
  return { home, repo };
}

function state(home: string, repo: string): unknown {
  const db = openRerailDatabase(join(home, RERAIL_DATABASE_FILE), { readonly: true });
  try {
    const rules = join(home, "rules");
    return {
      files: existsSync(rules) ? readdirSync(rules).sort().map(name => [name, readFileSync(join(rules, name), "utf8")]) : [],
      config: existsSync(join(home, "rules.json")) ? readFileSync(join(home, "rules.json"), "utf8") : null,
      repoRules: existsSync(join(repo, ".rerail", "rules")) ? readdirSync(join(repo, ".rerail", "rules")).sort() : [],
      rows: db.all(sql`SELECT rule_id, document_json FROM library_rules ORDER BY rule_id`),
      records: db.all(sql`SELECT rule_id, text_digest, entry_digest, row_digest, pending_row_digest FROM home_rule_records ORDER BY rule_id`),
    };
  } finally {
    db.$client.close();
  }
}

function onlyRuleBackup(home: string): string {
  const backups = join(home, "backups");
  const folders = readdirSync(backups);
  expect(folders).toHaveLength(1);
  const backup = join(backups, folders[0]!);
  expect(readdirSync(backup).sort()).toEqual(["backup.json", "files", "personal-rules.json"]);
  return backup;
}

describe("personal-rules step", () => {
  it.each(["update", "migrate --apply"])("the personal-rules step of rerail %s saves the first rule for restore without copying sessions", async command => {
    const db = await temporaryDatabase();
    const home = dirname(db.$client.name);
    const sessionId = "session-before-the-first-export";
    db.run(sql`INSERT INTO sessions (session_id, host, cwd, started_at, ended_at) VALUES (${sessionId}, 'omp', ${home}, 1, 2)`);
    // Even a plain file copy must contain the session, not just the write-ahead log.
    db.$client.pragma("wal_checkpoint(TRUNCATE)");
    expect(filesHolding(home, sessionId)).toContain(RERAIL_DATABASE_FILE);
    upsertLibraryRule(db, loadRuleCatalog(home), codeRule("local:no-print"), "code");
    const before = getLibraryRule(db, "local:no-print");
    if (command === "update") await migrateLibraryRulesOnRefresh(home);
    else expect(await runMigrateCommand(["--apply"], { cwd: home, env: { RERAIL_HOME: home }, out: { write: () => true } })).toBe(0);

    expect(existsSync(join(home, "rules.json"))).toBe(true);
    const backup = onlyRuleBackup(home);
    expect(filesHolding(backup, sessionId)).toEqual([]);
    const rows = JSON.parse(readFileSync(join(backup, "personal-rules.json"), "utf8"));
    const [saved] = rows["local:no-print"];
    expect(saved.record).toBeNull();
    restoreMigrationFiles(backup);
    expect(existsSync(join(home, "rules.json"))).toBe(false);
    db.run(sql`DELETE FROM home_rule_records WHERE rule_id = 'local:no-print'`);
    db.run(sql`UPDATE library_rules SET document_json = '{}' WHERE rule_id = 'local:no-print'`);
    db.run(sql`UPDATE library_rules SET document_json = ${saved.rule.document_json} WHERE rule_id = 'local:no-print'`);
    expect(getLibraryRule(db, "local:no-print")).toEqual(before);
  });

  it("backs up the changed rows and rules.json when the update refresh retires a merged copy", async () => {
    const { home, repo } = await machine();
    const answers = new Map([["team:local:no-print", "team"], ["team:local:schema-talk", "personal"]]);
    await applyMigration({ home, repository: repo, steps: [personalRulesStep, customRulesStep], repositoryFiles: true, answers }, { backup: false });
    git(repo, "add", ".rerail/rules");
    git(repo, "commit", "--quiet", "-m", "Share the no-print rule");
    const config = join(home, "rules.json");
    const before = readFileSync(config, "utf8");
    expect(Object.values(JSON.parse(before).rules["local:no-print"].repositories)).toEqual([[""]]);

    await migrateLibraryRulesOnRefresh(home);
    expect(JSON.parse(readFileSync(config, "utf8")).rules["local:no-print"].repositories).toEqual({});
    const backup = onlyRuleBackup(home);
    const rows = JSON.parse(readFileSync(join(backup, "personal-rules.json"), "utf8"));
    expect(rows["local:no-print"]).toMatchObject([{ attachments: [], record: { rule_id: "local:no-print" } }]);
    restoreMigrationFiles(backup);
    expect(readFileSync(config, "utf8")).toBe(before);
  });

  it("saves the original's off setting before turning it back on for a broken copy", async () => {
    const db = await temporaryDatabase();
    const home = dirname(db.$client.name);
    addRepository(db, "repo", 1);
    upsertLibraryRule(db, loadRuleCatalog(home), codeRule("loose-copy"), "code", { copiedFromRuleId: "loose" });
    addAttachment(db, { repositoryKey: "repo", folder: "", sourceKind: "library_rule", sourceId: "loose-copy" });
    setRuleSetting(db, { owner: { kind: "repository", repositoryKey: "repo" }, folder: "", targetKind: "rule", targetId: "loose", on: false, mode: null });
    const setting = sql`SELECT * FROM rule_settings WHERE target_id = 'loose'`;
    const before = db.get(setting);
    db.run(sql`UPDATE library_rules SET document_json = json_set(document_json, '$.rule.clauses', json('[]'))`);
    const { backup, steps } = await applyMigration({ home, steps: [personalRulesStep], answers: new Map([["original:loose-copy", "on"]]) });
    expect(steps[0]).toMatchObject({ database: true, applied: true });
    expect(db.get(setting)).toMatchObject({ on: 1 });
    expect(readdirSync(backup!).sort()).toEqual(["backup.json", "files", "personal-rules.json"]);
    const rows = JSON.parse(readFileSync(join(backup!, "personal-rules.json"), "utf8"));
    expect(rows.loose?.[0]?.settings).toEqual([before]);
  });

  it("stopped before any one of its writes, the next rerail migrate finishes it to the state of a run never stopped", async () => {
    const clean = await machine();
    const writes: MigrationWrite[] = [];
    const first = await applyMigration({ home: clean.home, steps: [personalRulesStep] }, { beforeWrite: write => void writes.push(write), backup: false });
    expect(first.steps[0]).toMatchObject({ applied: true, converged: true });
    if (process.platform !== "win32") {
      expect(statSync(join(clean.home, "rules.json")).mode & 0o777).toBe(0o600);
      expect(statSync(join(clean.home, "rules", "no-print.json")).mode & 0o777).toBe(0o600);
      expect(statSync(join(clean.home, "rules")).mode & 0o777).toBe(0o700);
    }
    const expected = state(clean.home, clean.repo);
    expect(writes.length).toBeGreaterThan(2);

    for (let stopAt = 0; stopAt < writes.length; stopAt += 1) {
      const m = await machine();
      const stopped = await applyMigration({ home: m.home, steps: [personalRulesStep] }, {
        backup: false,
        beforeWrite: (_write, index) => {
          if (index === stopAt) throw new Error(`stopped before write ${index}`);
        },
      });
      expect(stopped.steps[0]?.stopped, `stop before write ${stopAt}`).toContain(`stopped before write ${stopAt}`);
      const resumed = await applyMigration({ home: m.home, steps: [personalRulesStep] }, { backup: false });
      expect(resumed.steps[0]?.converged ?? true, `stop before write ${stopAt}`).toBe(true);
      expect(state(m.home, m.repo), `stop before write ${stopAt}`).toEqual(expected);
    }
  });
});

describe("custom-rules step", () => {
  it.each([
    ["invalid JSON", "{ bad json"],
    ["channel floor", JSON.stringify({ core: ">=0.3.2-0", channel: "next" })],
    ["newer core", JSON.stringify({ core: ">=9.0.0" })],
  ])("refuses a %s manifest before promising or writing team rule files", async (_name, manifest) => {
    const { home, repo } = await machine();
    await applyMigration({ home, steps: [personalRulesStep] }, { backup: false });
    await mkdir(join(repo, ".rerail"));
    const path = join(repo, ".rerail", "rerail.json");
    await writeFile(path, manifest);
    const options = { home, repository: repo, steps: [customRulesStep], repositoryFiles: true, answers: new Map([["team:local:no-print", "team"], ["team:local:schema-talk", "team"]]) };
    const planned = await planMigration(options);
    expect(planned.steps[0]).toMatchObject({ pending: false, files: [], database: false });
    expect(planned.refused).toMatchObject([{ kind: "file", id: ".rerail/rerail.json", from: path, outcome: "refuse" }]);
    expect(planned.refused[0]!.reason).not.toContain("Written rule file");
    const applied = await applyMigration(options, { backup: false });
    expect(applied.steps[0]!.applied).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(manifest);
    expect(existsSync(join(repo, ".rerail", "rules"))).toBe(false);
  });

  it("resumes a partial team move without writing a second file for an already written id", async () => {
    const clean = await machine();
    const answers = new Map([["team:local:no-print", "team"], ["team:local:schema-talk", "team"]]);
    const writes: MigrationWrite[] = [];
    await applyMigration({ home: clean.home, steps: [personalRulesStep] }, { backup: false });
    await applyMigration({ home: clean.home, repository: clean.repo, steps: [customRulesStep], repositoryFiles: true, answers }, { backup: false, beforeWrite: write => void writes.push(write) });
    for (let stop = 0; stop < writes.length; stop += 1) {
      const m = await machine();
      await applyMigration({ home: m.home, steps: [personalRulesStep] }, { backup: false });
      await applyMigration({ home: m.home, repository: m.repo, steps: [customRulesStep], repositoryFiles: true, answers }, {
        backup: false, beforeWrite: (_write, index) => { if (index === stop) throw new Error("crash"); },
      });
      const resumed = await applyMigration({ home: m.home, repository: m.repo, steps: [customRulesStep], repositoryFiles: true, answers }, { backup: false });
      expect(resumed.refused).toEqual([]);
      expect(readdirSync(join(m.repo, ".rerail", "rules")).sort()).toEqual(["no-print.json", "schema-talk.json"]);
    }
  });

  it("asks team or personal for each rule the repository runs, writes nothing into it unanswered, and does each answer once", async () => {
    const { home, repo } = await machine();
    await applyMigration({ home, steps: [personalRulesStep] }, { backup: false });

    const unanswered = await planMigration({ home, repository: repo, steps: [customRulesStep], repositoryFiles: true });
    expect(unanswered.steps[0]?.questions.map(question => question.id)).toEqual(["team:local:no-print", "team:local:schema-talk"]);
    expect(unanswered.steps[0]?.items.every(item => item.outcome === "keep")).toBe(true);
    expect(unanswered).toMatchObject({ pending: true, repositoryPending: true });
    expect(unanswered.steps[0]).toMatchObject({ pending: true, waiting: expect.stringContaining("--choose team:local:no-print=") });
    const waiting = await applyMigration({ home, repository: repo, steps: [customRulesStep], repositoryFiles: true }, { backup: false });
    expect(waiting).toMatchObject({ pending: true, repositoryPending: true });
    expect(waiting.steps[0]?.applied).toBe(false);
    let report = "";
    const status = await runMigrateCommand(["--check", "--repository-files", "--only", "custom-rules", "--json"], {
      cwd: repo, env: { RERAIL_HOME: home }, steps: [customRulesStep],
      out: { write: chunk => { report += String(chunk); } },
    });
    expect(status).toBe(1);
    expect(JSON.parse(report)).toMatchObject({ pending: true, steps: [{ applied: false, waiting: expect.stringContaining("--choose team:local:no-print=") }] });
    expect(existsSync(join(repo, ".rerail"))).toBe(false);

    const answers = new Map([["team:local:no-print", "team"], ["team:local:schema-talk", "personal"]]);
    const applied = await applyMigration({ home, repository: repo, steps: [customRulesStep], repositoryFiles: true, answers }, { backup: false });
    expect(applied.steps[0]).toMatchObject({ applied: true, converged: true });
    expect(readdirSync(join(repo, ".rerail", "rules"))).toEqual(["no-print.json"]);
    expect(JSON.parse(readFileSync(join(home, "rules.json"), "utf8")).rules["local:schema-talk"]).toMatchObject({ personal: true });

    // Neither is asked again, with or without the answers.
    const after = await planMigration({ home, repository: repo, steps: [customRulesStep], repositoryFiles: true });
    expect(after.steps[0]).toMatchObject({ pending: false, questions: [] });
    // The database keeps the moved rule's row until its file is on the default branch; the personal one stays in step.
    expect((await planMigration({ home, steps: [personalRulesStep] })).steps[0]?.pending).toBe(false);
  });
});
