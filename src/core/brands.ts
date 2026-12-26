/**
 * BL-165 — the brands of a project (PROTOCOL §9.1): `proyecto.json` may carry
 * `marcas: [{id, papel: "principal" | "presenta" | "apoyo", persona?}]`. Frameback only shows them (project, review, the
 * lane of the speaker a brand goes with) and warns; it never refuses a manifest for them, never rewrites them, stores
 * no brand data (colours, logos, accounts) and never reads the editing skill's profiles. Unknown keys of a brand are
 * left in the file and not shown.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { MANIFEST_FILES, MAX_MANIFEST_BYTES, parseManifest } from "./project.js";

export const BRAND_ROLES = ["principal", "presenta", "apoyo"] as const;
export type BrandRole = (typeof BRAND_ROLES)[number];

/** One brand as Frameback shows it. `persona` = a speaker id (`multicam.speakers[].id` / `meta.speaker`). */
export interface ProjectBrand {
  id: string;
  papel: BrandRole;
  persona?: string;
}

export interface ProjectBrands {
  brands: ProjectBrand[];
  /** what does not look right; never blocks anything */
  warnings: string[];
}

export const MAX_BRANDS = 20;
const Slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,59}$/);
const Brand = z.looseObject({ id: Slug, papel: z.enum(BRAND_ROLES), persona: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).optional() });

/** The brands of a parsed manifest (or any object with `marcas`), with warnings. Never throws. */
export function parseBrands(manifest: unknown): ProjectBrands {
  const raw = (manifest as { marcas?: unknown } | null)?.marcas;
  if (raw == null) return { brands: [], warnings: [] };
  if (!Array.isArray(raw)) return { brands: [], warnings: ["marcas ignored: not a list"] };
  const brands: ProjectBrand[] = [];
  const warnings: string[] = [];
  raw.slice(0, MAX_BRANDS).forEach((entry, i) => {
    const n = i + 1;
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || !("id" in entry) || !("papel" in entry)) {
      warnings.push(`brand ${n} ignored: not an object with id and papel`);
      return;
    }
    const r = Brand.safeParse(entry);
    if (!r.success) {
      const field = String(r.error.issues[0]?.path[0] ?? "");
      warnings.push(field === "papel" ? `brand ${n} ignored: papel must be principal, presenta or apoyo` : `brand ${n} ignored: ${field || "entry"} is not valid`);
      return;
    }
    if (brands.some((b) => b.id === r.data.id)) {
      warnings.push(`brand ${n} ignored: the id ${r.data.id} is repeated`);
      return;
    }
    brands.push({ id: r.data.id, papel: r.data.papel, ...(r.data.persona ? { persona: r.data.persona } : {}) });
  });
  if (raw.length > MAX_BRANDS) warnings.push(`only the first ${MAX_BRANDS} brands are shown`);
  const principal = brands.filter((b) => b.papel === "principal");
  if (brands.length && principal.length === 0) warnings.push("no brand is the principal one");
  if (principal.length > 1) warnings.push(`${principal.length} brands are principal (${principal.map((b) => b.id).join(", ")}): one should be`);
  return { brands, warnings };
}

/** Adds a warning for each `persona` that is no speaker of the video (`speakers` null = not known: no warning). */
export function withSpeakerWarnings(b: ProjectBrands, speakers: Set<string> | null): ProjectBrands {
  if (!speakers) return b;
  const extra = b.brands.filter((x) => x.persona && !speakers.has(x.persona)).map((x) => `${x.id} goes with "${x.persona}", which is no speaker of this video`);
  return extra.length ? { brands: b.brands, warnings: [...b.warnings, ...extra] } : b;
}

/** The brands in the manifest of the project folder `root` (null: no valid manifest there). */
export async function readProjectBrands(root: string): Promise<ProjectBrands | null> {
  for (const f of MANIFEST_FILES) {
    try {
      const file = path.join(root, f);
      const st = await fs.stat(file);
      if (!st.isFile() || st.size > MAX_MANIFEST_BYTES) continue;
      const m = parseManifest(await fs.readFile(file));
      return m.ok ? parseBrands(m.manifest) : null; // an invalid manifest is a project without template (§9.1)
    } catch {
      /* not here, or not JSON */
    }
  }
  return null;
}
