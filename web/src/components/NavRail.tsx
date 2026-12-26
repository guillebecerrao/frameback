import { onLinkClick } from "../lib/routes";
import type { NavItem } from "./AppShell";

/** Left rail (>= 701 px): 72 px with labels from 1101 px, 56 px icon-only below (`aria-label` + tooltip). */
export function NavRail({ items, wide }: { items: NavItem[]; wide: boolean }) {
  return (
    <nav className={`nav-rail${wide ? " wide" : ""}`} aria-label="Sections">
      {items.map((it) => (
        <a
          key={it.id}
          className="nav-item"
          href={it.href}
          aria-current={it.current ? "page" : undefined}
          aria-label={it.label}
          title={wide ? undefined : it.label}
          onClick={(e) => onLinkClick(e, it.href)}
        >
          <it.icon />
          {wide && <span className="nav-label">{it.label}</span>}
          {it.pending && <i className="nav-dot" aria-hidden />}
        </a>
      ))}
    </nav>
  );
}
