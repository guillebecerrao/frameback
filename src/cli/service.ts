/**
 * `frameback service install|status|uninstall` (EP-007, BL-099): run `frameback serve` as a per-user service that starts at
 * login and restarts after a crash. macOS: launchd LaunchAgent. Linux: `systemd --user`. Never root, never without the
 * explicit command. Everything that touches the system (platform, home, uid, node and entry paths, launchctl/systemctl) is
 * injected, so tests never reach the real machine.
 */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_PORT, childEnv } from "../core/index.js";
import { resolveRoot } from "./serve.js";

export const SERVICE_LABEL = "dev.frameback.serve";
export const SYSTEMD_UNIT = "frameback.service";
/** seconds to wait before a restart: keeps a "Tailscale is not up yet" loop from spinning, and still recovers within seconds of Tailscale coming up */
export const RESTART_DELAY_SECONDS = 15;

export type ServiceShare = "tailscale" | "lan";
export interface ServiceSpec {
  node: string;
  entry: string;
  root: string;
  port: number;
  share?: ServiceShare;
  /** BL-167/169: compose live versions (`serve --live-trial`) */
  liveTrial?: boolean;
  logFile: string;
  /** directories prepended to PATH (the service does not get the login shell's), so `tailscale` is found */
  pathDirs: string[];
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Runner = (cmd: string, args: string[]) => Promise<RunResult>;

export interface ServiceEnv {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  node: string;
  entry: string;
  run: Runner;
  log?: (line: string) => void;
}

export interface InstallOptions {
  root?: string;
  share?: ServiceShare;
  port?: number;
  liveTrial?: boolean;
}

export const defaultRunner: Runner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 30_000, env: childEnv() }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === "number" ? ((err as NodeJS.ErrnoException).code as unknown as number) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

/** The real machine: node and the CLI entry point as absolute, symlink-resolved paths. */
export async function systemEnv(): Promise<ServiceEnv> {
  const entry = process.argv[1];
  if (!entry) throw new Error("cannot tell where the frameback command lives (no script path)");
  return {
    platform: process.platform,
    home: os.homedir(),
    uid: process.getuid?.() ?? -1,
    node: await fs.realpath(process.execPath),
    entry: await fs.realpath(entry),
    run: defaultRunner,
  };
}

// ------------------------------------------------------------- validation ----

export function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port must be an integer from 1 to 65535 (got ${port})`);
  return port;
}

export function validateShare(share: string | undefined): ServiceShare | undefined {
  if (share === undefined) return undefined;
  if (share !== "tailscale" && share !== "lan") throw new Error("--share must be `tailscale` or `lan`");
  return share;
}

/** Paths go into a service file: no line breaks or control characters, and absolute. */
function assertSafePath(label: string, p: string): void {
  if (!path.isAbsolute(p)) throw new Error(`${label} must be an absolute path (got '${p}')`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) throw new Error(`${label} contains control characters`);
}

export function unsupportedMessage(platform: NodeJS.Platform): string | null {
  if (platform === "darwin" || platform === "linux") return null;
  return `frameback service supports macOS (launchd) and Linux (systemd --user); '${platform}' is not supported, nothing was installed. Run \`frameback serve\` from a terminal instead.`;
}

// ---------------------------------------------------------------- paths ----

export function servicePaths(platform: NodeJS.Platform, home: string): { file: string; logFile: string } {
  if (platform === "darwin") {
    return { file: path.join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`), logFile: path.join(home, "Library", "Logs", "Frameback", "service.log") };
  }
  return { file: path.join(home, ".config", "systemd", "user", SYSTEMD_UNIT), logFile: path.join(home, ".local", "state", "frameback", "service.log") };
}

/** Arguments after the entry point. */
export function serveArgs(spec: Pick<ServiceSpec, "root" | "port" | "share" | "liveTrial">): string[] {
  const args = ["serve", "--root", spec.root, "--port", String(spec.port), "--no-open"];
  if (spec.share) args.push("--share", ...(spec.share === "tailscale" ? ["tailscale"] : []));
  if (spec.liveTrial) args.push("--live-trial");
  return args;
}

function servicePath(spec: ServiceSpec): string {
  return [...new Set([...spec.pathDirs, "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");
}

// ---------------------------------------------------------------- launchd ----

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function buildPlist(spec: ServiceSpec): string {
  for (const v of [spec.node, spec.entry, spec.root, spec.logFile, ...spec.pathDirs]) assertNoControl("a service file value", v);
  const argv = [spec.node, spec.entry, ...serveArgs(spec)];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argv.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>FRAMEBACK_SERVICE</key>
    <string>1</string>
    <key>PATH</key>
    <string>${xml(servicePath(spec))}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>${RESTART_DELAY_SECONDS}</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xml(spec.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.logFile)}</string>
</dict>
</plist>
`;
}

// ---------------------------------------------------------------- systemd ----

/** One systemd word: quoted, with `\`, `"` and `%` (specifier) escaped, and `$` too for ExecStart (`dollar`, its variable syntax). */
export function systemdQuote(word: string, dollar = true): string {
  assertNoControl("a service file value", word);
  const q = word.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${dollar ? q.replace(/\$/g, "$$$$") : q}"`;
}

/** A value that goes unquoted on a unit line (StandardOutput=append:path): no quotes or backslashes, `%` escaped. */
function systemdPath(p: string): string {
  assertNoControl("a service file path", p);
  if (/["\\]/.test(p)) throw new Error(`a service file path cannot contain quotes or backslashes (got '${p}')`);
  return p.replace(/%/g, "%%");
}

/** Service files are line based: a line break or control character in any value could add a directive. */
function assertNoControl(label: string, v: string): void {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new Error(`${label} contains control characters`);
}

export function buildSystemdUnit(spec: ServiceSpec): string {
  for (const v of [spec.node, spec.entry, spec.root, spec.logFile, ...spec.pathDirs]) assertNoControl("a service file value", v);
  const exec = [spec.node, spec.entry, ...serveArgs(spec)].map((w) => systemdQuote(w)).join(" ");
  return `[Unit]
Description=Frameback (review server for agentic video editing)
After=network-online.target
Wants=network-online.target
# never give up restarting (e.g. while Tailscale is not up yet)
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=${exec}
Environment=FRAMEBACK_SERVICE=1
Environment=${systemdQuote(`PATH=${servicePath(spec)}`, false)}
Restart=on-failure
RestartSec=${RESTART_DELAY_SECONDS}
UMask=0077
StandardOutput=append:${systemdPath(spec.logFile)}
StandardError=append:${systemdPath(spec.logFile)}

[Install]
WantedBy=default.target
`;
}

// ------------------------------------------------------------ parse back ----

export interface InstalledConfig {
  root?: string;
  port?: number;
  share?: ServiceShare;
  liveTrial?: boolean;
}

/** Reads root, port, share and the live trial back from a file this module wrote. */
export function parseServiceFile(platform: NodeJS.Platform, text: string): InstalledConfig {
  let words: string[];
  if (platform === "darwin") {
    const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? "";
    words = [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
  } else {
    const line = /^ExecStart=(.*)$/m.exec(text)?.[1] ?? "";
    words = [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, "$1").replace(/%%/g, "%").replace(/\$\$/g, "$"));
  }
  const at = words.indexOf("serve");
  const args = at >= 0 ? words.slice(at + 1) : [];
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const port = Number(value("--port"));
  const shareAt = args.indexOf("--share");
  return {
    root: value("--root"),
    port: Number.isInteger(port) && port > 0 ? port : undefined,
    share: shareAt < 0 ? undefined : args[shareAt + 1] === "tailscale" ? "tailscale" : "lan",
    ...(args.includes("--live-trial") ? { liveTrial: true } : {}),
  };
}

// ----------------------------------------------------------------- logs ----

/** The log dir is 0700 and the file 0600, created before the service starts (launchd would create it 0644). */
async function prepareLog(logFile: string): Promise<void> {
  await fs.mkdir(path.dirname(logFile), { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(logFile), 0o700).catch(() => undefined);
  const fh = await fs.open(logFile, "a", 0o600);
  await fh.close();
  await fs.chmod(logFile, 0o600);
}

// -------------------------------------------------------------- commands ----

function guard(env: ServiceEnv): void {
  const msg = unsupportedMessage(env.platform);
  if (msg) throw new Error(msg);
  if (env.platform === "darwin" && (!Number.isInteger(env.uid) || env.uid < 0)) throw new Error("cannot tell the user id; run this as your normal user");
  if (env.uid === 0) throw new Error("run `frameback service` as your own user, not as root: it installs a per-user service");
}

const say = (env: ServiceEnv, line: string) => (env.log ?? console.log)(line);
const target = (env: ServiceEnv) => `gui/${env.uid}/${SERVICE_LABEL}`;

export async function installService(opts: InstallOptions, env: ServiceEnv): Promise<void> {
  guard(env);
  const port = validatePort(opts.port ?? DEFAULT_PORT);
  const share = validateShare(opts.share);
  const root = await resolveRoot(opts.root, {}); // must be given explicitly: the service has no shell environment
  assertSafePath("the projects root", root);
  assertSafePath("the home directory", env.home);
  assertSafePath("the node path", env.node);
  assertSafePath("the frameback path", env.entry);
  const { file, logFile } = servicePaths(env.platform, env.home);
  assertSafePath("the log path", logFile);
  const spec: ServiceSpec = { node: env.node, entry: env.entry, root, port, share, liveTrial: !!opts.liveTrial, logFile, pathDirs: [path.dirname(env.node)] };
  const existed = await fs.stat(file).then(() => true, () => false);

  await prepareLog(logFile);
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (env.platform === "darwin") {
    await fs.writeFile(file, buildPlist(spec), "utf8");
    await env.run("launchctl", ["bootout", target(env)]); // not loaded yet is fine; this makes a repeat install an update
    const r = await env.run("launchctl", ["bootstrap", `gui/${env.uid}`, file]);
    if (r.code !== 0) throw new Error(`launchctl bootstrap failed: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
  } else {
    await fs.writeFile(file, buildSystemdUnit(spec), "utf8");
    for (const args of [["--user", "daemon-reload"], ["--user", "enable", SYSTEMD_UNIT], ["--user", "restart", SYSTEMD_UNIT]]) {
      const r = await env.run("systemctl", args);
      if (r.code !== 0) throw new Error(`systemctl ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
    }
  }
  say(env, `Frameback service ${existed ? "updated" : "installed"} and started.`);
  for (const line of describe(env.platform, { file, logFile }, { root, port, share, liveTrial: spec.liveTrial })) say(env, line);
  say(env, "It starts at login and restarts if it stops. Pair your phone once with `frameback devices pair` (the service does not print the owner link).");
  if (share === "tailscale") say(env, `With --share tailscale it keeps retrying every ${RESTART_DELAY_SECONDS}s until Tailscale is up; it never falls back to your local network.`);
}

function describe(platform: NodeJS.Platform, p: { file: string; logFile: string }, c: InstalledConfig): string[] {
  return [
    `  root:    ${c.root ?? "?"}`,
    `  port:    ${c.port ?? "?"} (the next 10 are tried if taken)`,
    `  share:   ${c.share ?? "off (this computer only)"}`,
    `  live:    ${c.liveTrial ? "on (--live-trial: live versions are composed here)" : "off"}`,
    `  ${platform === "darwin" ? "plist" : "unit"}:    ${p.file}`,
    `  logs:    ${p.logFile}`,
  ];
}

export interface ServiceStatus {
  installed: boolean;
  running: boolean;
  pid?: number;
  config: InstalledConfig;
  file: string;
  logFile: string;
}

export async function serviceStatus(env: ServiceEnv): Promise<ServiceStatus> {
  guard(env);
  const { file, logFile } = servicePaths(env.platform, env.home);
  const text = await fs.readFile(file, "utf8").catch(() => null);
  if (text === null) return { installed: false, running: false, config: {}, file, logFile };
  const config = parseServiceFile(env.platform, text);
  let running = false;
  let pid: number | undefined;
  if (env.platform === "darwin") {
    const r = await env.run("launchctl", ["print", target(env)]);
    if (r.code === 0) {
      running = /^\s*state = running$/m.test(r.stdout);
      const m = /^\s*pid = (\d+)$/m.exec(r.stdout);
      if (m) pid = Number(m[1]);
    }
  } else {
    const r = await env.run("systemctl", ["--user", "is-active", SYSTEMD_UNIT]);
    running = r.code === 0 && r.stdout.trim() === "active";
    const p = await env.run("systemctl", ["--user", "show", "-p", "MainPID", "--value", SYSTEMD_UNIT]);
    const n = Number(p.stdout.trim());
    if (running && n > 0) pid = n;
  }
  return { installed: true, running, pid, config, file, logFile };
}

export async function printStatus(env: ServiceEnv): Promise<void> {
  const s = await serviceStatus(env);
  if (!s.installed) {
    say(env, "Frameback service: not installed (install it with `frameback service install --root <dir>`).");
    return;
  }
  say(env, `Frameback service: installed, ${s.running ? `running${s.pid ? ` (pid ${s.pid})` : ""}` : "NOT running (it retries on its own; see the logs)"}`);
  for (const line of describe(env.platform, s, s.config)) say(env, line);
}

export async function uninstallService(env: ServiceEnv): Promise<void> {
  guard(env);
  const { file } = servicePaths(env.platform, env.home);
  const existed = await fs.stat(file).then(() => true, () => false);
  if (env.platform === "darwin") await env.run("launchctl", ["bootout", target(env)]);
  else if (existed) await env.run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
  await fs.rm(file, { force: true });
  if (env.platform === "linux" && existed) await env.run("systemctl", ["--user", "daemon-reload"]);
  say(env, existed ? "Frameback service stopped and removed. Paired devices, projects and logs were not touched." : "Frameback service was not installed; nothing to remove.");
}
