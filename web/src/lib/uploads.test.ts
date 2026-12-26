import { describe, expect, it, vi } from "vitest";
import type { UploadProgress } from "@core/api";
import { backoffMs, browserTransport, CHUNK_BYTES, classify, ConfirmedRate, FIRST_RESPONSE_MS, formatRate, RATE_WINDOW_MS, RESPONSE_MS, responseMsFor, SLOW_RATE, stallWatch, STALL_MS, UploadHttpError, UploadQueue, type Clock, type StoredItem, type Storage, type Transport, type UploadItem } from "./uploads";

const flush = () => new Promise((r) => setTimeout(r, 0));
async function until(f: () => boolean, ms = 2000) {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw new Error("timeout");
    await flush();
  }
}

class Mem implements Storage {
  data: StoredItem[] = [];
  load() { return this.data; }
  save(i: StoredItem[]) { this.data = i; }
}
/** the sleeps are recorded and resolve at once */
function clock(sleeps: number[] = []): Clock {
  let t = 0;
  return { now: () => (t += 1000), sleep: async (ms) => void sleeps.push(ms) };
}
function fakeServer(size: number, script: Array<(off: number) => UploadHttpError | null> = []) {
  const state = { stored: 0, creates: 0, puts: [] as number[], cancelled: [] as string[], statuses: 0 };
  const t: Transport = {
    async create(req) { state.creates++; return { uploadId: "s1", offset: state.stored, finalName: req.name }; },
    async status() { state.statuses++; return { offset: state.stored, done: state.stored >= size }; },
    async put(_id, offset, body) {
      state.puts.push(offset);
      const step = script.shift();
      const err = step?.(offset);
      if (err) throw err;
      if (offset !== state.stored) throw new UploadHttpError("offset", 409, "offset_mismatch", state.stored);
      state.stored += body.size;
      const p: UploadProgress = { offset: state.stored, done: state.stored >= size, ...(state.stored >= size ? { finalName: "clip-2.mp4" } : {}) };
      return p;
    },
    async cancel(id) { state.cancelled.push(id); },
  };
  return { t, state };
}
const file = (size: number, name = "clip.mp4", lastModified = 1) => Object.assign(new Blob([new Uint8Array(size)]), { name, lastModified });

describe("classify", () => {
  it("maps the server errors", () => {
    expect(classify(new UploadHttpError("x", 409, "offset_mismatch", 42), 1)).toEqual({ kind: "resync", offset: 42 });
    expect(classify(new UploadHttpError("x", 409, "upload_busy"), 1).kind).toBe("retry");
    expect(classify(new UploadHttpError("x", 413, "too_large"), 1)).toMatchObject({ kind: "fatal" });
    expect((classify(new UploadHttpError("x", 415, "bad_name"), 1) as { message: string }).message).toMatch(/type or name/);
    expect((classify(new UploadHttpError("x", 507, "no_space"), 1) as { message: string }).message).toMatch(/disk space/);
    expect(classify(new UploadHttpError("x", 429, "too_many_uploads"), 1)).toMatchObject({ kind: "retry", wait: 20000 });
    expect(classify(new UploadHttpError("x", 404, "not_found"), 1).kind).toBe("recreate");
    expect(classify(new UploadHttpError("x", 0, "network"), 1).kind).toBe("retry");
    expect(classify(new UploadHttpError("x", 503), 1).kind).toBe("retry");
    expect(classify(new TypeError("x"), 1).kind).toBe("retry");
  });
  it("backs off exponentially up to a cap", () => {
    expect([1, 2, 3, 6, 9].map(backoffMs)).toEqual([1000, 2000, 4000, 30000, 30000]);
  });
});

describe("UploadQueue", () => {
  it("BL-068: sends each item's destination; a restored context item keeps it", async () => {
    const { t } = fakeServer(4);
    const dests: string[] = [];
    const create = t.create;
    t.create = (req) => (dests.push(req.dest), create(req));
    const mem = new Mem();
    const q = new UploadQueue("p", t, mem, clock());
    q.add([file(4, "voz.m4a")], "context");
    q.add([file(4, "clip.mp4")]);
    await until(() => q.getItems().every((i) => i.state === "done"));
    expect(dests.sort()).toEqual(["context", "raw"]);
    expect(q.getItems().find((i) => i.name === "voz.m4a")!.dest).toBe("context");

    // after a reload: the stored context item resumes into contexto/ even if re-chosen from the raw picker
    const mem2 = new Mem();
    mem2.data = [{ id: "a", name: "memo.webm", size: 4, lastModified: 1, uploadId: "s9", dest: "context" }];
    const { t: t2 } = fakeServer(4);
    const q2 = new UploadQueue("p", t2, mem2, clock());
    expect(q2.getItems()[0].dest).toBe("context");
    q2.add([file(4, "memo.webm")]);
    expect(q2.getItems()[0].dest).toBe("context");
    expect(mem2.data[0]?.dest ?? "context").toBe("context");
  });

  it("uploads in chunks and reports the final name", async () => {
    const { t, state } = fakeServer(10);
    const q = new UploadQueue("p", t, new Mem(), clock(), { chunk: 4 });
    const done: Array<string | null> = [];
    q.onDone((i) => done.push(i.finalName));
    q.add([file(10)]);
    await until(() => q.getItems()[0].state === "done");
    expect(state.puts).toEqual([0, 4, 8]);
    expect(done).toEqual(["clip-2.mp4"]);
  });

  it("retries a network drop with backoff from the server offset", async () => {
    const { t, state } = fakeServer(10, [() => null, () => new UploadHttpError("down", 0, "network"), () => new UploadHttpError("down", 0, "network")]);
    const sleeps: number[] = [];
    const q = new UploadQueue("p", t, new Mem(), clock(sleeps), { chunk: 4 });
    q.add([file(10)]);
    await until(() => q.getItems()[0].state === "done");
    expect(sleeps).toEqual([1000, 2000]);
    expect(state.statuses).toBe(2); // asked the server where it was before each retry
    expect(state.puts).toEqual([0, 4, 4, 4, 8]);
  });

  it("BL-111: a failure after bytes moved restarts the backoff (1 s), so hiccups in a long upload never wait 30 s", async () => {
    // every PUT sends half its chunk, then the connection drops; the server keeps what arrived
    const size = 40;
    let stored = 0;
    const sleeps: number[] = [];
    const t: Transport = {
      async create(req) { return { uploadId: "s1", offset: stored, finalName: req.name }; },
      async status() { return { offset: stored, done: stored >= size }; },
      async put(_id, offset, body, onProgress) {
        if (offset !== stored) throw new UploadHttpError("offset", 409, "offset_mismatch", stored);
        const half = Math.ceil(body.size / 2);
        stored += half;
        onProgress(half);
        if (stored < size && half < body.size) throw new UploadHttpError("down", 0, "network");
        stored = Math.min(size, offset + body.size);
        return { offset: stored, done: stored >= size };
      },
      async cancel() {},
    };
    const q = new UploadQueue("p", t, new Mem(), clock(sleeps), { chunk: 8 });
    q.add([file(size)]);
    await until(() => q.getItems()[0].state === "done");
    expect(sleeps.length).toBeGreaterThan(3);
    expect(new Set(sleeps)).toEqual(new Set([1000]));
  });

  it("BL-111: stallWatch's default timers work where setTimeout must not be called as a method (browsers)", () => {
    const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
    // like a browser: setTimeout called with another `this` throws "Illegal invocation"
    const strict = <F extends (...a: never[]) => unknown>(f: F) =>
      function (this: unknown, ...a: Parameters<F>) {
        if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
        return (f as unknown as (...x: unknown[]) => unknown)(...a);
      };
    vi.stubGlobal("setTimeout", strict(real.set));
    vi.stubGlobal("clearTimeout", strict(real.clear));
    try {
      const w = stallWatch(1000, () => {});
      w.touch();
      w.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("BL-111: stallWatch fires once without progress, never while progress keeps coming, and not after stop", () => {
    vi.useFakeTimers();
    try {
      let fired = 0;
      const w = stallWatch(STALL_MS, () => fired++);
      for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(STALL_MS - 1);
        w.touch();
      }
      expect(fired).toBe(0);
      vi.advanceTimersByTime(STALL_MS);
      expect(fired).toBe(1);
      w.touch();
      vi.advanceTimersByTime(STALL_MS * 3);
      expect(fired).toBe(1);
      const w2 = stallWatch(1000, () => fired++);
      w2.stop();
      vi.advanceTimersByTime(5000);
      expect(fired).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resyncs on 409 offset_mismatch without waiting", async () => {
    const { t, state } = fakeServer(10);
    state.stored = 4; // the server already has more than the client thinks
    const sleeps: number[] = [];
    const q = new UploadQueue("p", t, new Mem(), clock(sleeps), { chunk: 4 });
    q.add([file(10)]);
    // first create returns offset 4 (server truth) so force a mismatch by a scripted 409 instead
    await until(() => q.getItems()[0].state === "done");
    expect(sleeps).toEqual([]);
    expect(state.puts[0]).toBe(4);
    const m = fakeServer(10, [(off) => (off === 0 ? new UploadHttpError("m", 409, "offset_mismatch", 0) : null)]);
    const q2 = new UploadQueue("p", m.t, new Mem(), clock(sleeps), { chunk: 4 });
    q2.add([file(10)]);
    await until(() => q2.getItems()[0].state === "done");
    expect(sleeps).toEqual([]);
  });

  it("stops with a clear message on 413, 415 and 507 and offers a retry", async () => {
    for (const [status, code, re] of [[413, "too_large", /Too large/], [415, "bad_name", /not accepted/], [507, "no_space", /disk space/]] as const) {
      const { t } = fakeServer(10, [() => new UploadHttpError("m", status, code)]);
      const q = new UploadQueue("p", t, new Mem(), clock(), { chunk: 4 });
      q.add([file(10)]);
      await until(() => q.getItems()[0].state === "error");
      expect(q.getItems()[0].message).toMatch(re);
    }
  });

  it("waits and retries on 429", async () => {
    const { t } = fakeServer(4, [() => new UploadHttpError("m", 429, "too_many_uploads")]);
    const sleeps: number[] = [];
    const q = new UploadQueue("p", t, new Mem(), clock(sleeps), { chunk: 4 });
    q.add([file(4)]);
    await until(() => q.getItems()[0].state === "done");
    expect(sleeps).toEqual([20000]);
  });

  it("runs at most two uploads at a time", async () => {
    let live = 0, peak = 0;
    const base = fakeServer(4).t;
    const t: Transport = { ...base, async put(id, off, body, p, s) { live++; peak = Math.max(peak, live); await flush(); await flush(); live--; return { offset: off + body.size, done: true, finalName: "x" }; } };
    const q = new UploadQueue("p", t, new Mem(), clock(), { chunk: 4 });
    q.add([file(4, "a.mp4"), file(4, "b.mp4"), file(4, "c.mp4"), file(4, "d.mp4")]);
    await until(() => q.getItems().every((i) => i.state === "done"));
    expect(peak).toBe(2);
  });

  it("remembers sessions across a reload and resumes when the same file is chosen again", async () => {
    const mem = new Mem();
    const { t } = fakeServer(10, [() => null, () => new UploadHttpError("x", 0)]);
    const hang: Clock = { now: () => 0, sleep: (_ms, signal) => new Promise((r) => signal.addEventListener("abort", () => r())) };
    const q = new UploadQueue("p", t, mem, hang, { chunk: 4 });
    q.add([file(10)]);
    await until(() => q.getItems()[0].state === "waiting");
    q.pause(q.getItems()[0].id);
    expect(mem.data).toHaveLength(1);
    expect(mem.data[0]).toMatchObject({ name: "clip.mp4", size: 10, lastModified: 1, uploadId: "s1" });
    // reload: a new queue from the same storage
    const q2 = new UploadQueue("p", t, mem, clock(), { chunk: 4 });
    expect(q2.getItems()[0]).toMatchObject({ state: "needs-file" });
    expect(q2.add([file(10, "clip.mp4", 2)])).toBe(1); // a different lastModified is another file
    q2.add([file(10)]);
    await until(() => q2.getItems().some((i) => i.state === "done"));
    expect(q2.getItems().find((i) => i.state === "done")!.uploadId).toBe("s1");
    expect(mem.data.every((s) => s.lastModified !== 1)).toBe(true); // the finished one is forgotten
  });

  it("pause stops, resume continues, cancel removes the session", async () => {
    const base = fakeServer(10);
    let gate!: () => void;
    const t: Transport = {
      ...base.t,
      put: (id, off, body, p, signal) => new Promise((res, rej) => {
        signal.addEventListener("abort", () => rej(new DOMException("a", "AbortError")));
        gate = () => res({ offset: off + body.size, done: off + body.size >= 10 });
      }),
    };
    const q = new UploadQueue("p", t, new Mem(), clock(), { chunk: 4 });
    q.add([file(10)]);
    await until(() => !!gate);
    q.pause(q.getItems()[0].id);
    expect(q.getItems()[0].state).toBe("paused");
    await flush();
    q.resume(q.getItems()[0].id);
    await until(() => q.getItems()[0].state === "uploading");
    await q.remove(q.getItems()[0].id);
    expect(q.getItems()).toHaveLength(0);
    expect(base.state.cancelled).toEqual(["s1"]);
  });

  it("recreates the session once when the server lost it (404)", async () => {
    const mem = new Mem();
    mem.data = [{ id: "u1", name: "clip.mp4", size: 4, lastModified: 1, uploadId: "gone" }];
    const base = fakeServer(4);
    const t: Transport = { ...base.t, status: async () => { throw new UploadHttpError("nf", 404, "not_found"); } };
    const q = new UploadQueue("p", t, mem, clock(), { chunk: 4 });
    q.add([file(4)]);
    await until(() => q.getItems()[0].state === "done");
    expect(base.state.creates).toBe(1);
  });

  it("survives a storage that throws", async () => {
    const { t } = fakeServer(4);
    const bad: Storage = { load: () => [], save: () => { throw new Error("denied"); } };
    const q = new UploadQueue("p", t, bad, clock(), { chunk: 4 });
    q.add([file(4)]);
    await until(() => q.getItems()[0].state === "done");
  });
});

// ------------------------------------------------------------ BL-111 r3: honest bar ----
const KiB = 1024;
const MiB = 1024 * 1024;

describe("BL-111 r3: confirmed rate", () => {
  it("is the confirmed bytes over time, over a rolling window", () => {
    const r = new ConfirmedRate();
    r.reset(0, 0);
    expect(r.rate).toBe(0); // unknown before the first answer
    r.add(12_000, 1 * MiB); // 1 MiB confirmed in 12 s
    expect(r.rate).toBeCloseTo(MiB / 12, 0);
    for (let i = 2; i <= 6; i++) r.add(i * 12_000, i * MiB);
    // the link speeds up: 4 MiB in the next 12 s; the window forgets the slow start
    r.add(84_000, 10 * MiB);
    r.add(96_000, 14 * MiB);
    expect(r.span).toBeGreaterThanOrEqual(RATE_WINDOW_MS);
    expect(r.span).toBeLessThan(RATE_WINDOW_MS + 12_000);
    expect(r.rate).toBeGreaterThan(MiB / 12);
  });

  it("says slow only below SLOW_RATE measured over ≥ 10 s", () => {
    const r = new ConfirmedRate();
    r.reset(0, 0);
    r.add(5_000, 100 * KiB); // 20 KiB/s, but over 5 s only
    expect(r.slow).toBe(false);
    r.add(12_200, MiB); // ≈ 84 KiB/s over 12 s
    expect(r.slow).toBe(true);
    const fast = new ConfirmedRate();
    fast.reset(0, 0);
    fast.add(11_000, 11 * MiB);
    expect(fast.rate).toBeGreaterThan(SLOW_RATE);
    expect(fast.slow).toBe(false);
  });

  it("formats slow rates in KiB/s", () => {
    expect(formatRate(84 * KiB)).toBe("84 KiB/s");
    expect(formatRate(100)).toBe("1 KiB/s");
    expect(formatRate(3.5 * MiB)).toBe("3.5 MiB/s");
  });
});

describe("BL-111 r3: response watchdog scales with the confirmed rate", () => {
  it("is generous before any rate, 3 × chunk time after, never under 30 s", () => {
    expect(CHUNK_BYTES).toBe(MiB);
    expect(responseMsFor(MiB, 0)).toBe(FIRST_RESPONSE_MS);
    expect(FIRST_RESPONSE_MS).toBeGreaterThanOrEqual(90_000);
    expect(responseMsFor(MiB, 84 * KiB)).toBe(Math.ceil((3 * MiB * 1000) / (84 * KiB))); // ≈ 36.6 s
    expect(responseMsFor(MiB, 10 * MiB)).toBe(RESPONSE_MS);
  });

  it("never cuts a healthy 1 MiB chunk at 50 KiB/s, whatever rate was measured before", () => {
    const chunkAt50 = (MiB / (50 * KiB)) * 1000; // ≈ 20.5 s on the wire
    for (const measured of [0, 50 * KiB, 84 * KiB, 300 * KiB, MiB, 50 * MiB]) expect(responseMsFor(MiB, measured)).toBeGreaterThan(chunkAt50);
    // the first chunk (no rate yet) at 50 KiB/s, even with iOS calling it "sent" at once
    expect(responseMsFor(MiB, 0)).toBeGreaterThan(chunkAt50 * 3);
  });
});

/** a clock the test moves by hand */
function manualClock() {
  const c = { t: 0, now: () => c.t, sleep: async () => {} };
  return c;
}

describe("BL-111 r3: the bar counts only confirmed bytes", () => {
  it("browser progress is a 'sending' hint; offset and speed move only on the server's answer", async () => {
    const size = 3 * MiB;
    const clk = manualClock();
    const calls: Array<{ offset: number; responseMs?: number }> = [];
    let answer!: () => void;
    let progress!: (n: number) => void;
    const t: Transport = {
      async create(req) { return { uploadId: "s1", offset: 0, finalName: req.name }; },
      async status() { return { offset: 0, done: false }; },
      put: (_id, offset, body, onProgress, _signal, opts) => new Promise((res) => {
        calls.push({ offset, responseMs: opts?.responseMs });
        progress = onProgress;
        answer = () => res({ offset: offset + body.size, done: offset + body.size >= size });
      }),
      async cancel() {},
    };
    const q = new UploadQueue("p", t, new Mem(), clk, { chunk: MiB });
    q.add([file(size)]);
    const item = () => q.getItems()[0] as UploadItem;
    const bars: number[] = [];
    for (let i = 0; i < 3; i++) {
      await until(() => calls.length === i + 1);
      // iOS: the whole chunk "sent" at once (socket buffer)
      progress(MiB);
      expect(item().offset).toBe(i * MiB); // the bar does not move
      expect(item().sentTo).toBe((i + 1) * MiB); // only the faint hint does
      clk.t += 12_190; // ≈ 84 KiB/s through the real link
      answer();
      await until(() => item().offset === (i + 1) * MiB || item().state === "done");
      bars.push(item().offset);
      if (item().state !== "done") {
        expect(item().speed).toBeGreaterThan(80 * KiB);
        expect(item().speed).toBeLessThan(90 * KiB);
        expect(item().slow).toBe(true);
      }
    }
    expect(bars).toEqual([MiB, 2 * MiB, 3 * MiB]);
    expect(item().state).toBe("done");
    // first chunk: the generous default; then scaled to the confirmed rate (≈ 36.6 s), never the old fixed 30 s
    expect(calls[0].responseMs).toBe(FIRST_RESPONSE_MS);
    expect(calls[1].responseMs).toBeGreaterThan(35_000);
    expect(calls[1].responseMs).toBeLessThan(38_000);
  });

  it("a cut chunk drops its 'sending' bytes: they were never uploaded", async () => {
    const size = 2 * MiB;
    let stored = 0;
    let n = 0;
    const t: Transport = {
      async create(req) { return { uploadId: "s1", offset: 0, finalName: req.name }; },
      async status() { return { offset: stored, done: stored >= size }; },
      async put(_id, offset, body, onProgress) {
        onProgress(body.size);
        if (n++ === 0) throw new UploadHttpError("Connection stalled", 0, "network");
        stored = offset + body.size;
        return { offset: stored, done: stored >= size };
      },
      async cancel() {},
    };
    const q = new UploadQueue("p", t, new Mem(), manualClock(), { chunk: MiB });
    const seen: Array<{ offset: number; sentTo?: number; state: string }> = [];
    q.subscribe(() => { const i = q.getItems()[0]; if (i) seen.push({ offset: i.offset, sentTo: i.sentTo, state: i.state }); });
    q.add([file(size)]);
    await until(() => q.getItems()[0].state === "done");
    const waiting = seen.find((s) => s.state === "waiting")!;
    expect(waiting.offset).toBe(0);
    expect(waiting.sentTo).toBe(0);
  });
});

describe("BL-111 r3: browserTransport response deadline", () => {
  /** an XHR whose upload ends at once (like iOS filling its socket buffer) and answers when the test says */
  class FakeXhr {
    static last: FakeXhr;
    upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number }) => void; onload?: () => void } = {};
    status = 0; statusText = ""; responseText = "";
    onload?: () => void; onerror?: () => void; ontimeout?: () => void; onabort?: () => void; onloadend?: () => void;
    aborted = false;
    constructor() { FakeXhr.last = this; }
    open() {}
    setRequestHeader() {}
    send(body: Blob) {
      this.upload.onprogress?.({ lengthComputable: true, loaded: body.size });
      this.upload.onload?.();
    }
    abort() { this.aborted = true; this.onabort?.(); this.onloadend?.(); }
    respond(offset: number) { this.status = 200; this.responseText = JSON.stringify({ offset, done: false }); this.onload?.(); this.onloadend?.(); }
  }

  it("waits out a slow but healthy chunk and cuts only past the scaled deadline", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    try {
      const deadline = responseMsFor(MiB, 84 * KiB);
      // healthy: the answer comes after 20.5 s (1 MiB at 50 KiB/s): not cut
      const ok = browserTransport.put("s1", 0, new Blob([new Uint8Array(MiB)]), () => {}, new AbortController().signal, { responseMs: deadline });
      vi.advanceTimersByTime(20_500);
      expect(FakeXhr.last.aborted).toBe(false);
      FakeXhr.last.respond(MiB);
      await expect(ok).resolves.toMatchObject({ offset: MiB });
      // silent: no answer at all → cut right after the deadline, not before
      const dead = browserTransport.put("s1", MiB, new Blob([new Uint8Array(MiB)]), () => {}, new AbortController().signal, { responseMs: deadline });
      const caught = dead.catch((e) => e);
      vi.advanceTimersByTime(deadline - 1);
      expect(FakeXhr.last.aborted).toBe(false);
      vi.advanceTimersByTime(2);
      expect(FakeXhr.last.aborted).toBe(true);
      expect(await caught).toMatchObject({ status: 0, message: "Connection stalled" });
      // no deadline given: the generous first-chunk default
      const first = browserTransport.put("s1", 0, new Blob([new Uint8Array(10)]), () => {}, new AbortController().signal);
      const firstCaught = first.catch((e) => e);
      vi.advanceTimersByTime(FIRST_RESPONSE_MS - 1);
      expect(FakeXhr.last.aborted).toBe(false);
      vi.advanceTimersByTime(2);
      expect(FakeXhr.last.aborted).toBe(true);
      await firstCaught;
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
