import { describe, expect, it } from "vitest";
import { detectNetwork, detectTailscale, NoTailscaleError } from "./share.js";

type Ifaces = ReturnType<typeof import("node:os").networkInterfaces>;
const v4 = (address: string, internal = false) => ({ address, family: "IPv4" as const, internal, netmask: "255.255.255.255", mac: "", cidr: null });
const noCli = async () => null;
const bins = ["a", "b"];

describe("detectTailscale (BL-099 rework 2)", () => {
  it("uses the CLI JSON first (with the MagicDNS name)", async () => {
    const json = JSON.stringify({ BackendState: "Running", Self: { DNSName: "Mac.tail1.ts.net.", TailscaleIPs: ["100.64.0.10", "fd7a:115c:a1e0::1"] } });
    const ts = await detectTailscale(async () => json, () => ({}) as Ifaces, bins);
    expect(ts).toEqual({ dnsName: "mac.tail1.ts.net", ips: ["100.64.0.10"] });
  });

  it("CLI absent + tunnel interface with a Tailscale address: detected, no dnsName", async () => {
    const ifaces = { utun4: [v4("100.64.0.10")], en0: [v4("192.168.1.5")] } as Ifaces;
    expect(await detectTailscale(noCli, () => ifaces, bins)).toEqual({ ips: ["100.64.0.10"] });
    expect(await detectTailscale(noCli, () => ({ tailscale0: [v4("100.90.1.2")] }) as Ifaces, bins)).toEqual({ ips: ["100.90.1.2"] });
  });

  it("CLI prints text with exit 0 (the launchd failure): falls back to the interfaces", async () => {
    const text = async () => "The Tailscale GUI failed to start: The operation couldn’t be completed. (Tailscale.CLIError error 3.)\n";
    const ts = await detectTailscale(text, () => ({ utun3: [v4("100.64.0.10")] }) as Ifaces, bins);
    expect(ts?.ips).toEqual(["100.64.0.10"]);
  });

  it("a 100.64/10 address on a non-tunnel interface (CGNAT ISP) is NOT Tailscale", async () => {
    const ifaces = { en0: [v4("100.70.1.2")], eth0: [v4("100.100.1.1")] } as Ifaces;
    expect(await detectTailscale(noCli, () => ifaces, bins)).toBeNull();
  });

  it("a tunnel interface with a non-Tailscale address (other VPN) is ignored", async () => {
    expect(await detectTailscale(noCli, () => ({ utun2: [v4("10.8.0.2"), v4("100.128.0.1")] }) as Ifaces, bins)).toBeNull();
  });

  it("the CLI saying Tailscale is stopped wins over a stale interface", async () => {
    const stopped = async () => JSON.stringify({ BackendState: "Stopped", Self: { TailscaleIPs: ["100.64.0.10"] } });
    expect(await detectTailscale(stopped, () => ({ utun4: [v4("100.64.0.10")] }) as Ifaces, bins)).toBeNull();
  });

  it("no CLI and no interface: null, and --share tailscale throws NoTailscaleError", async () => {
    expect(await detectTailscale(noCli, () => ({}) as Ifaces, bins)).toBeNull();
    await expect(detectNetwork("tailscale", () => detectTailscale(noCli, () => ({}) as Ifaces, bins))).rejects.toBeInstanceOf(NoTailscaleError);
  });

  it("the interface path listens and accepts only the Tailscale address (plus loopback by the server), never the LAN", async () => {
    const ifaces = { utun4: [v4("100.64.0.10")], en0: [v4("192.168.1.5")] } as Ifaces;
    const net = await detectNetwork("tailscale", () => detectTailscale(noCli, () => ifaces, bins));
    expect(net.listen).toEqual(["100.64.0.10"]);
    expect(net.accepted).toEqual(["100.64.0.10"]);
  });
});
