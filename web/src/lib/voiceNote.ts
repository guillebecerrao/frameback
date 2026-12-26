/**
 * Voice notes for the agent (EP-005 §5, BL-068): record in the browser with MediaRecorder (`audio/mp4` on iOS Safari,
 * `audio/webm` elsewhere), then hand the file to the resumable upload queue with dest `context`.
 *
 * Framework-free and injectable (getUserMedia, MediaRecorder, clock) so the state machine is tested in node.
 * Recording needs a secure context (HTTPS or localhost) and the microphone permission; every failure maps to a
 * clear message and the UI offers "upload an audio file" instead.
 */

/** iPhone / iPad (every browser there is WebKit) and desktop Safari: record `audio/mp4` (AAC). */
export function isAppleWebKit(ua: string): boolean {
  return /AppleWebKit/.test(ua) && !/Chrome\/|Chromium|Android|Edg\//.test(ua);
}

const WEBM = ["audio/webm;codecs=opus", "audio/webm"];
const MP4 = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4"];
const OGG = ["audio/ogg;codecs=opus"];

/** The container to ask MediaRecorder for, or null to let the browser choose. */
export function pickVoiceMime(isTypeSupported: ((t: string) => boolean) | undefined, ua: string): string | null {
  if (!isTypeSupported) return null;
  const order = isAppleWebKit(ua) ? [...MP4, ...WEBM, ...OGG] : [...WEBM, ...MP4, ...OGG];
  for (const t of order) {
    try {
      if (isTypeSupported(t)) return t;
    } catch {
      /* some browsers throw on unknown strings */
    }
  }
  return null;
}

/** File extension for a recorded MIME type (all in the server's allowlist). */
export function extensionForMime(mime: string | null | undefined): "m4a" | "webm" | "ogg" {
  const m = (mime ?? "").toLowerCase();
  if (m.includes("webm")) return "webm";
  if (m.includes("ogg")) return "ogg";
  return "m4a"; // audio/mp4, audio/aac, audio/x-m4a, or unknown (Safari leaves it empty sometimes)
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `YYYY-MM-DD_HHMMSS_voz.<ext>` in the phone's local time (same stamp as notes: `…_nota.md`). */
export function voiceFileName(d: Date, ext: string): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_voz.${ext}`;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** Auto-stop after this long (a forgotten recording must not fill the phone's memory). */
export const MAX_VOICE_MS = 30 * 60 * 1000;

export type MicProblem = "insecure" | "unsupported" | "denied" | "no-mic" | "busy" | "other";

export interface RecorderEnv {
  isSecureContext?: boolean;
  getUserMedia?: (c: MediaStreamConstraints) => Promise<MediaStream>;
  MediaRecorder?: { new (s: MediaStream, o?: MediaRecorderOptions): MediaRecorder; isTypeSupported?: (t: string) => boolean };
}

/** Can this page record at all? null = yes (the permission is asked on the first tap). */
export function recorderProblem(env: RecorderEnv): MicProblem | null {
  if (env.isSecureContext === false) return "insecure";
  if (!env.getUserMedia || !env.MediaRecorder) return "unsupported";
  return null;
}

/** The getUserMedia / MediaRecorder error → what to tell the user. */
export function micProblemOf(err: unknown): MicProblem {
  const name = (err as { name?: string })?.name ?? "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") return "no-mic";
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") return "busy";
  return "other";
}

export function micProblemText(p: MicProblem): string {
  switch (p) {
    case "insecure":
      return "Recording needs a secure (https) connection to Frameback. You can still upload an audio file, e.g. from Voice Memos.";
    case "unsupported":
      return "This browser cannot record audio. Upload an audio file instead (e.g. from Voice Memos).";
    case "denied":
      return "Microphone access was denied. Allow it in the browser's site settings (on iPhone: Settings ▸ Safari ▸ Microphone) and try again, or upload an audio file.";
    case "no-mic":
      return "No microphone was found. Upload an audio file instead.";
    case "busy":
      return "The microphone is busy (another app may be using it). Close it and try again, or upload an audio file.";
    default:
      return "Could not start recording. Try again, or upload an audio file.";
  }
}

export type VoiceState =
  | { s: "idle" }
  | { s: "asking" }
  | { s: "recording"; startedAt: number; elapsed: number }
  | { s: "recorded"; file: File; url: string | null; ms: number }
  | { s: "error"; problem: MicProblem };

/**
 * One recording at a time. `start()` asks for the microphone and records; `stop()` produces a `File` named
 * `YYYY-MM-DD_HHMMSS_voz.<ext>`; `reset()` releases everything. The microphone is always released on stop / reset.
 */
export class VoiceRecorder {
  private state: VoiceState = { s: "idle" };
  private listeners = new Set<() => void>();
  private stream: MediaStream | null = null;
  private rec: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedDate = new Date();

  constructor(
    private env: RecorderEnv,
    private opts: { ua?: string; now?: () => number; date?: () => Date; createUrl?: (b: Blob) => string | null; revokeUrl?: (u: string) => void; maxMs?: number } = {},
  ) {}

  get = (): VoiceState => this.state;
  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private set(s: VoiceState) {
    this.state = s;
    for (const l of this.listeners) l();
  }

  async start(): Promise<void> {
    if (this.state.s === "asking" || this.state.s === "recording") return;
    this.discardRecorded();
    const problem = recorderProblem(this.env);
    if (problem) return this.set({ s: "error", problem });
    this.set({ s: "asking" });
    try {
      this.stream = await this.env.getUserMedia!({ audio: true });
    } catch (e) {
      this.release();
      return this.set({ s: "error", problem: micProblemOf(e) });
    }
    if ((this.state as VoiceState).s !== "asking") return this.release(); // reset while the permission prompt was open
    const Rec = this.env.MediaRecorder!;
    const mime = pickVoiceMime(Rec.isTypeSupported?.bind(Rec), this.opts.ua ?? "");
    try {
      this.rec = mime ? new Rec(this.stream, { mimeType: mime }) : new Rec(this.stream);
    } catch {
      try {
        this.rec = new Rec(this.stream);
      } catch (e) {
        this.release();
        return this.set({ s: "error", problem: micProblemOf(e) === "other" ? "unsupported" : micProblemOf(e) });
      }
    }
    this.chunks = [];
    this.rec.ondataavailable = (ev: BlobEvent) => {
      if (ev.data && ev.data.size > 0) this.chunks.push(ev.data);
    };
    this.startedDate = this.opts.date ? this.opts.date() : new Date();
    const startedAt = this.now();
    try {
      this.rec.start(1000);
    } catch (e) {
      this.release();
      return this.set({ s: "error", problem: micProblemOf(e) });
    }
    this.set({ s: "recording", startedAt, elapsed: 0 });
    const max = this.opts.maxMs ?? MAX_VOICE_MS;
    this.timer = setInterval(() => {
      if (this.state.s !== "recording") return;
      const elapsed = this.now() - this.state.startedAt;
      this.set({ ...this.state, elapsed });
      if (elapsed >= max) void this.stop();
    }, 250);
  }

  /** Stops and builds the file. Resolves with it (null if nothing was recorded). */
  stop(): Promise<File | null> {
    const rec = this.rec;
    if (this.state.s !== "recording" || !rec) return Promise.resolve(null);
    const startedAt = this.state.startedAt;
    return new Promise<File | null>((resolve) => {
      const finish = () => {
        const ms = this.now() - startedAt;
        const type = rec.mimeType || this.chunks[0]?.type || "audio/mp4";
        const blob = new Blob(this.chunks, { type });
        this.release();
        if (blob.size === 0) {
          this.set({ s: "error", problem: "other" });
          return resolve(null);
        }
        const file = new File([blob], voiceFileName(this.startedDate, extensionForMime(type)), { type: type.split(";")[0], lastModified: this.startedDate.getTime() });
        const url = this.opts.createUrl ? this.opts.createUrl(file) : typeof URL !== "undefined" && URL.createObjectURL ? URL.createObjectURL(file) : null;
        this.set({ s: "recorded", file, url, ms });
        resolve(file);
      };
      rec.onstop = finish;
      try {
        if (rec.state === "inactive") finish();
        else rec.stop();
      } catch {
        finish();
      }
    });
  }

  /** Back to idle: stops a recording without keeping it, releases the microphone and the preview URL. */
  reset(): void {
    if (this.rec) {
      this.rec.ondataavailable = null;
      this.rec.onstop = null;
      try {
        if (this.rec.state !== "inactive") this.rec.stop();
      } catch {
        /* already stopped */
      }
    }
    this.release();
    this.discardRecorded();
    this.set({ s: "idle" });
  }

  private discardRecorded() {
    if (this.state.s === "recorded" && this.state.url) {
      const revoke = this.opts.revokeUrl ?? ((u: string) => URL.revokeObjectURL?.(u));
      revoke(this.state.url);
    }
  }

  private release() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.rec = null;
  }
}

/** The page's recorder environment (browser). */
export function browserRecorderEnv(): RecorderEnv {
  if (typeof window === "undefined") return {};
  const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  return {
    isSecureContext: window.isSecureContext,
    getUserMedia: md?.getUserMedia ? (c) => md.getUserMedia(c) : undefined,
    MediaRecorder: typeof MediaRecorder !== "undefined" ? MediaRecorder : undefined,
  };
}
