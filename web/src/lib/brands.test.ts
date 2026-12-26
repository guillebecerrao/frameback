import { describe, expect, it } from "vitest";
import { brandOfSpeaker, brandText, ROLE_LABEL } from "./brands";

const brands = { brands: [{ id: "show-alpha", papel: "principal" as const }, { id: "studio-beta", papel: "presenta" as const }, { id: "host-one", papel: "apoyo" as const, persona: "host" }], warnings: [] };

describe("brands in the UI (BL-165)", () => {
  it("names each role", () => {
    expect(ROLE_LABEL).toEqual({ principal: "Main", presenta: "Presents", apoyo: "Support" });
    expect(brandText(brands.brands[0])).toBe("show-alpha · Main");
    expect(brandText(brands.brands[2])).toBe("host-one · Support");
  });

  it("finds the brand of a speaker lane", () => {
    expect(brandOfSpeaker(brands, "host")?.id).toBe("host-one");
    expect(brandOfSpeaker(brands, "guest")).toBeNull();
    expect(brandOfSpeaker(null, "host")).toBeNull();
  });
});
