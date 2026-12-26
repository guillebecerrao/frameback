/**
 * BL-118 — one audio decode per file. The waveform routes (the deliverable's Audio lane and each speaker's lane) all
 * read the 10 ms peak windows of a file from here, and reduce them to whatever `buckets` was asked for in memory, so a
 * request never starts a decode for a file that is decoded, being decoded, or cached.
 *
 * - in flight: one promise per file identity (path, size, mtime), whatever route or review asked;
 * - memory: an LRU bounded in bytes (Uint16 windows: ~0.7 MB per hour of audio);
 * - disk: `<dir>/<sha256 of the identity>.u16` (little-endian uint16 windows), written atomically, survives restarts;
 * - failures (no audio, killed by the decode timeout) are remembered for a minute, so retrying cannot keep ffmpeg busy.
 * The decode itself is limited and timed out process-wide (`decodePeaks` in core/probe.ts).
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { peakWindows } from "../core/index.js";

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const FAILURE_TTL_MS = 60_000;

export class PeakCache {
  private mem = new Map<string, Uint16Array>();
  private bytes = 0;
  private inflight = new Map<string, Promise<Uint16Array | null>>();
  private failed = new Map<string, number>();

  constructor(private dir: string | null, private maxBytes = DEFAULT_MAX_BYTES, private decode: (file: string, demux?: string) => Promise<ArrayLike<number> | null> = peakWindows) {}

  /**
   * The peak windows of `abs` (PEAK_WINDOW_RATE per second of file time), or null (no audio, ffmpeg missing or killed).
   * `demux`: read it only as that format (a track of a live version, whose kind its manifest fixes).
   */
  async get(abs: string, demux?: string): Promise<Uint16Array | null> {
    const st = await fs.stat(abs).catch(() => null);
    if (!st?.isFile()) return null;
    const key = `${abs}\u0000${st.size}\u0000${Math.floor(st.mtimeMs)}${demux ? `\u0000${demux}` : ""}`;
    const hit = this.mem.get(key);
    if (hit) {
      this.mem.delete(key);
      this.mem.set(key, hit);
      return hit;
    }
    const failedAt = this.failed.get(key);
    if (failedAt != null && Date.now() - failedAt < FAILURE_TTL_MS) return null;
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.load(key, demux).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    return pending;
  }

  private async load(key: string, demux?: string): Promise<Uint16Array | null> {
    const file = this.dir ? path.join(this.dir, `${createHash("sha256").update(key).digest("hex").slice(0, 40)}.u16`) : null;
    const fromDisk = file ? await fs.readFile(file).catch(() => null) : null;
    let windows: Uint16Array | null = null;
    if (fromDisk && fromDisk.length >= 2) {
      windows = new Uint16Array(fromDisk.buffer.slice(fromDisk.byteOffset, fromDisk.byteOffset + fromDisk.length - (fromDisk.length % 2)));
    } else {
      const fine = await this.decode(key.slice(0, key.indexOf("\u0000")), demux);
      if (fine?.length) {
        windows = Uint16Array.from(fine as ArrayLike<number>, (v) => Math.min(65535, v));
        if (file) {
          await fs.mkdir(path.dirname(file), { recursive: true }).catch(() => {});
          const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
          await fs.writeFile(tmp, Buffer.from(windows.buffer, windows.byteOffset, windows.byteLength))
            .then(() => fs.rename(tmp, file))
            .catch(() => fs.rm(tmp, { force: true }));
        }
      }
    }
    if (!windows) {
      this.failed.set(key, Date.now());
      return null;
    }
    this.failed.delete(key);
    this.remember(key, windows);
    return windows;
  }

  private remember(key: string, windows: Uint16Array) {
    if (windows.byteLength > this.maxBytes) return;
    this.mem.set(key, windows);
    this.bytes += windows.byteLength;
    for (const [k, v] of this.mem) {
      if (this.bytes <= this.maxBytes) break;
      this.mem.delete(k);
      this.bytes -= v.byteLength;
    }
  }
}
