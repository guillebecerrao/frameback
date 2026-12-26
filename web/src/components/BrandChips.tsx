import type { ProjectBrands } from "@core/brands";
import { brandText, ROLE_LABEL } from "../lib/brands";

/**
 * BL-165: the brands of the project (`marcas` of proyecto.json) with their role, and what does not look right (warnings,
 * never errors). Ids and roles only: Frameback keeps no brand data. `compact` (the review): one line that scrolls sideways.
 */
export function BrandChips({ brands, compact = false }: { brands: ProjectBrands | null | undefined; compact?: boolean }) {
  if (!brands || (!brands.brands.length && !brands.warnings.length)) return null;
  return (
    <div className={`brand-row${compact ? " compact" : ""}`} data-brands>
      <span className="brand-title">Brands</span>
      {brands.brands.map((b) => (
        <span key={b.id} className={`brand-chip ${b.papel}`} title={`${ROLE_LABEL[b.papel]}${b.persona ? ` · goes with speaker ${b.persona}` : ""}`} data-brand={b.id}>
          {brandText(b)}{b.persona ? <span className="brand-persona"> · {b.persona}</span> : null}
        </span>
      ))}
      {compact && brands.warnings.length > 0
        ? <span className="brand-warn" role="note" title={brands.warnings.join("\n")} aria-label={brands.warnings.join(". ")} data-brand-warning>⚠ {brands.warnings.length === 1 ? brands.warnings[0] : `${brands.warnings.length} warnings`}</span>
        : brands.warnings.map((w) => <span key={w} className="brand-warn" role="note" data-brand-warning>{w}</span>)}
    </div>
  );
}
