import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPressGuard } from "../lib/publishTo";

/**
 * A button that sends something to a network (BL-134). It often appears where another one was just pressed, so it ignores the
 * second press of a double one and a key that is held: each time it appears or is enabled again it must first be in reach for a
 * moment. Use it for every button that publishes; the guard is here and not in each path that leads to one.
 */
export function PublishButton({ onPress, disabled, className = "btn", children, ok }: { onPress: () => void; disabled?: boolean; className?: string; children: ReactNode; /** the OK of "Publish to…" */ ok?: boolean }) {
  const guard = useRef<ReturnType<typeof createPressGuard>>();
  guard.current ??= createPressGuard();
  useLayoutEffect(() => { guard.current!.reachable(!disabled); }, [disabled]);
  return (
    <button type="button" className={className} disabled={disabled} data-publish-ok={ok ? "" : undefined} onKeyDown={(e) => { if (e.repeat) e.preventDefault(); }} onClick={() => { if (guard.current!.allows()) onPress(); }}>
      {children}
    </button>
  );
}
