/**
 * EP-009 (BL-147): one file operation at a time for everything that archiving does on disks.
 *
 * Node has four threads for files, for the whole server. A network disk that dies leaves each operation on it waiting, for minutes or
 * for ever, with its thread: four of them and nothing works any more, not even opening a review. Through here only one can be
 * taken. The others wait their turn, and give up when the one ahead does not answer.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { FinalError } from "./finals.js";

const inside = new AsyncLocalStorage<DiskLane>();

export class DiskLane {
  private readonly queue: (() => void)[] = [];
  /** when the operation under way started; null = none */
  private since: number | null = null;

  constructor(private readonly limitMs: number) {}

  /** What is called from inside another one does not wait for itself. */
  run = <T>(fn: () => Promise<T>): Promise<T> => {
    if (inside.getStore() === this) return fn();
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        clearTimeout(timer);
        this.since = Date.now();
        inside.run(this, fn).then(resolve, reject).finally(() => {
          this.since = null;
          this.queue.shift()?.();
        });
      };
      const check = () => {
        const waited = this.since === null ? 0 : Date.now() - this.since;
        if (waited < this.limitMs) return void (timer = setTimeout(check, this.limitMs - waited));
        this.queue.splice(this.queue.indexOf(start), 1);
        reject(new FinalError(503, "disk_silent", "A disk does not answer. Connect it again, or eject it, and try again."));
      };
      let timer: NodeJS.Timeout | undefined;
      if (this.since === null) return start();
      timer = setTimeout(check, this.limitMs);
      this.queue.push(start);
    });
  };

  wrap = <A extends unknown[], T>(fn: (...a: A) => Promise<T>) => (...a: A): Promise<T> => this.run(() => fn(...a));

  private handle(fh: FileHandle): FileHandle {
    return new Proxy(fh, {
      get: (_t, k) => {
        const v = Reflect.get(fh, k, fh) as unknown;
        return typeof v === "function" ? (...a: unknown[]) => this.run(() => Promise.resolve((v as (...a: unknown[]) => unknown).apply(fh, a))) : v;
      },
    });
  }

  /** `fs/promises`, one at a time, and so are the operations of the files it opens. */
  fs: typeof fsp = new Proxy(fsp, {
    get: (t, k) => {
      const v = Reflect.get(t, k) as unknown;
      if (typeof v !== "function") return v;
      return async (...a: unknown[]) => {
        const r = await this.run(() => (v as (...a: unknown[]) => Promise<unknown>).apply(t, a));
        return k === "open" ? this.handle(r as FileHandle) : r;
      };
    },
  });
}

export const lane = new DiskLane(60_000);
