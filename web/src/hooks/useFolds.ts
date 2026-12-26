/** BL-175: which lanes are folded, remembered on this device. One per timeline, handed to its lanes. */
import { useCallback, useState } from "react";
import { readAnimRow, saveAnimRow } from "../lib/animations";
import { foldId, withFolded } from "../lib/lanes";
import { readCollapsed, saveCollapsed } from "../lib/multicam";

export interface Folds {
  folded: (id: string) => boolean;
  set: (ids: readonly string[], folded: boolean) => void;
  toggle: (id: string) => void;
}

/**
 * The Animations lane has one saved state, the same the "Animations" button shows (BL-079): off = folded here, hidden on
 * the phone, so the button and the lane's fold can never disagree.
 */
export function useFolds(): Folds {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [animOn, setAnimOn] = useState(readAnimRow);
  const set = useCallback((ids: readonly string[], value: boolean) => {
    if (ids.includes(foldId.animations)) { setAnimOn(!value); saveAnimRow(!value); }
    const rest = ids.filter((id) => id !== foldId.animations);
    if (!rest.length) return;
    setCollapsed((c) => {
      const next = withFolded(c, rest, value);
      saveCollapsed(next);
      return next;
    });
  }, []);
  const folded = (id: string) => (id === foldId.animations ? !animOn : collapsed.has(id));
  return { folded, set, toggle: (id) => set([id], !folded(id)) };
}
