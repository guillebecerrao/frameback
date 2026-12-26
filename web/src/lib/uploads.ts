/**
 * Upload queue engine (EP-006 N8, BL-050) for the resumable upload API (BL-049, PROTOCOL §9.8).
 *
 * Framework-free: the transport, the storage and the clock are injected so the whole state machine is tested in node.
 * - at most `MAX_PARALLEL` files at a time, each sent in `CHUNK_BYTES` pieces (the server accepts ≤ 8 MiB per PUT);
 * - network error / 5xx / busy → retry with exponential backoff, always from the offset the server reports; a failure
 *   after bytes moved starts the backoff over (1 s), so one hiccup in a long upload never costs 30 s (BL-111);
 * - a PUT whose upload makes no progress for `STALL_MS`, or gets no answer `RESPONSE_MS` after its last byte, is cut
 *   and resumed (BL-111): a phone connection that goes silent mid-chunk (Wi-Fi or tunnel hiccup, screen lock) no
 *   longer waits on the browser's own timeout, which may never come; the answer's deadline scales with the confirmed rate;
 * - BL-111 r3: the bar and the speed count only what the SERVER confirmed (each PUT's answer). iOS reports a whole chunk as
 *   sent as soon as it sits in the 4 MiB socket buffer, so `xhr.upload` progress is shown only as a faint "sending" hint;
 * - 409 offset_mismatch → adopt the server's offset and go on; 413 / 415 / 507 → stop with a clear message; 429 → wait;
 * - session ids are remembered per browser (localStorage, wrapped in try/catch); after a reload the item waits for the
 *   same file (name + size + lastModified) to be chosen again and continues from the server's offset.
 */
import type { CreateUploadRequest, UploadDest, UploadProgress, UploadSession } from "@core/api";

export const MAX_PARALLEL = 2;
/** BL-111 r3: 1 MiB (was 4): finer confirmed progress and resumes on a slow phone link; the server accepts ≤ 8 MiB */
export const CHUNK_BYTES = 1024 * 1024;
export const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000];
export const MAX_ATTEMPTS = 10;
export const MAX_RESYNCS = 5;
/** wait before retrying a 429 (the server has too many open sessions) */
export const BUSY_WAIT_MS = 20000;
/** BL-111: a PUT with no upload progress for this long is cut and resumed from the server's offset */
export const STALL_MS = 20000;
/**
 * BL-111: after the last byte left, the answer must come within a deadline (the server answers at once, except the last
 * chunk: fsync and link). Otherwise the bytes may be stuck in a dead connection's buffers: cut and resume.
 * BL-111 r3: "the last byte left" is a lie on iOS (it means "in the socket buffer"), so the deadline scales with the
 * confirmed rate: max(RESPONSE_MS, 3 × chunk / rate); before any rate is known, FIRST_RESPONSE_MS.
 */
export const RESPONSE_MS = 30000;
export const FIRST_RESPONSE_MS = 90000;
/** BL-111 r3: the confirmed rate is measured over at least this long (rolling window) */
export const RATE_WINDOW_MS = 30000;
/** BL-111 r3: below this confirmed rate for at least SLOW_AFTER_MS, the item says the link is slow */
export const SLOW_RATE = 300 * 1024;
export const SLOW_AFTER_MS = 10000;

/** BL-111 r3: how long the answer to a PUT of `chunkBytes` may take once the browser says it left. */
export function responseMsFor(chunkBytes: number, rate: number): number {
  if (!(rate > 0)) return FIRST_RESPONSE_MS;
  return Math.max(RESPONSE_MS, Math.ceil((3 * chunkBytes * 1000) / rate));
}

/**
 * BL-111 r3: bytes per second the server CONFIRMED, over a rolling window. The oldest sample kept is the newest one at
 * least RATE_WINDOW_MS old, so the rate spans ≥ the window once there is enough history (and the whole run before).
 */
export class ConfirmedRate {
  private s: Array<{ t: number; bytes: number }> = [];
  reset(t: number, bytes: number): void {
    this.s = [{ t, bytes }];
  }
  add(t: number, bytes: number): void {
    this.s.push({ t, bytes });
    while (this.s.length > 2 && t - this.s[1].t >= RATE_WINDOW_MS) this.s.shift();
  }
  /** ms the rate is measured over (0 = no rate yet) */
  get span(): number {
    return this.s.length < 2 ? 0 : this.s[this.s.length - 1].t - this.s[0].t;
  }
  /** bytes/s; 0 when unknown */
  get rate(): number {
    const span = this.span;
    if (span <= 0) return 0;
    return Math.max(0, ((this.s[this.s.length - 1].bytes - this.s[0].bytes) * 1000) / span);
  }
  /** slow: measured over ≥ SLOW_AFTER_MS and below SLOW_RATE */
  get slow(): boolean {
    return this.span >= SLOW_AFTER_MS && this.rate < SLOW_RATE;
  }
}

/**
 * BL-111: calls `onStall` once if `touch()` is not called within `ms`; `stop()` disarms it. Timers injectable (tests).
 */
export function stallWatch(ms: number, onStall: () => void, timers: { set: (f: () => void, ms: number) => unknown; clear: (t: unknown) => void } = { set: (f, ms) => setTimeout(f, ms), clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>) }) {
  let t: unknown;
  let stopped = false;
  const touch = () => {
    if (stopped) return;
    if (t !== undefined) timers.clear(t);
    t = timers.set(() => {
      stopped = true;
      onStall();
    }, ms);
  };
  const stop = () => {
    stopped = true;
    if (t !== undefined) timers.clear(t);
  };
  touch();
  return { touch, stop };
}

export type UploadState = "queued" | "uploading" | "paused" | "waiting" | "needs-file" | "done" | "error";

export interface UploadItem {
  /** local id (stable across reloads) */
  id: string;
  name: string;
  size: number;
  lastModified: number;
  state: UploadState;
  /** bytes the server has stored (CONFIRMED: the bar shows only this) */
  offset: number;
  /**
   * BL-111 r3: bytes the browser says it handed to the network (≥ offset). Never counted as uploaded: on iOS it includes
   * the socket buffer. The view shows it as a faint "sending" hint only.
   */
  sentTo?: number;
  /** bytes per second the server confirmed (rolling window); 0 when unknown */
  speed: number;
  /** BL-111 r3: the confirmed rate stayed below SLOW_RATE for SLOW_AFTER_MS: the view says the link is slow */
  slow?: boolean;
  /** human text for waiting / error states */
  message: string | null;
  /** retry attempt in progress (0 = none) */
  attempt: number;
  /** name in raw/ or contexto/ (known once the session exists; final when done) */
  finalName: string | null;
  /** destination folder (BL-068: `context` for voice notes, PDFs…); absent = raw */
  dest?: UploadDest;
  /** present while the file is held in memory (absent after a reload until it is chosen again) */
  file?: File | Blob;
  uploadId?: string;
}

/** What survives a reload (never the bytes). */
export interface StoredItem {
  id: string;
  name: string;
  size: number;
  lastModified: number;
  uploadId?: string;
  finalName?: string | null;
  dest?: UploadDest;
}

export class UploadHttpError extends Error {
  constructor(message: string, public status: number, public code?: string, public offset?: number) {
    super(message);
  }
}

export interface Transport {
  create(req: CreateUploadRequest): Promise<UploadSession & { reopened?: boolean }>;
  status(id: string): Promise<UploadProgress>;
  /** `opts.responseMs`: how long the answer may take once the body left (BL-111 r3, scaled by the confirmed rate) */
  put(id: string, offset: number, body: Blob, onProgress: (sent: number) => void, signal: AbortSignal, opts?: { responseMs?: number }): Promise<UploadProgress>;
  cancel(id: string): Promise<void>;
}

export interface Storage {
  load(): StoredItem[];
  save(items: StoredItem[]): void;
}

export interface Clock {
  now(): number;
  /** resolves after `ms`, or earlier when `signal` aborts (then it resolves too; callers re-check the signal) */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const itemKey = (i: { name: string; size: number; lastModified: number }) => `${i.name}\u0000${i.size}\u0000${i.lastModified}`;

export function backoffMs(attempt: number): number {
  return BACKOFF_MS[Math.min(Math.max(attempt, 1), BACKOFF_MS.length) - 1];
}

export type Verdict =
  | { kind: "resync"; offset: number }
  | { kind: "retry"; wait: number; message: string }
  | { kind: "recreate" }
  | { kind: "fatal"; message: string };

export const formatBytes = (n: number): string => {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) (v /= 1024), i++;
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
};

/** BL-111 r3: a rate for people: below 1 MiB/s in KiB/s (a slow phone link must never read "0.0 MB/s"). */
export const formatRate = (bytesPerSec: number): string =>
  bytesPerSec >= 1024 * 1024 ? `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MiB/s` : `${Math.max(1, Math.round(bytesPerSec / 1024))} KiB/s`;

/** Decides what to do with a failed request. `attempt` counts consecutive failures (1-based). */
export function classify(err: unknown, attempt: number): Verdict {
  if (!(err instanceof UploadHttpError)) return { kind: "retry", wait: backoffMs(attempt), message: "Connection problem" };
  const { status, code } = err;
  if (status === 409 && code === "offset_mismatch" && typeof err.offset === "number") return { kind: "resync", offset: err.offset };
  if (status === 409) return { kind: "retry", wait: backoffMs(attempt), message: "Server busy with this file" };
  if (status === 404) return { kind: "recreate" };
  if (status === 413) return { kind: "fatal", message: "Too large: the file is above this server's upload limit." };
  if (status === 415) return { kind: "fatal", message: "This file type or name is not accepted here." };
  if (status === 507) return { kind: "fatal", message: "The computer is out of disk space (2 GiB must stay free). Free some space and retry." };
  if (status === 429) return { kind: "retry", wait: BUSY_WAIT_MS, message: "Too many uploads open on the server. Waiting for a free slot…" };
  if (status === 0 || status === 408 || status >= 500) return { kind: "retry", wait: backoffMs(attempt), message: status === 0 ? "Connection lost" : "Server error" };
  return { kind: "fatal", message: err.message || `Upload refused (${status}).` };
}

export function toStored(i: UploadItem): StoredItem {
  return { id: i.id, name: i.name, size: i.size, lastModified: i.lastModified, uploadId: i.uploadId, finalName: i.finalName, ...(i.dest && i.dest !== "raw" ? { dest: i.dest } : {}) };
}

type Listener = () => void;

export class UploadQueue {
  private items: UploadItem[] = [];
  private listeners = new Set<Listener>();
  private doneListeners = new Set<(item: UploadItem) => void>();
  private aborts = new Map<string, AbortController>();
  private running = new Set<string>();
  private snapshot: UploadItem[] = [];
  private seq = 0;
  private rates = new Map<string, ConfirmedRate>();

  constructor(
    private projectPath: string,
    private transport: Transport,
    private storage: Storage,
    private clock: Clock,
    private opts: { parallel?: number; chunk?: number } = {},
  ) {
    for (const s of storage.load()) {
      this.items.push({ ...s, finalName: s.finalName ?? null, state: "needs-file", offset: 0, speed: 0, message: "Choose this file again to continue", attempt: 0 });
    }
    this.refreshSnapshot();
  }

  // ----------------------------------------------------------------- reading ----
  getItems = (): UploadItem[] => this.snapshot;
  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  onDone(l: (item: UploadItem) => void): () => void {
    this.doneListeners.add(l);
    return () => this.doneListeners.delete(l);
  }
  /** something is still moving (the page must not be closed) */
  get active(): boolean {
    return this.items.some((i) => i.state === "uploading" || i.state === "waiting" || i.state === "queued");
  }

  // ----------------------------------------------------------------- actions ----
  /**
   * Adds the chosen files for `dest` (default raw). A file matching a restored item (name+size+lastModified) resumes it,
   * into that item's own destination. Returns how many were taken.
   */
  add(files: Array<File | (Blob & { name: string; lastModified: number })>, dest: UploadDest = "raw"): number {
    let taken = 0;
    for (const f of files) {
      const meta = { name: f.name, size: f.size, lastModified: f.lastModified };
      const same = this.items.filter((i) => itemKey(i) === itemKey(meta) && i.state !== "done");
      const waiting = same.find((i) => i.state === "needs-file");
      if (waiting) {
        waiting.file = f;
        this.set(waiting, { state: "queued", message: null });
        taken++;
      } else if (same.length === 0) {
        this.items.push({ id: `u${Date.now().toString(36)}${(this.seq++).toString(36)}`, ...meta, file: f, state: "queued", offset: 0, speed: 0, message: null, attempt: 0, finalName: null, ...(dest !== "raw" ? { dest } : {}) });
        taken++;
      }
    }
    this.persist();
    this.refreshSnapshot();
    this.pump();
    return taken;
  }

  pause(id: string): void {
    const it = this.find(id);
    if (!it || !["uploading", "waiting", "queued"].includes(it.state)) return;
    this.aborts.get(id)?.abort();
    this.set(it, { state: "paused", message: null, speed: 0 });
    this.pump();
  }

  resume(id: string): void {
    const it = this.find(id);
    if (!it || !it.file || (it.state !== "paused" && it.state !== "error")) return;
    this.set(it, { state: "queued", message: null, attempt: 0 });
    this.pump();
  }

  /** Removes the item; an unfinished server session is cancelled (best effort). */
  async remove(id: string): Promise<void> {
    const it = this.find(id);
    if (!it) return;
    this.aborts.get(id)?.abort();
    this.items = this.items.filter((i) => i !== it);
    this.persist();
    this.refreshSnapshot();
    if (it.uploadId && it.state !== "done") await this.transport.cancel(it.uploadId).catch(() => {});
    this.pump();
  }

  clearDone(): void {
    this.items = this.items.filter((i) => i.state !== "done");
    this.refreshSnapshot();
  }

  /** Back online (or the tab became visible again): wake the items waiting out a backoff. */
  nudge(): void {
    for (const it of this.items) if (it.state === "waiting") this.aborts.get(it.id)?.abort();
  }

  // ---------------------------------------------------------------- internals ----
  private find(id: string) {
    return this.items.find((i) => i.id === id);
  }

  private set(it: UploadItem, patch: Partial<UploadItem>): void {
    Object.assign(it, patch);
    this.persist();
    this.refreshSnapshot();
  }

  private refreshSnapshot(): void {
    this.snapshot = this.items.map((i) => ({ ...i }));
    for (const l of this.listeners) l();
  }

  private persist(): void {
    try {
      this.storage.save(this.items.filter((i) => i.state !== "done" && (i.state !== "error" || i.uploadId)).map(toStored));
    } catch { /* storage unavailable: the queue still works until the page closes */ }
  }

  private pump(): void {
    const max = this.opts.parallel ?? MAX_PARALLEL;
    for (const it of this.items) {
      if (this.running.size >= max) break;
      if (it.state === "queued" && it.file && !this.running.has(it.id)) {
        this.running.add(it.id);
        void this.run(it).finally(() => {
          this.running.delete(it.id);
          this.pump();
        });
      }
    }
  }

  /** BL-111 r3: the confirmed rate of an item (for tests and diagnostics); 0 when unknown */
  rateOf(id: string): number {
    return this.rates.get(id)?.rate ?? 0;
  }

  private async run(it: UploadItem): Promise<void> {
    const ctl = new AbortController();
    this.aborts.set(it.id, ctl);
    this.set(it, { state: "uploading", message: null });
    let attempt = 0;
    let resyncs = 0;
    /** bytes acknowledged or sent when the last failure happened: progress since then restarts the backoff (BL-111) */
    let failedAt = -1;
    let needSession = !it.uploadId;
    let needStatus = !!it.uploadId;
    const chunk = this.opts.chunk ?? CHUNK_BYTES;
    const stillMine = () => this.items.includes(it) && it.state === "uploading";
    try {
      for (;;) {
        const signal = ctl.signal;
        try {
          if (needSession) {
            const s = await this.transport.create({ path: this.projectPath, dest: it.dest ?? "raw", name: it.name, size: it.size, lastModified: it.lastModified });
            needSession = false;
            this.set(it, { uploadId: s.uploadId, offset: s.offset, finalName: s.finalName });
          } else if (needStatus) {
            // resuming (after a reload, a pause or a failure): the server's offset is the truth
            const p = await this.transport.status(it.uploadId!);
            needStatus = false;
            this.set(it, { offset: p.offset, ...(p.finalName ? { finalName: p.finalName } : {}) });
            if (p.done) {
              this.set(it, { state: "done", offset: it.size, speed: 0, message: null });
              for (const l of this.doneListeners) l(it);
              return;
            }
          }
          // a fresh measure after each (re)start: a backoff wait is not upload time
          const rate = new ConfirmedRate();
          rate.reset(this.clock.now(), it.offset);
          this.rates.set(it.id, rate);
          while (it.offset < it.size) {
            if (signal.aborted) throw new DOMException("aborted", "AbortError");
            const start = it.offset;
            const end = Math.min(it.size, start + chunk);
            const body = (it.file as Blob).slice(start, end);
            const responseMs = responseMsFor(body.size, rate.rate);
            const res = await this.transport.put(it.uploadId!, start, body, (sent) => this.progress(it, start, start + sent), signal, { responseMs });
            attempt = 0;
            rate.add(this.clock.now(), res.offset);
            this.set(it, { offset: res.offset, sentTo: res.offset, speed: rate.rate, slow: rate.slow, attempt: 0, message: null, ...(res.finalName ? { finalName: res.finalName } : {}) });
            if (res.done) break;
          }
          if (it.size === 0 && it.uploadId) {
            const res = await this.transport.put(it.uploadId, 0, new Blob([]), () => {}, signal);
            if (res.finalName) this.set(it, { finalName: res.finalName });
          }
          this.set(it, { state: "done", offset: it.size, sentTo: it.size, speed: 0, slow: false, message: null, attempt: 0 });
          for (const l of this.doneListeners) l(it);
          return;
        } catch (err) {
          if (!stillMine()) return; // paused / removed
          if (it.offset > failedAt) attempt = 0; // bytes moved since the last failure: a new hiccup, not a dead link
          failedAt = it.offset;
          const v = classify(err, ++attempt);
          needStatus = it.uploadId !== undefined;
          it.sentTo = it.offset; // what was only "sending" is not uploaded
          it.slow = false;
          if (v.kind === "resync") {
            if (++resyncs > MAX_RESYNCS) return this.set(it, { state: "error", message: "The server and this device disagree about the progress. Retry.", speed: 0 });
            attempt = 0;
            this.set(it, { offset: v.offset, sentTo: v.offset });
            continue;
          }
          if (v.kind === "recreate") {
            // the session is gone (expired or discarded): start a new one once
            if (needSession) return this.set(it, { state: "error", message: "The server could not find this upload. Retry.", speed: 0 });
            needSession = true;
            needStatus = false;
            this.set(it, { uploadId: undefined, offset: 0 });
            attempt = 0;
            continue;
          }
          if (v.kind === "fatal") return this.set(it, { state: "error", message: v.message, speed: 0 });
          if (attempt >= MAX_ATTEMPTS) return this.set(it, { state: "error", message: `${v.message}. Gave up after ${MAX_ATTEMPTS} tries; retry when the connection is back.`, speed: 0 });
          this.set(it, { state: "waiting", attempt, speed: 0, message: `${v.message}. Retrying in ${Math.round(v.wait / 1000)} s (try ${attempt} of ${MAX_ATTEMPTS})` });
          const wake = new AbortController();
          this.aborts.set(it.id, wake);
          await this.clock.sleep(v.wait, wake.signal);
          if (!this.items.includes(it) || it.state !== "waiting") return; // paused or removed while waiting
          this.aborts.set(it.id, ctl);
          this.set(it, { state: "uploading", message: null });
        }
      }
    } finally {
      this.aborts.delete(it.id);
      this.rates.delete(it.id);
    }
  }

  /**
   * BL-111 r3: the browser's upload progress is only a "sending" hint: it never moves `offset` (the bar) nor the speed,
   * which come from the server's answers. Stale callbacks (from a chunk already answered or cut) are ignored.
   */
  private progress(it: UploadItem, start: number, sentTo: number): void {
    if (it.offset !== start || it.state !== "uploading") return;
    const next = Math.min(it.size, Math.max(it.offset, sentTo));
    if (next === it.sentTo) return;
    it.sentTo = next;
    this.refreshSnapshot();
  }
}

// ------------------------------------------------------------ browser pieces ----

const storageKey = (projectPath: string) => `frameback.uploads.v1:${projectPath}`;

export function browserStorage(projectPath: string): Storage {
  return {
    load() {
      try {
        const raw = localStorage.getItem(storageKey(projectPath));
        const list = raw ? (JSON.parse(raw) as unknown) : [];
        return Array.isArray(list)
          ? (list as StoredItem[])
              .filter((s) => s && typeof s.name === "string" && typeof s.size === "number" && typeof s.id === "string")
              .map((s) => (s.dest === "context" ? s : { ...s, dest: undefined }))
          : [];
      } catch {
        return [];
      }
    },
    save(items) {
      try {
        if (items.length === 0) localStorage.removeItem(storageKey(projectPath));
        else localStorage.setItem(storageKey(projectPath), JSON.stringify(items));
      } catch { /* private mode / quota */ }
    },
  };
}

export const browserClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done);
    }),
};

async function errorOf(res: Response): Promise<UploadHttpError> {
  let message = `${res.status} ${res.statusText}`;
  let code: string | undefined;
  let offset: number | undefined;
  try {
    const d = (await res.json()) as { error?: string; code?: string; offset?: number };
    if (d.error) message = d.error;
    code = d.code;
    offset = d.offset;
  } catch { /* not JSON */ }
  return new UploadHttpError(message, res.status, code, offset);
}

async function json<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { method, headers: body === undefined ? undefined : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new UploadHttpError("Cannot reach the Frameback server.", 0, "network");
  }
  if (!res.ok) throw await errorOf(res);
  return (await res.json()) as T;
}

export const browserTransport: Transport = {
  create: (req) => json("POST", "/api/project/uploads", req),
  status: (id) => json("GET", `/api/uploads/${encodeURIComponent(id)}`),
  cancel: async (id) => void (await json("DELETE", `/api/uploads/${encodeURIComponent(id)}`)),
  /** XHR, not fetch: only XHR reports upload progress and works the same in every phone browser. */
  put(id, offset, body, onProgress, signal, opts) {
    return new Promise<UploadProgress>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", `/api/uploads/${encodeURIComponent(id)}`);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("Upload-Offset", String(offset));
      // BL-111: no upload progress for STALL_MS → cut and resume (the server keeps what arrived and lets the retry in)
      let stalled = false;
      const cut = () => {
        stalled = true;
        xhr.abort();
      };
      let watch = stallWatch(STALL_MS, cut);
      xhr.upload.onprogress = (e) => {
        watch.touch();
        if (e.lengthComputable) onProgress(e.loaded);
      };
      // every byte handed to the network (on iOS: to the socket buffer, which can hold the whole chunk while the link
      // still has seconds of work): the answer has a deadline scaled to the confirmed rate (BL-111 r3)
      xhr.upload.onload = () => {
        watch.stop();
        watch = stallWatch(opts?.responseMs ?? FIRST_RESPONSE_MS, cut);
      };
      xhr.onloadend = () => watch.stop();
      xhr.onload = () => {
        let data: { error?: string; code?: string; offset?: number } & Partial<UploadProgress> = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* empty */ }
        if (xhr.status >= 200 && xhr.status < 300 && typeof data.offset === "number") resolve(data as UploadProgress);
        else reject(new UploadHttpError(data.error ?? `${xhr.status} ${xhr.statusText}`, xhr.status, data.code, data.offset));
      };
      xhr.onerror = () => reject(new UploadHttpError("Connection lost", 0, "network"));
      xhr.ontimeout = () => reject(new UploadHttpError("Connection timed out", 0, "network"));
      xhr.onabort = () => reject(stalled ? new UploadHttpError("Connection stalled", 0, "network") : new DOMException("aborted", "AbortError"));
      const abort = () => xhr.abort();
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      xhr.send(body);
    });
  },
};

const queues = new Map<string, UploadQueue>();
/** One queue per project for the life of the page: leaving Files for Review does not stop the uploads. */
export function queueFor(projectPath: string): UploadQueue {
  let q = queues.get(projectPath);
  if (!q) {
    q = new UploadQueue(projectPath, browserTransport, browserStorage(projectPath), browserClock);
    queues.set(projectPath, q);
  }
  return q;
}
