import { describe, expect, it } from "vitest";
import { formatOwnerShare, formatShare } from "./open.js";
import { shareWarning } from "../server/share.js";

const k = "?r=x&key=K";
const ts = { url: `http://studio.example.ts.net:4747/${k}`, kind: "tailscale" as const };
const tsIp = { url: `http://100.64.1.2:4747/${k}`, kind: "tailscale" as const };
const lanName = { url: `http://studio.local:4747/${k}`, kind: "lan" as const };
const lanIp = { url: `http://192.168.1.20:4747/${k}`, kind: "lan" as const };

describe("share output", () => {
  it("recommends the Tailscale IP, not the MagicDNS name, and lists the rest as alternatives", () => {
    const out = formatShare([ts, tsIp, lanName, lanIp]);
    expect(out[2]).toContain("http://100.64.1.2:4747/");
    expect(out[2]).toContain("Tailscale · encrypted");
    const alt = out.slice(out.findIndex((l) => l.startsWith("Other addresses")));
    expect(alt.join("\n")).toContain("studio.example.ts.net");
    expect(alt.join("\n")).toContain("192.168.1.20");
    expect(alt.join("\n")).not.toContain("100.64.1.2");
  });
  it("without Tailscale it recommends the LAN IP", () => {
    expect(formatShare([lanName, lanIp])[2]).toContain("http://192.168.1.20:4747/");
  });
  it("a single link has no alternatives section", () => {
    expect(formatShare([lanIp]).join("\n")).not.toContain("Other addresses");
  });
  it("YOUR link leads, uses the same recommendation, and the reviewer link is labelled optional", () => {
    const own = formatOwnerShare([ts, tsIp, lanIp]);
    expect(own[1]).toMatch(/^YOUR link/);
    expect(own[2]).toContain("100.64.1.2");
    expect(own.join("\n")).not.toMatch(/REVIEWER|reviewer/);
    expect(formatShare([tsIp])[1]).toMatch(/^Optional — REVIEWER link.*SOMEONE ELSE/);
    expect(formatOwnerShare([])).toEqual([]);
  });
  it("the notice follows what was printed", () => {
    expect(shareWarning(12).join("\n")).toMatch(/optional REVIEWER link/);
    const hidden = shareWarning(12, false).join("\n");
    expect(hidden).not.toMatch(/optional REVIEWER/);
    expect(hidden).toMatch(/reviewer link is hidden/);
    expect(shareWarning(12, false, "root").join("\n")).not.toMatch(/reviewer/i);
  });
});
