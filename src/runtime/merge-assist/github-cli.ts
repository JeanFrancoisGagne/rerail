import { accessSync, constants, statSync } from "node:fs";
import { delimiter, dirname, posix, resolve, win32 } from "node:path";
import { accountHome, trustedPathEntries } from "../../engine/git.js";
import type { GithubCliPreference } from "../../engine/storage/rerail-home/tool-preferences.js";
import { pathKey, programOnPath } from "../../engine/system-programs.js";

/** Only terminal set-up calls this. A relative PATH entry or one in the checkout cannot choose a daemon tool. */
export function setupGithubCliPreference(env: NodeJS.ProcessEnv = process.env): GithubCliPreference {
  const path = trustedPathEntries({ path: env[pathKey(env)] }).join(delimiter);
  const executable = programOnPath("gh", { env: { ...env, [pathKey(env)]: path } });
  const folder = configuredGithubCliFolder(env);
  return { executable, configDir: folder === undefined ? undefined : resolve(folder) };
}

function configuredGithubCliFolder(env: NodeJS.ProcessEnv): string | undefined {
  const key = process.platform === "win32"
    ? Object.keys(env).find(name => name.toUpperCase() === "GH_CONFIG_DIR") ?? "GH_CONFIG_DIR"
    : "GH_CONFIG_DIR";
  return env[key] || undefined;
}

function windowsInstalls(home: string): string[] {
  const roots = new Set(["C:\\", win32.parse(home).root]);
  return [
    ...[...roots].filter(Boolean).flatMap(root => ["Program Files", "Program Files (x86)"].map(folder =>
      win32.join(root, folder, "GitHub CLI", "gh.exe"))),
    win32.join(home, "AppData", "Local", "Microsoft", "WinGet", "Links", "gh.exe"),
    win32.join(home, "scoop", "shims", "gh.exe"),
  ];
}

function unixInstalls(home: string): string[] {
  return [
    "/usr/bin/gh", "/usr/local/bin/gh", "/opt/homebrew/bin/gh", "/opt/local/bin/gh",
    "/home/linuxbrew/.linuxbrew/bin/gh", "/run/current-system/sw/bin/gh", "/snap/bin/gh",
    posix.join(home, ".nix-profile", "bin", "gh"), posix.join(home, ".local", "bin", "gh"),
  ];
}

function runnable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Installed binaries do not depend on the caller's PATH or Windows ProgramFiles variables. */
export function installedGithubCli(platform = process.platform, home = accountHome(), canRun = runnable): string | undefined {
  return (platform === "win32" ? windowsInstalls(home) : unixInstalls(home)).find(canRun);
}

function savedGithubCli(executable: string | undefined): string | undefined {
  if (executable === undefined || trustedPathEntries({ path: dirname(executable) }).length === 0) return undefined;
  return runnable(executable) ? executable : undefined;
}

/** The PATH fallback belongs to the resident, not the hook that launched it. */
export function daemonGithubCliCommand(env: NodeJS.ProcessEnv, executable: string | undefined): string | undefined {
  return savedGithubCli(executable) ?? installedGithubCli() ?? programOnPath("gh", { env });
}

/** Both the CLI and the sign-in stamp use the directory the child would read from its working folder. */
export function withGithubCliConfig(env: NodeJS.ProcessEnv, directory: string | undefined, cwd: string): NodeJS.ProcessEnv {
  const folder = directory ?? configuredGithubCliFolder(env);
  if (folder === undefined) return env;
  const copy = Object.fromEntries(Object.entries(env).filter(([key]) =>
    (process.platform === "win32" ? key.toUpperCase() : key) !== "GH_CONFIG_DIR"));
  return { ...copy, GH_CONFIG_DIR: resolve(cwd, folder) };
}
