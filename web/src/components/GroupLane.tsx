/**
 * BL-175 — the header row of a group of lanes. Folding it collapses the group into this one row: the marks of all its
 * lanes on one strip, in their own colours.
 */
import type { CSSProperties } from "react";
import type { GroupId } from "../lib/lanes";
import { FoldLabel } from "./FoldLabel";

export interface GroupMark {
  key: string; start: number; end: number;
  className: string;
  /** colour (`--mark-color`) or hue (`--hue`) of the lane it comes from, when the class does not say it */
  color?: string; hue?: number;
  /** a comment or a change keeps its click */
  onClick?: () => void; title?: string;
}

export function GroupLane({ id, label, folded, onToggle, gutter, pps, marks, onSeek }: {
  id: GroupId; label: string; folded: boolean; onToggle: () => void; gutter: number; pps: number;
  /** what is on screen, in drawing order; only asked for while folded */
  marks: GroupMark[];
  onSeek: (clientX: number) => void;
}) {
  return (
    <div className={`lane lane-group${folded ? " folded-group" : ""}`} data-group={id}>
      <FoldLabel name={label} what={`${label} group`} folded={folded} onToggle={onToggle} />
      {folded && (
        <div className="lane-track mc-track" style={{ left: gutter }} onClick={(e) => onSeek(e.clientX)}>
          {marks.map((m) => {
            const style = {
              left: m.start * pps, width: m.end > m.start ? Math.max(2, (m.end - m.start) * pps) : undefined,
              ...(m.color ? { "--mark-color": m.color } : {}), ...(m.hue != null ? { "--hue": m.hue } : {}),
            } as CSSProperties;
            return m.onClick
              ? <button key={m.key} type="button" className={m.className} style={style} title={m.title} aria-label={m.title} onClick={(e) => { e.stopPropagation(); m.onClick!(); }} />
              : <i key={m.key} className={m.className} style={style} />;
          })}
        </div>
      )}
    </div>
  );
}
