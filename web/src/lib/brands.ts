/** BL-165: the brands of a project as the UI names them. Pure (brands.test.ts). Frameback shows ids and roles only. */
import type { BrandRole, ProjectBrand, ProjectBrands } from "@core/brands";

export const ROLE_LABEL: Record<BrandRole, string> = { principal: "Main", presenta: "Presents", apoyo: "Support" };

export const brandText = (b: ProjectBrand) => `${b.id} · ${ROLE_LABEL[b.papel]}`;

/** The brand that goes with a speaker (its `persona`), or null. */
export function brandOfSpeaker(brands: ProjectBrands | null | undefined, speaker: string): ProjectBrand | null {
  return brands?.brands.find((b) => b.persona === speaker) ?? null;
}
