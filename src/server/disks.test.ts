/** EP-009 (BL-147): the list of disks, from what the system's commands say. Nothing here looks at the real ones. */
import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ask, diskView, findDisk, macDisks, noDisks, type Ask } from "./disks.js";
import { startServer } from "./index.js";
import { call, makeLab } from "./space.fixture.js";

const plist = (o: Record<string, string | boolean>) => Object.entries(o).map(([k, v]) => `<key>${k}</key>\n\t${typeof v === "boolean" ? `<${v}/>` : `<string>${v}</string>`}`).join("\n");
const TABLE = [
  "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
  "/dev/disk9s1 on /Volumes/Back up (1) (exfat, local, nodev, nosuid, noowners)",
  "/dev/disk8s1 on /Volumes/Tool (hfs, local, nodev, read-only)",
  "/dev/disk7s2 on /Volumes/Time (apfs, local, nodev)",
  "/dev/disk6s2 on /Volumes/OldTime (hfs, local, nodev)",
  "/dev/disk5s1 on /Volumes/Hidden (apfs, local, nobrowse)",
  "//user@server/share on /Volumes/Office (smbfs, nodev, nosuid)",
  "//user@server/dead on /Volumes/Dead (smbfs, nodev, nosuid)",
].join("\n");
const fake = (seen: string[] = []): Ask => async (cmd, args) => {
  seen.push([cmd, ...args].join(" "));
  const at = args.at(-1)!;
  if (cmd === "/sbin/mount") return TABLE;
  if (cmd === "/usr/bin/tmutil") return "<key>MountPoint</key>\n<string>/Volumes/Time</string>";
  if (cmd === "/usr/bin/stat") return at.startsWith("/Volumes/Dead") || (at.endsWith("Backups.backupdb") && !at.includes("OldTime")) ? "" : "2";
  if (at.includes("Back up")) return plist({ VolumeUUID: "AAAAAAAA-0000-0000-0000-000000000001", Internal: false, WritableVolume: true, BusProtocol: "USB" });
  return plist({ VolumeUUID: "AAAAAAAA-0000-0000-0000-000000000002", Internal: false, WritableVolume: at !== "/Volumes/Tool", BusProtocol: at === "/Volumes/Tool" ? "Disk Image" : "USB" });
};

describe("the disks of a Mac", () => {
  it("tells an external disk, the network, an image and Time Machine apart", async () => {
    const list = await macDisks(fake()).list();
    expect(list.map((d) => [d.name, d.kind, d.readOnly, !!d.problem])).toEqual([
      ["This Mac", "internal", false, false], ["Back up (1)", "external", false, false], ["Tool", "image", true, false], ["Time", "external", false, true],
      ["OldTime", "external", false, true], ["Office", "network", false, false], ["Dead", "network", false, true],
    ]);
    expect(list.find((d) => d.name === "Time")!.problem).toMatch(/Time Machine/);
    expect(list.find((d) => d.name === "Dead")!.problem).toMatch(/does not answer/);
  });

  it("one that does not answer is never touched, nor usable", async () => {
    const disks = macDisks(fake());
    const dead = (await disks.list()).find((d) => d.name === "Dead")!;
    expect(await diskView(dead)).toMatchObject({ free: null, problem: expect.stringMatching(/does not answer/) });
    await expect(findDisk(disks, dead.id)).rejects.toMatchObject({ code: "disk_gone" });
  });

  it("a command that hangs is left behind after its time", async () => {
    const t = Date.now();
    expect(await ask("/bin/sleep", ["20"], 200)).toBe("");
    expect(Date.now() - t).toBeLessThan(5000);
  });

  it("a test that forgets to bring its own disks fails instead of reading the real ones, and the server takes them", async () => {
    await expect(noDisks.list()).rejects.toThrow(/space.disks/);
    const src = path.join(import.meta.dirname, "..");
    for (const f of await fs.readdir(src, { recursive: true })) // the real ones: only the program itself
      if (f.endsWith(".ts") && !f.startsWith("cli/") && f !== "server/disks.ts" && f !== "server/disks.test.ts") expect(await fs.readFile(path.join(src, f), "utf8"), f).not.toContain("systemDisks");
    const lab = await makeLab();
    await lab.manifest({});
    const s = await startServer({ port: 0, serveWeb: false, root: lab.root, space: { trash: lab.trash, disks: { unavailable: () => null, list: async () => [{ id: "d", name: "Mine", kind: "external", readOnly: false, path: lab.tmp }] } } });
    try {
      const r = await call(s.port, "GET", "/api/archive/disks?path=2026-11-20_demo_calle");
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.disks.map((d: { name: string }) => d.name)).toEqual(["Mine"]);
    } finally {
      await s.close();
      await lab.close();
    }
  });
});
