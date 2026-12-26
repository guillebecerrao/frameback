/**
 * BL-169 C1: plays a round version (composed on the Mac as HLS) in the normal review page.
 * Safari plays the playlist natively. Elsewhere (desktop Chrome) a small MSE loader asks for the same segments as
 * fragmented MP4 (`<n>.mp4`, remuxed by the server), under the playhead first and a few ahead; a seek jumps there.
 */

export interface Playlist { starts: number[]; total: number }

export function parsePlaylist(text: string): Playlist {
  const starts: number[] = [];
  let t = 0;
  for (const line of text.split("\n")) {
    const m = /^#EXTINF:([\d.]+)/.exec(line.trim());
    if (!m) continue;
    starts.push(Math.round(t * 1000) / 1000);
    t += Number(m[1]);
  }
  return { starts, total: Math.round(t * 1000) / 1000 };
}

export function segmentAt(starts: number[], total: number, time: number): number {
  const t = Math.min(Math.max(time, 0), total);
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return Math.max(0, lo);
}

/** Segments to ask for, in order: from the one under the playhead up to `ahead` past it, skipping those held. */
export function toFetch(at: number, count: number, have: Set<number>, ahead: number): number[] {
  const out: number[] = [];
  for (let i = at; i < Math.min(count, at + ahead + 1); i++) if (!have.has(i)) out.push(i);
  return out;
}

/**
 * Native HLS only on Apple's WebKit, or where there is no MSE. Chrome also says it plays HLS now, but its player starts
 * from the first segment before going where it was, and every segment asked for is composed: after a change late in a
 * version that is a longer pause.
 */
export function nativeHls(canPlay: string, vendor: string, mse: boolean): boolean {
  return canPlay !== "" && (!mse || vendor.startsWith("Apple"));
}

const VIEWER_KEY = "frameback.live.viewer";

/**
 * A random viewer id for this tab (the server keeps one composition per viewer). A reload keeps it, so the tab does not
 * take a second place of the two. It is handed over at pagehide, so a duplicated tab gets its own.
 */
export function viewerId(): string {
  try {
    const kept = sessionStorage.getItem(VIEWER_KEY);
    sessionStorage.removeItem(VIEWER_KEY);
    const id = kept && /^[0-9a-f]{16}$/.test(kept) ? kept : randomId();
    addEventListener("pagehide", () => sessionStorage.setItem(VIEWER_KEY, id), { once: true });
    return id;
  } catch {
    return randomId();
  }
}

function randomId(): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

const TYPES = ['video/mp4; codecs="avc1.640028,mp4a.40.2"', 'video/mp4; codecs="avc1.4d4028,mp4a.40.2"', 'video/mp4; codecs="avc1.42e01e,mp4a.40.2"'];
const AHEAD = 4;
const KEEP_BEHIND = 30;

/** Plays `playlist` in `video`; returns the cleanup. */
export function attachLive(video: HTMLVideoElement, playlist: string): () => void {
  const MS = window.MediaSource;
  const type = MS && TYPES.find((t) => MS.isTypeSupported(t));
  if (nativeHls(video.canPlayType("application/vnd.apple.mpegurl"), navigator.vendor, !!type)) {
    video.src = playlist;
    return () => { video.removeAttribute("src"); video.load(); };
  }
  if (!MS || !type) return () => undefined;
  const base = playlist.replace(/index\.m3u8$/, "");
  const ms = new MS();
  const url = URL.createObjectURL(ms);
  video.src = url;
  let closed = false;
  let abort: AbortController | null = null;
  const have = new Set<number>();
  let list: Playlist = { starts: [], total: 0 };
  let sb: SourceBuffer | null = null;
  let busy = false;

  const done = (b: SourceBuffer) => new Promise<void>((r) => (b.updating ? b.addEventListener("updateend", () => r(), { once: true }) : r()));
  const get = async (i: number, signal: AbortSignal): Promise<ArrayBuffer> => {
    for (let tries = 0; ; tries++) {
      const res = await fetch(`${base}${i}.mp4`, { signal, credentials: "same-origin" });
      if (res.ok) return res.arrayBuffer();
      if (res.status !== 503 || tries > 60) throw new Error(`segment ${i}: ${res.status}`);
      await new Promise((r) => setTimeout(r, 1000)); // the Mac is composing it
    }
  };
  const trim = async (b: SourceBuffer) => {
    const behind = video.currentTime - KEEP_BEHIND;
    if (behind <= 0 || !b.buffered.length || b.buffered.start(0) >= behind) return;
    b.remove(0, behind);
    await done(b);
    for (const i of [...have]) if (list.starts[i] < behind) have.delete(i);
  };
  const pump = async () => {
    if (closed || busy || !sb) return;
    busy = true;
    try {
      for (;;) {
        const at = segmentAt(list.starts, list.total, video.currentTime);
        const next = toFetch(at, list.starts.length, have, AHEAD)[0];
        if (next === undefined || closed) break;
        abort = new AbortController();
        const data = await get(next, abort.signal);
        if (closed) break;
        await done(sb);
        sb.timestampOffset = list.starts[next];
        sb.appendBuffer(data);
        await done(sb);
        have.add(next);
        await trim(sb);
        if (have.size === list.starts.length && ms.readyState === "open") ms.endOfStream();
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") console.warn("live:", (e as Error).message);
    } finally {
      busy = false;
      abort = null;
    }
  };
  const onTime = () => void pump();
  const onSeek = () => {
    const at = segmentAt(list.starts, list.total, video.currentTime);
    if (!have.has(at)) abort?.abort(); // the viewer jumped: what it waits for first is under the new playhead
    setTimeout(() => void pump(), 0);
  };
  ms.addEventListener("sourceopen", async () => {
    try {
      list = parsePlaylist(await (await fetch(playlist, { credentials: "same-origin" })).text());
      if (closed) return;
      ms.duration = list.total;
      sb = ms.addSourceBuffer(type);
      sb.mode = "segments";
      void pump();
    } catch (e) {
      console.warn("live:", (e as Error).message);
    }
  }, { once: true });
  video.addEventListener("timeupdate", onTime);
  video.addEventListener("seeking", onSeek);
  return () => {
    closed = true;
    abort?.abort();
    video.removeEventListener("timeupdate", onTime);
    video.removeEventListener("seeking", onSeek);
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  };
}
