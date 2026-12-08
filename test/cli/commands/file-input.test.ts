import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeFolderSync } from "../../support/platform/remove-folder.js";

const CLI = fileURLToPath(new URL("../../../dist/cli/cli.js", import.meta.url));
const POSIX_PERMISSIONS = process.platform !== "win32" && process.getuid?.() !== 0;
const RAW_READ_ERROR = /\b(?:ENOENT|ENOTDIR|EISDIR|EACCES|EPERM)\b/u;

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

function expectRefusal(args: readonly string[], path: string, reason: RegExp, nextStep: RegExp): void {
  const { status, stdout, stderr } = rerail(args);
  const output = stdout + stderr;
  expect(status, output).toBe(1);
  expect(output).toContain(path);
  expect(output).not.toMatch(RAW_READ_ERROR);
  expect(output).toMatch(reason);
  expect(output).toMatch(nextStep);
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
    expectRefusal([...args, path], path, /does not exist/iu, /check the path/iu);
  });

  it("explains bad file input when the path is a directory", () => {
    const path = `folder.${extension}`;
    mkdirSync(join(root, path));
    expectRefusal([...args, path], path, /is a directory/iu, /pass a file/iu);
  });

  // chmod does not revoke read access on Windows or from a POSIX superuser.
  it.skipIf(!POSIX_PERMISSIONS)("explains bad file input when permissions deny the read", () => {
    const path = `unreadable.${extension}`;
    writeFileSync(join(root, path), "{}");
    chmodSync(join(root, path), 0);
    expectRefusal([...args, path], path, /permission/iu, /check.*read access/iu);
  });
});

it("explains bad file input in the rules test JSON report", () => {
  const path = "missing file.json";
  const { status, stdout } = rerail(["rules", "test", path, "--json"]);
  expect(status).toBe(1);
  expect(stdout).toMatch(/^\s*\{/u);
  expect(JSON.parse(stdout)).toMatchObject({ ok: false, valid: false, error: expect.stringMatching(/missing file\.json.*does not exist/iu) });
});

it("explains bad file input for a missing daemon TLS certificate", () => {
  const cert = "missing certificate.pem";
  const key = "owner-only.pem";
  writeFileSync(join(root, key), "not a PEM key", { mode: 0o600 });
  if (process.platform === "win32") {
    const acl = spawnSync("icacls.exe", [join(root, key), "/inheritance:r", "/grant:r", `${userInfo().username}:R`], { encoding: "utf8" });
    expect(acl.status, acl.stderr).toBe(0);
  }
  expectRefusal(["daemon", "start", "--tls-cert", cert, "--tls-key", key], cert, /does not exist/iu, /check the path/iu);
}, 35_000);

it("explains bad file input for a missing daemon TLS key", () => {
  const key = "missing key.pem";
  writeFileSync(join(root, "cert.pem"), "not a certificate");
  expectRefusal(["daemon", "start", "--tls-cert", "cert.pem", "--tls-key", key], key, /does not exist/iu, /check the path/iu);
}, 35_000);
