import { useEffect, useRef, useState } from "react";
import { COARSE_QUERY, decidePhoneLandscape, type LayoutInput } from "../lib/layout";

export interface PhoneLayout { landscape: boolean; keyboardOpen: boolean; w: number; h: number }

const isTextField = (el: Element | null) =>
  !!el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.tagName === "SELECT" || (el as HTMLElement).isContentEditable);

function read(previous: boolean): PhoneLayout {
  const vv = window.visualViewport;
  const keyboardOpen = isTextField(document.activeElement) || (!!vv && window.innerHeight - vv.height - vv.offsetTop > 80);
  const legacy = (window as unknown as { orientation?: number }).orientation;
  const input: LayoutInput = {
    orientationType: window.screen?.orientation?.type ?? null,
    legacyAngle: typeof legacy === "number" ? legacy : null,
    viewportW: window.innerWidth,
    viewportH: window.innerHeight,
    coarse: typeof matchMedia === "function" && matchMedia(COARSE_QUERY).matches,
    keyboardOpen,
    previous,
  };
  return { landscape: decidePhoneLandscape(input), keyboardOpen, w: window.innerWidth, h: window.innerHeight };
}

/** Phone orientation by device (not by viewport shape) plus keyboard state; see `decidePhoneLandscape`. */
export function usePhoneLayout(): PhoneLayout {
  const prev = useRef(false);
  const [state, setState] = useState<PhoneLayout>(() => read(false));
  useEffect(() => {
    const update = () => {
      const next = read(prev.current);
      prev.current = next.landscape;
      setState((s) => (s.landscape === next.landscape && s.keyboardOpen === next.keyboardOpen && s.w === next.w && s.h === next.h ? s : next));
    };
    update();
    const vv = window.visualViewport;
    const orient = window.screen?.orientation;
    window.addEventListener("resize", update);
    window.addEventListener("orientationchange", update);
    document.addEventListener("focusin", update);
    document.addEventListener("focusout", update);
    vv?.addEventListener("resize", update);
    orient?.addEventListener?.("change", update);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", update);
      document.removeEventListener("focusin", update);
      document.removeEventListener("focusout", update);
      vv?.removeEventListener("resize", update);
      orient?.removeEventListener?.("change", update);
    };
  }, []);
  return state;
}
