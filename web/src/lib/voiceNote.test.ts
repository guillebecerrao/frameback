import { describe, expect, it } from "vitest";
import {
  extensionForMime,
  formatDuration,
  isAppleWebKit,
  micProblemOf,
  micProblemText,
  pickVoiceMime,
  recorderProblem,
  voiceFileName,
  VoiceRecorder,
  type RecorderEnv,
} from "./voiceNote";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const ANDROID = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";

describe("format choice", () => {
  it("iOS (any browser) and Safari record audio/mp4; others webm", () => {
    expect([IPHONE, IPHONE_CHROME].map(isAppleWebKit)).toEqual([true, true]);
    expect([CHROME, ANDROID].map(isAppleWebKit)).toEqual([false, false]);
    const all = () => true;
    expect(pickVoiceMime(all, IPHONE)).toMatch(/^audio\/mp4/);
    expect(pickVoiceMime(all, CHROME)).toMatch(/^audio\/webm/);
    expect(pickVoiceMime((t) => t === "audio/mp4", IPHONE)).toBe("audio/mp4");
    expect(pickVoiceMime((t) => t.startsWith("audio/ogg"), CHROME)).toBe("audio/ogg;codecs=opus");
    expect(pickVoiceMime(() => false, CHROME)).toBeNull();
    expect(pickVoiceMime(undefined, IPHONE)).toBeNull();
    expect(pickVoiceMime(() => { throw new Error("x"); }, IPHONE)).toBeNull();
  });
  it("extensions are in the server allowlist; names are dated and never carry the user's text", () => {
    expect(["audio/mp4", "audio/mp4;codecs=mp4a.40.2", "audio/aac", "", null, "audio/webm;codecs=opus", "audio/ogg"].map(extensionForMime)).toEqual(["m4a", "m4a", "m4a", "m4a", "m4a", "webm", "ogg"]);
    expect(voiceFileName(new Date(2026, 10, 22, 8, 4, 9), "m4a")).toBe("2026-11-22_080409_voz.m4a");
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(65_400)).toBe("1:05");
  });
});

describe("problems → clear messages", () => {
  it("maps environment and errors", () => {
    expect(recorderProblem({ isSecureContext: false })).toBe("insecure");
    expect(recorderProblem({ isSecureContext: true })).toBe("unsupported");
    expect(micProblemOf({ name: "NotAllowedError" })).toBe("denied");
    expect(micProblemOf({ name: "SecurityError" })).toBe("denied");
    expect(micProblemOf({ name: "NotFoundError" })).toBe("no-mic");
    expect(micProblemOf({ name: "NotReadableError" })).toBe("busy");
    expect(micProblemOf(new Error("?"))).toBe("other");
    for (const p of ["insecure", "unsupported", "denied", "no-mic", "busy", "other"] as const) expect(micProblemText(p)).toMatch(/upload an audio file/i);
  });
});

// ------------------------------------------------------------- fake browser --

class FakeTrack {
  stopped = false;
  stop() { this.stopped = true; }
}
function fakeEnv(opts: { deny?: string; types?: string[] } = {}) {
  const tracks: FakeTrack[] = [];
  const created: { mime?: string }[] = [];
  class FakeRecorder {
    static isTypeSupported = (t: string) => (opts.types ?? ["audio/mp4"]).includes(t);
    state: "inactive" | "recording" = "inactive";
    mimeType: string;
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    constructor(_s: unknown, o?: { mimeType?: string }) {
      this.mimeType = o?.mimeType ?? "";
      created.push({ mime: o?.mimeType });
    }
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob([new Uint8Array(300)], { type: this.mimeType }) });
      this.onstop?.();
    }
  }
  const env: RecorderEnv = {
    isSecureContext: true,
    getUserMedia: async () => {
      if (opts.deny) throw Object.assign(new Error("no"), { name: opts.deny });
      const t = new FakeTrack();
      tracks.push(t);
      return { getTracks: () => [t] } as unknown as MediaStream;
    },
    MediaRecorder: FakeRecorder as unknown as RecorderEnv["MediaRecorder"],
  };
  return { env, tracks, created };
}

describe("VoiceRecorder", () => {
  it("records audio/mp4 on iPhone, names the file, releases the microphone", async () => {
    const { env, tracks, created } = fakeEnv();
    let t = 1000;
    const r = new VoiceRecorder(env, { ua: IPHONE, now: () => t, date: () => new Date(2026, 10, 22, 10, 15, 0), createUrl: () => "blob:x", revokeUrl: () => {} });
    await r.start();
    expect(r.get().s).toBe("recording");
    expect(created[0].mime).toMatch(/^audio\/mp4/);
    t = 6000;
    const file = await r.stop();
    expect(file?.name).toBe("2026-11-22_101500_voz.m4a");
    expect(file?.type).toBe("audio/mp4");
    expect(file?.size).toBe(300);
    expect(r.get()).toMatchObject({ s: "recorded", ms: 5000, url: "blob:x" });
    expect(tracks.every((x) => x.stopped)).toBe(true);
    r.reset();
    expect(r.get().s).toBe("idle");
  });

  it("webm elsewhere", async () => {
    const { env } = fakeEnv({ types: ["audio/webm;codecs=opus", "audio/mp4"] });
    const r = new VoiceRecorder(env, { ua: CHROME, createUrl: () => null });
    await r.start();
    expect((await r.stop())?.name).toMatch(/_voz\.webm$/);
  });

  it("permission denied → error state 'denied' (the UI then offers the file picker); nothing left open", async () => {
    const { env, tracks } = fakeEnv({ deny: "NotAllowedError" });
    const r = new VoiceRecorder(env, {});
    await r.start();
    expect(r.get()).toEqual({ s: "error", problem: "denied" });
    expect(tracks).toHaveLength(0);
  });

  it("insecure page (http over the network) → 'insecure' without asking", async () => {
    let asked = false;
    const r = new VoiceRecorder({ isSecureContext: false, getUserMedia: async () => ((asked = true), ({} as MediaStream)) }, {});
    await r.start();
    expect(r.get()).toEqual({ s: "error", problem: "insecure" });
    expect(asked).toBe(false);
  });

  it("reset while recording discards it and frees the microphone", async () => {
    const { env, tracks } = fakeEnv();
    const r = new VoiceRecorder(env, { ua: IPHONE });
    await r.start();
    r.reset();
    expect(r.get().s).toBe("idle");
    expect(tracks[0].stopped).toBe(true);
    expect(await r.stop()).toBeNull();
  });
});
