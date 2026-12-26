import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, existsSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  RESTART_DELAY_SECONDS,
  SERVICE_LABEL,
  buildPlist,
  buildSystemdUnit,
  installService,
  parseServiceFile,
  printStatus,
  serviceStatus,
  servicePaths,
  systemdQuote,
  uninstallService,
  validatePort,
  validateShare,
  type RunResult,
  type ServiceEnv,
  type ServiceSpec,
} from "./service.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "fb-service-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const spec: ServiceSpec = {
  node: "/opt/node/bin/node",
  entry: "/opt/frameback/dist/cli/index.js",
  root: "/data/My Projects & <more>",
  port: 4747,
  share: "tailscale",
  logFile: "/home/u/Library/Logs/Frameback/service.log",
  pathDirs: ["/opt/node/bin"],
};

describe("launchd plist", () => {
  const plist = buildPlist(spec);
  it("uses absolute node and entry paths and escapes XML", () => {
    expect(plist).toContain("<string>/opt/node/bin/node</string>");
    expect(plist).toContain("<string>/opt/frameback/dist/cli/index.js</string>");
    expect(plist).toContain("<string>/data/My Projects &amp; &lt;more&gt;</string>");
    expect(plist).toContain(`<string>${SERVICE_LABEL}</string>`);
  });
  it("starts at load, restarts always and throttles restarts", () => {
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(plist).toContain(`<integer>${RESTART_DELAY_SECONDS}</integer>`);
  });
  it("runs serve without a browser, with the share mode, marked as a service, logging to one file", () => {
    expect(plist).toMatch(/<string>serve<\/string>[\s\S]*<string>--no-open<\/string>[\s\S]*<string>--share<\/string>\s*<string>tailscale<\/string>/);
    expect(plist).toMatch(/<key>FRAMEBACK_SERVICE<\/key>\s*<string>1<\/string>/);
    expect(plist.match(/service\.log/g)).toHaveLength(2);
  });
  it("round-trips root, port and share", () => {
    expect(parseServiceFile("darwin", plist)).toEqual({ root: spec.root, port: 4747, share: "tailscale" });
    expect(parseServiceFile("darwin", buildPlist({ ...spec, share: "lan", port: 5000 }))).toEqual({ root: spec.root, port: 5000, share: "lan" });
    expect(parseServiceFile("darwin", buildPlist({ ...spec, share: undefined })).share).toBeUndefined();
  });
});

describe("systemd unit", () => {
  const unit = buildSystemdUnit({ ...spec, root: "/data/My Projects %h $HOME" });
  it("quotes every word of ExecStart and escapes % and $", () => {
    expect(unit).toContain('ExecStart="/opt/node/bin/node" "/opt/frameback/dist/cli/index.js" "serve" "--root" "/data/My Projects %%h $$HOME"');
    expect(systemdQuote('a"b\\c')).toBe('"a\\"b\\\\c"');
  });
  it("restarts on failure forever with a delay, never giving up", () => {
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain(`RestartSec=${RESTART_DELAY_SECONDS}`);
    expect(unit).toContain("StartLimitIntervalSec=0");
    expect(unit).toContain("WantedBy=default.target");
  });
  it("logs to a private file", () => {
    expect(unit).toContain("UMask=0077");
    expect(unit).toContain(`StandardError=append:${spec.logFile}`);
  });
  it("round-trips root, port and share", () => {
    expect(parseServiceFile("linux", unit)).toEqual({ root: "/data/My Projects %h $HOME", port: 4747, share: "tailscale" });
  });
});

/** Reads a rendered unit back the way systemd words it: one directive per line, quoted values unescaped. */
function directives(unit: string, key: string): string[] {
  return unit.split("\n").filter((l) => l.startsWith(`${key}=`)).map((l) => l.slice(key.length + 1));
}
function unquote(v: string): string {
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(v);
  if (!m) throw new Error(`not one quoted word: ${v}`);
  return m[1].replace(/\\(.)/g, "$1").replace(/%%/g, "%");
}

describe("systemd unit injection", () => {
  const hostile = ['/o"pt/a\\nb/bin/node', '/x" "LD_PRELOAD=/evil/bin/node', "/p%h/bin/node"];
  for (const node of hostile) {
    it(`keeps ${JSON.stringify(node)} inside its own value`, () => {
      const unit = buildSystemdUnit({ ...spec, node, pathDirs: [path.dirname(node)] });
      const env = directives(unit, "Environment");
      expect(env).toHaveLength(2); // FRAMEBACK_SERVICE and PATH, never an injected third
      expect(env[0]).toBe("FRAMEBACK_SERVICE=1");
      expect(unquote(env[1])).toBe(`PATH=${[...new Set([path.dirname(node), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":")}`);
      expect(directives(unit, "ExecStart")).toHaveLength(1);
      expect(unit.split("\n").every((l) => l === "" || /^(\[.*\]|#.*|[A-Za-z]+=.*)$/.test(l))).toBe(true);
      expect(parseServiceFile("linux", unit).root).toBe(spec.root);
    });
  }
  it("rejects line breaks and control characters anywhere in a value", () => {
    for (const bad of ["/a\nExecStartPre=/evil", "/a\rb", "/a\u0000b"]) {
      expect(() => buildSystemdUnit({ ...spec, node: bad })).toThrow(/control characters/);
      expect(() => buildSystemdUnit({ ...spec, pathDirs: [bad] })).toThrow(/control characters/);
      expect(() => buildSystemdUnit({ ...spec, logFile: bad })).toThrow(/control characters/);
      expect(() => buildPlist({ ...spec, root: bad })).toThrow(/control characters/);
    }
  });
  it("escapes % in the log path and refuses quotes or backslashes in it", () => {
    const unit = buildSystemdUnit({ ...spec, logFile: "/home/100%/.local/state/frameback/service.log" });
    expect(directives(unit, "StandardOutput")).toEqual(["append:/home/100%%/.local/state/frameback/service.log"]);
    expect(directives(unit, "StandardError")).toEqual(directives(unit, "StandardOutput"));
    expect(() => buildSystemdUnit({ ...spec, logFile: '/h/"x"/s.log' })).toThrow(/quotes or backslashes/);
    expect(() => buildSystemdUnit({ ...spec, logFile: "/h/a\\b/s.log" })).toThrow(/quotes or backslashes/);
  });
  it("install refuses a home with a line break and writes nothing", async () => {
    const { env, calls } = fake("linux");
    const root = mkdtempSync(path.join(tmp, "root-"));
    await expect(installService({ root }, { ...env, home: "/home/a\nb" })).rejects.toThrow(/control characters/);
    expect(calls).toEqual([]);
  });
});

describe("argument validation", () => {
  it("accepts ports 1-65535 only", () => {
    expect(validatePort(4747)).toBe(4747);
    for (const bad of [0, -1, 65536, 1.5, NaN]) expect(() => validatePort(bad)).toThrow(/--port/);
  });
  it("accepts tailscale, lan or nothing", () => {
    expect(validateShare(undefined)).toBeUndefined();
    expect(validateShare("lan")).toBe("lan");
    expect(() => validateShare("internet")).toThrow(/--share/);
  });
});

// A fake machine: records every launchctl/systemctl call, touches only a temp home.
function fake(platform: NodeJS.Platform, results: Record<string, Partial<RunResult>> = {}) {
  const home = mkdtempSync(path.join(tmp, "home-"));
  const calls: string[] = [];
  const lines: string[] = [];
  const env: ServiceEnv = {
    platform,
    home,
    uid: 501,
    node: "/opt/node/bin/node",
    entry: "/opt/frameback/dist/cli/index.js",
    log: (l) => lines.push(l),
    run: async (cmd, args) => {
      const line = `${cmd} ${args.join(" ")}`;
      calls.push(line);
      const hit = Object.keys(results).find((k) => line.startsWith(k));
      return { code: 0, stdout: "", stderr: "", ...(hit ? results[hit] : {}) };
    },
  };
  return { env, calls, lines, home };
}

describe("installService", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmp, "root-"));
  });

  it("macOS: writes the plist, a 0600 log, bootstraps; a repeat updates in place", async () => {
    const { env, calls, lines, home } = fake("darwin");
    await installService({ root, share: "tailscale", port: 4800 }, env);
    const { file, logFile } = servicePaths("darwin", home);
    expect(readFileSync(file, "utf8")).toContain("<string>4800</string>");
    expect(statSync(logFile).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(logFile)).mode & 0o777).toBe(0o700);
    expect(calls).toEqual([`launchctl bootout gui/501/${SERVICE_LABEL}`, `launchctl bootstrap gui/501 ${file}`]);
    expect(lines[0]).toMatch(/installed and started/);
    await installService({ root, share: "lan", port: 4801 }, env);
    expect(lines.find((l) => /updated and started/.test(l))).toBeTruthy();
    expect(readFileSync(file, "utf8")).toContain("<string>4801</string>");
    expect(readFileSync(file, "utf8").match(/<key>Label<\/key>/g)).toHaveLength(1);
  });

  it("Linux: writes the unit, reloads, enables and restarts (so a repeat updates)", async () => {
    const { env, calls, home } = fake("linux");
    await installService({ root }, env);
    const { file, logFile } = servicePaths("linux", home);
    expect(existsSync(file)).toBe(true);
    expect(statSync(logFile).mode & 0o777).toBe(0o600);
    expect(calls).toEqual(["systemctl --user daemon-reload", "systemctl --user enable frameback.service", "systemctl --user restart frameback.service"]);
  });

  it("--live-trial is kept in the service file, shown by status, and a reinstall without it removes it", async () => {
    for (const platform of ["darwin", "linux"] as const) {
      const { env, lines, home } = fake(platform);
      const { file } = servicePaths(platform, home);
      await installService({ root, liveTrial: true }, env);
      expect(readFileSync(file, "utf8")).toContain("--live-trial");
      expect(parseServiceFile(platform, readFileSync(file, "utf8")).liveTrial).toBe(true);
      lines.length = 0;
      await printStatus(env);
      expect(lines.join("\n")).toMatch(/live:\s+on/);
      await installService({ root }, env);
      expect(readFileSync(file, "utf8")).not.toContain("--live-trial");
      lines.length = 0;
      await printStatus(env);
      expect(lines.join("\n")).toMatch(/live:\s+off/);
    }
  });

  it("tightens an existing world-readable log", async () => {
    const { env, home } = fake("darwin");
    const { logFile } = servicePaths("darwin", home);
    mkdirSync(path.dirname(logFile), { recursive: true });
    writeFileSync(logFile, "old", { mode: 0o644 });
    await installService({ root }, env);
    expect(statSync(logFile).mode & 0o777).toBe(0o600);
  });

  it("other platforms: clear message, nothing written or run", async () => {
    const { env, calls, home } = fake("win32");
    await expect(installService({ root }, env)).rejects.toThrow(/not supported, nothing was installed/);
    expect(calls).toEqual([]);
    expect(existsSync(path.join(home, "Library"))).toBe(false);
  });

  it("rejects bad arguments before touching anything", async () => {
    const { env, calls, home } = fake("darwin");
    await expect(installService({}, env)).rejects.toThrow(/--root/);
    await expect(installService({ root: path.join(root, "missing") }, env)).rejects.toThrow(/not a directory/);
    await expect(installService({ root, port: 70000 }, env)).rejects.toThrow(/--port/);
    await expect(installService({ root, share: "wan" as never }, env)).rejects.toThrow(/--share/);
    await expect(installService({ root }, { ...env, uid: 0 })).rejects.toThrow(/not as root/);
    expect(calls).toEqual([]);
    expect(existsSync(path.join(home, "Library"))).toBe(false);
  });

  it("does not turn a failed launchctl into success", async () => {
    const { env } = fake("darwin", { "launchctl bootstrap": { code: 5, stderr: "Bootstrap failed: 5" } });
    await expect(installService({ root }, env)).rejects.toThrow(/Bootstrap failed/);
  });
});

describe("status and uninstall", () => {
  it("reports not installed when there is no file", async () => {
    const { env, lines } = fake("darwin");
    expect((await serviceStatus(env)).installed).toBe(false);
    await printStatus(env);
    expect(lines[0]).toMatch(/not installed/);
  });

  it("macOS: installed and running, with port, root and logs", async () => {
    const root = mkdtempSync(path.join(tmp, "root-"));
    const { env, lines, home } = fake("darwin", { "launchctl print": { stdout: "state = running\n\tpid = 4242\n" } });
    await installService({ root, port: 4900 }, env);
    lines.length = 0;
    await printStatus(env);
    const text = lines.join("\n");
    expect(text).toMatch(/installed, running \(pid 4242\)/);
    expect(text).toContain("4900");
    expect(text).toContain(await import("node:fs/promises").then((f) => f.realpath(root)));
    expect(text).toContain(servicePaths("darwin", home).logFile);
  });

  it("Linux: not running is said plainly", async () => {
    const root = mkdtempSync(path.join(tmp, "root-"));
    const { env } = fake("linux", { "systemctl --user is-active": { code: 3, stdout: "inactive\n" } });
    await installService({ root }, env);
    const s = await serviceStatus(env);
    expect(s).toMatchObject({ installed: true, running: false });
  });

  it("uninstall stops it, removes only the service file and leaves logs, devices and projects", async () => {
    const root = mkdtempSync(path.join(tmp, "root-"));
    const { env, calls, home, lines } = fake("darwin");
    const devices = path.join(home, ".frameback", "devices.json");
    mkdirSync(path.dirname(devices), { recursive: true });
    writeFileSync(devices, "[]");
    await installService({ root }, env);
    calls.length = 0;
    await uninstallService(env);
    const { file, logFile } = servicePaths("darwin", home);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(logFile)).toBe(true);
    expect(existsSync(devices)).toBe(true);
    expect(existsSync(root)).toBe(true);
    expect(calls).toEqual([`launchctl bootout gui/501/${SERVICE_LABEL}`]);
    lines.length = 0;
    await uninstallService(env);
    expect(lines[0]).toMatch(/not installed/);
  });

  it("Linux uninstall disables, removes and reloads", async () => {
    const root = mkdtempSync(path.join(tmp, "root-"));
    const { env, calls } = fake("linux");
    await installService({ root }, env);
    calls.length = 0;
    await uninstallService(env);
    expect(calls).toEqual(["systemctl --user disable --now frameback.service", "systemctl --user daemon-reload"]);
  });
});
