import { useEffect, useRef, type ReactNode } from "react";

interface ModalProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  /** hide the title bar (e.g. for an image lightbox) */
  bare?: boolean;
}

/**
 * Accessible in-app dialog: Esc and backdrop close it, focus moves in and returns on close.
 *
 * BL-117: focus moves in once, when the dialog opens, and returns once, when it closes. Callers often pass an inline
 * `onClose`; with it in the effect's deps, every parent re-render re-ran the effect (cleanup refocused the field,
 * the new run focused the dialog), and `usePhoneLayout` re-renders the shell on every focusin/focusout: a focus
 * ping-pong that left no text field usable inside the dialog. `onClose` is read through a ref instead.
 */
export function Modal({ title, onClose, children, wide, bare }: ModalProps) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeRef.current();
      } else if (e.key === "Tab" && ref.current) {
        const focusable = ref.current.querySelectorAll<HTMLElement>("button, [href], input, textarea, select, [tabindex]:not([tabindex='-1'])");
        if (focusable.length === 0) return;
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      previous?.focus?.();
    };
  }, []); // once per open: see BL-117 above

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && closeRef.current()}>
      <div className={`modal${wide ? " wide" : ""}${bare ? " bare" : ""}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        {!bare && (
          <header className="modal-head">
            <h2>{title}</h2>
            <button className="icon-btn" onClick={onClose} aria-label="Close">×</button>
          </header>
        )}
        {children}
      </div>
    </div>
  );
}
