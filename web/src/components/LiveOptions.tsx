/**
 * BL-170: the checkboxes of a live version (owner only: a reviewer never reaches one). The Mac composes the picture, so a
 * change is seen at once; the choice is kept with the review of the version (PROTOCOL §9.14.3).
 */
import { useState } from "react";
import { api } from "../api/client";
import type { ReviewBundle } from "@core/api";

export type Live = NonNullable<ReviewBundle["live"]>;

export function LiveOptions({ rid, live, onChanged }: { rid: string; live: Live; onChanged: (next: Live) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  if (!live.options?.length) return null;
  const toggle = async (id: string, value: boolean) => {
    setBusy(id);
    setFailed(false);
    try {
      onChanged(await api.setLiveOption(rid, id, value));
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="live-options" role="group" aria-label="Live version options">
      {live.options.map((o) => (
        <label key={o.id}>
          <input type="checkbox" checked={o.value} disabled={busy !== null} onChange={(e) => void toggle(o.id, e.target.checked)} />
          <span>{o.label}</span>
        </label>
      ))}
      {failed && <span className="live-options-failed" role="alert">Could not change it. Try again.</span>}
    </div>
  );
}
