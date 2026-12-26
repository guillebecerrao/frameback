/** BL-176: the owner's volume of a track of a live version. Pure: the range, how it reads and how changes are sent. */

export const VOLUME_MIN = -24;
export const VOLUME_MAX = 12;

export const formatDb = (db: number): string => `${db > 0 ? "+" : ""}${db} dB`;

export interface VolumeSender {
  push: (track: string, db: number) => void;
}

/**
 * One request at a time, since each value recomposes the version: what is asked while one is on its way waits, only the
 * last value of each track is sent, and `apply` gets the server's last answer once nothing is left. `fail` says a
 * track's value was refused (not when a newer one of it is already waiting).
 */
export function volumeSender<R>({ send, apply, fail }: {
  send: (track: string, db: number) => Promise<R>;
  apply: (answer: R) => void;
  fail: (track: string) => void;
}): VolumeSender {
  const waiting = new Map<string, number>();
  let running = false;
  const run = async () => {
    running = true;
    let answer: { value: R } | null = null;
    while (waiting.size) {
      const [track, db] = waiting.entries().next().value as [string, number];
      waiting.delete(track);
      try {
        answer = { value: await send(track, db) };
      } catch {
        if (!waiting.has(track)) fail(track);
      }
    }
    running = false;
    if (answer) apply(answer.value);
  };
  return {
    push: (track, db) => {
      waiting.set(track, db);
      if (!running) void run();
    },
  };
}
