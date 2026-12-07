import { posix, win32 } from "node:path";
import { namesOneFile, windowsSystemProgram } from "../../engine/system-programs.js";

const PROXIES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
const NPM_OPTIONS = [
  "registry", "userconfig", "globalconfig", "cache", "ca", "cafile", "strict_ssl",
  "proxy", "https_proxy", "noproxy", "offline", "prefer_offline", "prefer_online",
];

const COMMON = new Set([
  // Node and Git use the account, locale and temporary directory.
  "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "LANG", "TZ", "SUDO_UID",
  // The tray and browser opener need the desktop session, and avoid opening a browser over SSH.
  "BROWSER", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR", "XDG_CURRENT_DESKTOP", "XDG_SESSION_DESKTOP", "XDG_SESSION_TYPE", "DESKTOP_SESSION",
  "XDG_CONFIG_HOME", "XDG_CONFIG_DIRS", "XDG_DATA_HOME", "XDG_DATA_DIRS", "XDG_CACHE_HOME",
  // Merge Assist keeps the person's GitHub CLI config, GitHub.com sign-in and telemetry choice.
  "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN", "GH_TELEMETRY", "DO_NOT_TRACK",
  "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY",
  // Keep Node startup options and the network settings used by Node and npm.
  "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "NODE_USE_ENV_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR",
  ...PROXIES,
  ...NPM_OPTIONS.map(name => `NPM_CONFIG_${name.toUpperCase()}`),
]);

// Unix treats lowercase spellings as separate keys. Windows emits the canonical names above.
const UNIX = new Set([
  ...COMMON,
  ...PROXIES.map(name => name.toLowerCase()),
  ...NPM_OPTIONS.map(name => `npm_config_${name}`),
]);

const WINDOWS = new Map([
  ...COMMON,
  "SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH",
  "ComSpec", "PATHEXT", "PROGRAMDATA", "PLINK_PROTOCOL", "npm_execpath",
].map(name => [name.toUpperCase(), name]));

function allowedName(name: string, platform: NodeJS.Platform): string | undefined {
  const key = platform === "win32" ? name.toUpperCase() : name;
  if (key.startsWith("RERAIL_") || key.startsWith("LC_")) return key;
  if (platform === "win32") return WINDOWS.get(key);
  return UNIX.has(key) ? key : undefined;
}

function systemBin(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === "win32") {
    const system32 = win32.dirname(windowsSystemProgram("cmd.exe", env));
    return [system32, win32.dirname(system32)].filter(path => namesOneFile(path, platform));
  }
  const unix = ["/usr/local/bin", "/usr/bin", "/bin", "/usr/local/sbin", "/usr/sbin", "/sbin"];
  return platform === "darwin" ? ["/opt/homebrew/bin", "/opt/local/bin", ...unix] : unix;
}

function daemonPath(node: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  const paths = platform === "win32" ? win32 : posix;
  // npm may be installed beside the selected Node, outside any standard install location.
  const nodeBin = namesOneFile(node, platform) ? [paths.dirname(node)] : [];
  return [...new Set([...nodeBin, ...systemBin(platform, env)])].join(paths.delimiter);
}

/** The resident daemon needs its own PATH, even when a hook or another daemon starts it. */
export function daemonEnvironment(source: NodeJS.ProcessEnv, node: string, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    const allowed = allowedName(name, platform);
    if (allowed !== undefined && value !== undefined) kept[allowed] = value;
  }
  return { ...kept, PATH: daemonPath(node, platform, kept) };
}
