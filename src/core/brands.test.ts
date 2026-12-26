/** BL-165: the brands of a project in proyecto.json (PROTOCOL §9.1). Made-up brand ids only (public repository). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseBrands, readProjectBrands, withSpeakerWarnings } from "./brands.js";
import { parseManifest } from "./project.js";

let tmp: string;
beforeAll(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-brands-")); });
afterAll(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

const manifest = (marcas: unknown) => ({ schemaVersion: 1, kind: "frameback.project", marcas });

describe("brands of a project", () => {
  it("reads id, role and persona, in order", () => {
    const b = parseBrands(manifest([{ id: "show-alpha", papel: "principal" }, { id: "studio-beta", papel: "presenta" }, { id: "host-one", papel: "apoyo", persona: "host" }]));
    expect(b.brands).toEqual([{ id: "show-alpha", papel: "principal" }, { id: "studio-beta", papel: "presenta" }, { id: "host-one", papel: "apoyo", persona: "host" }]);
    expect(b.warnings).toEqual([]);
  });

  it("no brands: nothing to show, nothing to warn", () => {
    expect(parseBrands(manifest(undefined))).toEqual({ brands: [], warnings: [] });
    expect(parseBrands({ schemaVersion: 1, kind: "frameback.project" })).toEqual({ brands: [], warnings: [] });
  });

  it("warns, never refuses: no principal, two principals, a bad entry, a repeated id", () => {
    expect(parseBrands(manifest([{ id: "studio-beta", papel: "apoyo" }])).warnings).toEqual(["no brand is the principal one"]);
    expect(parseBrands(manifest([{ id: "a-one", papel: "principal" }, { id: "b-two", papel: "principal" }])).warnings).toEqual(["2 brands are principal (a-one, b-two): one should be"]);
    const b = parseBrands(manifest([{ id: "show-alpha", papel: "principal" }, { id: "x", papel: "jefe" }, "nope", { id: "show-alpha", papel: "apoyo" }]));
    expect(b.brands).toEqual([{ id: "show-alpha", papel: "principal" }]);
    expect(b.warnings).toEqual(["brand 2 ignored: papel must be principal, presenta or apoyo", "brand 3 ignored: not an object with id and papel", "brand 4 ignored: the id show-alpha is repeated"]);
    expect(parseBrands(manifest("show-alpha")).warnings).toEqual(["marcas ignored: not a list"]);
  });

  it("keeps the brands and unknown keys when the manifest is read (it stays valid)", () => {
    const m = parseManifest(JSON.stringify({ ...manifest([{ id: "x", papel: "jefe", color: "red" }]), futureKey: { a: 1 } }));
    expect(m.ok).toBe(true);
    if (m.ok) expect((m.manifest as Record<string, unknown>).marcas).toEqual([{ id: "x", papel: "jefe", color: "red" }]);
    if (m.ok) expect((m.manifest as Record<string, unknown>).futureKey).toEqual({ a: 1 });
  });

  it("warns when a persona matches no speaker of the video", () => {
    const b = parseBrands(manifest([{ id: "show-alpha", papel: "principal" }, { id: "host-one", papel: "apoyo", persona: "host" }, { id: "guest-two", papel: "apoyo", persona: "guest-2" }]));
    expect(withSpeakerWarnings(b, new Set(["host", "guest"])).warnings).toEqual(['guest-two goes with "guest-2", which is no speaker of this video']);
    expect(withSpeakerWarnings(b, null).warnings).toEqual([]); // no speakers known: nothing to compare
  });

  it("reads them from the project folder of a video", async () => {
    const root = path.join(tmp, "p1");
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, "proyecto.json"), JSON.stringify(manifest([{ id: "show-alpha", papel: "principal" }])));
    expect((await readProjectBrands(root))?.brands).toEqual([{ id: "show-alpha", papel: "principal" }]);
    expect(await readProjectBrands(path.join(tmp, "none"))).toBeNull();
  });
});
