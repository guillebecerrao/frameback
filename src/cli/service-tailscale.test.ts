import { describe, expect, it, vi } from "vitest";
import { NoTailscaleError, detectNetwork } from "../server/share.js";

// startServer is replaced by what it does when Tailscale is down: detectNetwork("tailscale") throws.
vi.mock("../server/index.js", async (orig) => ({
  ...(await orig<typeof import("../server/index.js")>()),
  startServer: vi.fn(async (o: { share?: "lan" | "tailscale" }) => {
    await detectNetwork(o.share ?? "lan", async () => null);
    throw new Error("unreachable: a server must not start without Tailscale");
  }),
}));

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer } from "../server/index.js";
import { serveCommand } from "./serve.js";

describe("serve --share tailscale without Tailscale (what the service manager retries)", () => {
  it("detectNetwork refuses, it does not fall back to the LAN", async () => {
    await expect(detectNetwork("tailscale", async () => null)).rejects.toBeInstanceOf(NoTailscaleError);
  });

  it("serveCommand rejects, so the CLI action sets a non-zero exit code and no server is left running", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "fb-svc-ts-"));
    try {
      await expect(serveCommand({ root, port: 47911, open: false, share: "tailscale" })).rejects.toBeInstanceOf(NoTailscaleError);
      expect(startServer).toHaveBeenCalledTimes(1);
      expect(vi.mocked(startServer).mock.calls[0][0]).toMatchObject({ share: "tailscale" }); // never downgraded to "lan"
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
