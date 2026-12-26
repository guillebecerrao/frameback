/** BL-175: the name of a lane or a group as its fold button, and the thin strip a folded lane becomes. */
import type { ReactNode } from "react";
import { FOLDED_H } from "../lib/lanes";

export function FoldLabel({ name, folded, onToggle, title, what = name, children }: {
  name: string; folded: boolean; onToggle: () => void; title?: string;
  /** what the button says it shows or folds, when the name alone is not clear */
  what?: string;
  /** counts and buttons of the lane, on the right */
  children?: ReactNode;
}) {
  return (
    <div className="lane-label fold-label" title={title ?? name}>
      <button type="button" className="mc-fold" aria-expanded={!folded} aria-label={`${folded ? "Show" : "Fold"} ${what}`} onClick={onToggle}>
        <span className="mc-chev" aria-hidden>{folded ? "▸" : "▾"}</span>
        <span className="mc-name">{name}</span>
      </button>
      {children}
    </div>
  );
}

/** A folded lane: its name, and `children` as the marks of where there is something. A click on it still seeks. */
export function FoldedLane({ name, className, gutter, onToggle, onClick, children }: {
  name: string; className: string; gutter: number; onToggle: () => void; onClick: (clientX: number) => void; children: ReactNode;
}) {
  return (
    <div className={`lane ${className} folded`} style={{ height: FOLDED_H }}>
      <FoldLabel name={name} folded onToggle={onToggle} />
      <div className="lane-track mc-track" style={{ left: gutter }} onClick={(e) => onClick(e.clientX)}>{children}</div>
    </div>
  );
}
