import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expectFileRefusal, type FileProblem } from "../../support/platform/file-refusal.js";
import { removeFolderSync } from "../../support/platform/remove-folder.js";
import { selfSignedCertificate } from "../../support/self-signed-certificate.js";

const CLI = fileURLToPath(new URL("../../../dist/cli/cli.js", import.meta.url));
const POSIX_PERMISSIONS = process.platform !== "win32" && process.getuid?.() !== 0;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rerail-file-input-"));
});

afterEach(() => removeFolderSync(root));

function rerail(args: readonly string[]) {
  const home = join(root, "home");
  const env: NodeJS.ProcessEnv = { ...process.env, RERAIL_HOME: home, HOME: home, USERPROFILE: home, RERAIL_AUTOSTART: "0" };
  const run = spawnSync(process.execPath, [CLI, "--rerail-managed-child", ...args], {
    cwd: root, env, encoding: "utf8", timeout: 30_000,
  });
  if (run.error !== undefined) throw run.error;
  return run;
}

function expectRefusal(args: readonly string[], path: string, problem: FileProblem): void {
  const { status, stdout, stderr } = rerail(args);
  const output = stdout + stderr;
  expect(status, output).toBe(1);
  expectFileRefusal(output, path, problem);
}

const inputs = [
  { label: "rules test JSON draft", args: ["rules", "test"], extension: "json" },
  { label: "rules add JSON draft", args: ["rules", "add"], extension: "json" },
  { label: "rules import dump", args: ["rules", "import"], extension: "json" },
  { label: "rules test .rerail file", args: ["rules", "test"], extension: "rerail" },
  { label: "rules add .rerail file", args: ["rules", "add"], extension: "rerail" },
  { label: "scan --paths-from list", args: ["scan", "--paths-from"], extension: "txt" },
];

describe.each(inputs)("$label", ({ args, extension }) => {
  it("explains bad file input when the path is missing", () => {
    const path = `missing file.${extension}`;
    expectRefusal([...args, path], path, "missing");
  });

  it("explains bad file input when the path is a directory", () => {
    const path = `folder.${extension}`;
    mkdirSync(join(root, path));
    expectRefusal([...args, path], path, "directory");
  });

  // chmod does not revoke read access on Windows or from a POSIX superuser.
  it.skipIf(!POSIX_PERMISSIONS)("explains bad file input when permissions deny the read", () => {
    const path = `unreadable.${extension}`;
    writeFileSync(join(root, path), "{}");
    chmodSync(join(root, path), 0);
    expectRefusal([...args, path], path, "denied");
  });
});

it("explains bad file input in the rules test JSON report", () => {
  const path = "missing file.json";
  const { status, stdout } = rerail(["rules", "test", path, "--json"]);
  expect(status).toBe(1);
  expect(stdout).toMatch(/^\s*\{/u);
  const report: { error?: unknown } = JSON.parse(stdout);
  expect(report).toMatchObject({ ok: false, valid: false });
  expectFileRefusal(report.error, path, "missing");
});

it("explains bad file input for a missing daemon TLS certificate", () => {
  const cert = "missing certificate.pem";
  const key = "owner-only.pem";
  writeFileSync(join(root, key), selfSignedCertificate().key, { mode: 0o600 });
  if (process.platform === "win32") {
    const acl = spawnSync("icacls.exe", [join(root, key), "/inheritance:r", "/grant:r", `${userInfo().username}:R`], { encoding: "utf8" });
    expect(acl.status, acl.stderr).toBe(0);
  }
  expectRefusal(["daemon", "start", "--tls-cert", cert, "--tls-key", key], cert, "missing");
}, 35_000);

it("explains bad file input for a missing daemon TLS key", () => {
  const key = "missing key.pem";
  writeFileSync(join(root, "cert.pem"), selfSignedCertificate().cert);
  expectRefusal(["daemon", "start", "--tls-cert", "cert.pem", "--tls-key", key], key, "missing");
}, 35_000);
