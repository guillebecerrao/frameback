import { describe, expect, it } from "vitest";
import { finalPath, isRealDate, pieceId, projectFolderName, slugPart, today } from "./projectName";

describe("project names (BL-067)", () => {
  it("transliterates: accents, ñ, uppercase, spaces, '_' and symbols", () => {
    expect(slugPart("Educación")).toBe("educacion");
    expect(slugPart("Niño en la CALLE")).toBe("nino-en-la-calle");
    expect(slugPart("  IA_marca personal!! ")).toBe("ia-marca-personal");
    expect(slugPart("Über – straße / 2")).toBe("uber-strasse-2");
    expect(slugPart("../../etc")).toBe("etc");
    expect(slugPart("___")).toBe("");
    expect(slugPart("a".repeat(70))).toHaveLength(60);
    expect(slugPart("ab-".repeat(30)).endsWith("-")).toBe(false);
  });

  it("folder name and final path", () => {
    expect(projectFolderName("2026-11-22", "ia", "entrevista-calle")).toBe("2026-11-22_ia_entrevista-calle");
    expect(projectFolderName("2026-02-30", "ia", "x")).toBeNull();
    expect(projectFolderName("2026-11-22", "", "x")).toBeNull();
    expect(projectFolderName("2026-11-22", "IA", "x")).toBeNull();
    expect(finalPath("", "n")).toBe("n/");
    expect(finalPath("clientes/acme", "n")).toBe("clientes/acme/n/");
  });

  it("dates", () => {
    expect(today(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
    expect(isRealDate("2026-11-22")).toBe(true);
    expect(isRealDate("2026-13-01")).toBe(false);
  });

  it("piece ids", () => {
    expect(pieceId("reel", null, "")).toBe("reel");
    expect(pieceId("reel", 2, "Backstage del día")).toBe("reel-2-backstage-del-dia");
    expect(pieceId("yt", 0, "x")).toBeNull();
    expect(pieceId("reel", 2, "")).toBeNull();
    expect(pieceId("story", null, "")).toBeNull();
  });
});
