/**
 * Filmstrip thumbnails, made in the browser: a second muted <video> on the same file seeks to the frames the strip
 * is showing and draws them small. One seek at a time, only for what is visible, with a bounded cache.
 */
const MAX_CACHED = 240;
const SEEK_TIMEOUT_MS = 2500;

export class ThumbCache {
  private video: HTMLVideoElement | null;
  private cache = new Map<number, string>();
  private failed = new Set<number>();
  private queue: number[] = [];
  private busy = false;
  private disposed = false;

  constructor(src: string, private fps: number, private height: number, private onChange: () => void) {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "metadata";
    v.setAttribute("aria-hidden", "true");
    v.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none";
    v.src = src;
    document.body.appendChild(v);
    this.video = v;
  }

  get = (frame: number): string | undefined => this.cache.get(frame);

  /** Replace what is wanted (most urgent first). Frames already cached or known to fail are skipped. */
  want(frames: number[]) {
    this.queue = frames.filter((f) => !this.cache.has(f) && !this.failed.has(f));
    void this.pump();
  }

  dispose() {
    this.disposed = true;
    this.queue = [];
    this.video?.remove();
    this.video = null;
    this.cache.clear();
  }

  private async pump() {
    if (this.busy || this.disposed) return;
    const frame = this.queue.shift();
    if (frame == null) return;
    this.busy = true;
    try {
      const url = await this.render(frame);
      if (url) {
        this.cache.set(frame, url);
        if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value as number);
      } else {
        this.failed.add(frame);
      }
    } catch {
      this.failed.add(frame);
    }
    this.busy = false;
    if (!this.disposed) {
      this.onChange();
      void this.pump();
    }
  }

  private async render(frame: number): Promise<string | null> {
    const v = this.video;
    if (!v) return null;
    if (v.readyState < 1) await once(v, "loadedmetadata", SEEK_TIMEOUT_MS * 2);
    if (!v.videoWidth) return null;
    const t = Math.min(Math.max(0, (frame + 0.5) / this.fps), Math.max(0, (v.duration || 0) - 0.001));
    if (Math.abs(v.currentTime - t) > 1e-3) {
      const seeked = once(v, "seeked", SEEK_TIMEOUT_MS);
      v.currentTime = t;
      if (!(await seeked)) return null;
    }
    // Cap the pixel density at 2x: a thumbnail is a few dozen CSS pixels wide.
    const h = Math.round(this.height * Math.min(2, window.devicePixelRatio || 1));
    const w = Math.max(1, Math.round((h * v.videoWidth) / v.videoHeight));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(v, 0, 0, w, h);
    return canvas.toDataURL("image/jpeg", 0.62);
  }
}

function once(el: HTMLVideoElement, event: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      el.removeEventListener(event, onEvent);
      resolve(ok);
    };
    const onEvent = () => done(true);
    const timer = setTimeout(() => done(false), timeoutMs);
    el.addEventListener(event, onEvent);
  });
}
