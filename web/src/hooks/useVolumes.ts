/** BL-176: the volumes of a live version's audio tracks: what each control shows and how a change reaches the server. */
import { useMemo, useRef, useState } from "react";
import type { LiveTrackView } from "@core/api";
import { api } from "../api/client";
import { volumeSender } from "../lib/volume";
import type { Live } from "../components/LiveOptions";
import { useToasts } from "./useToasts";

export interface Volumes {
  /** dB to show: what was just asked, else what the server says */
  value: (track: LiveTrackView) => number;
  set: (track: LiveTrackView, db: number) => void;
}

export function useVolumes(rid: string, onChanged: (next: Live) => void): Volumes {
  const toasts = useToasts();
  const [asked, setAsked] = useState<ReadonlyMap<string, number>>(new Map());
  const latest = useRef({ rid, onChanged, toasts, labels: new Map<string, string>() });
  Object.assign(latest.current, { rid, onChanged, toasts });
  const sender = useMemo(() => volumeSender<Live>({
    send: (track, db) => api.setLiveVolume(rid, track, db),
    apply: (next) => {
      if (latest.current.rid !== rid) return; // the page moved on to another version
      latest.current.onChanged(next);
      setAsked(new Map());
    },
    fail: (track) => {
      // back to what the server had
      setAsked((m) => new Map([...m].filter(([id]) => id !== track)));
      latest.current.toasts.error(`Could not change the volume of ${latest.current.labels.get(track) ?? track}. Try again.`);
    },
  }), [rid]);
  return {
    value: (track) => asked.get(track.id) ?? track.volume ?? 0,
    set: (track, db) => {
      latest.current.labels.set(track.id, track.label);
      setAsked((m) => new Map(m).set(track.id, db));
      sender.push(track.id, db);
    },
  };
}
