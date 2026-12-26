import { onLinkClick } from "../lib/routes";
import type { NavItem } from "./AppShell";

/**
 * Bottom bar of the portrait phone (<= 700 px), under the ActionBar. Hidden by CSS with the sheet at `full`, the
 * composer / keyboard open; in landscape it is not rendered at all (the sections move to the `⋯` menu).
 */
export function SectionBar({ items }: { items: NavItem[] }) {
  return (
    <nav className="section-bar" aria-label="Sections">
      {items.map((it) => (
        <a key={it.id} className="nav-item" href={it.href} aria-current={it.current ? "page" : undefined} onClick={(e) => onLinkClick(e, it.href)}>
          <it.icon />
          <span className="nav-label">{it.label}</span>
          {it.pending && <i className="nav-dot" aria-hidden />}
        </a>
      ))}
    </nav>
  );
}
