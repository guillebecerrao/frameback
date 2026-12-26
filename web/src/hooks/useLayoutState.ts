import { useCallback, useEffect, useRef, useState } from "react";
import { clampRatio, RATIO_DEFAULT, readLayout, writeLayout, type LayoutMode, type LayoutState } from "../lib/layout";

/**
 * Script layout (mode + divider ratio), remembered per browser. Nothing is written until the viewer changes
 * something, so the default (split when the video has a script) keeps following the data until then.
 */
export function useLayoutState(hasScript: boolean) {
  const [state, setState] = useState<LayoutState>(() => readLayout(hasScript));
  const touched = useRef(false);

  useEffect(() => { if (touched.current) writeLayout(state); }, [state]);

  const apply = useCallback((next: LayoutState) => {
    touched.current = true;
    setState((s) => (s.mode === next.mode && s.ratio === next.ratio ? s : { mode: next.mode, ratio: clampRatio(next.ratio) }));
  }, []);
  const setMode = useCallback((mode: LayoutMode) => {
    touched.current = true;
    setState((s) => (s.mode === mode ? s : { ...s, mode }));
  }, []);
  const setRatio = useCallback((ratio: number) => {
    touched.current = true;
    setState((s) => ({ ...s, ratio: clampRatio(ratio) }));
  }, []);
  const resetRatio = useCallback(() => setRatio(RATIO_DEFAULT), [setRatio]);

  return { ...state, apply, setMode, setRatio, resetRatio };
}
