/**
 * SHA-256 of a file, in blocks, and reading a copy from its disk and not from this computer's memory (EP-009).
 *
 * What was just written is still in memory, and reading it back proves nothing about the disk. Turning the cache off for the
 * reading (`F_NOCACHE`, `dd iflag=direct`) is not enough: macOS still answers with what it already has. `uncache` takes the file
 * out of memory first, as the system allows any program to do: it maps it (without reading it), asks to forget it
 * (`msync` + `MS_INVALIDATE`) and looks that no page is left (`mincore`). Node cannot call those; `osascript`, part of macOS, can.
 * It drives no other application, so it needs no permission. Tested by changing the disk under a mounted image.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as FS } from "node:fs";
import { lane } from "./disk-lane.js";
import { childEnv } from "../core/index.js";

const fsp = lane.fs;
export const CHUNK = 4 * 1024 * 1024;

/** SHA-256 of a regular file (never through a symlink). `step` runs after every block and may throw to stop. */
export async function hashFile(abs: string, step: (bytes: number) => Promise<void> | void = () => undefined): Promise<string> {
  const fh = await fsp.open(abs, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  try {
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(CHUNK);
    for (let pos = 0; ; ) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) return hash.digest("hex");
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
      await step(bytesRead);
    }
  } finally {
    await fh.close();
  }
}

/** A regular file as text: never through a symlink, never waiting on a FIFO. */
export async function readPlain(abs: string, maxBytes = Infinity): Promise<string> {
  const fh = await fsp.open(abs, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBytes) throw new Error("not a regular file, or too big");
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

/** The paths come as arguments, never inside this text. Answers with one character per file: 1 = nothing of it is in memory. */
const FORGET = `
ObjC.import("Foundation");
ObjC.bindFunction("mmap", ["void *", ["void *", "unsigned long", "int", "int", "int", "long long"]]);
ObjC.bindFunction("msync", ["int", ["void *", "unsigned long", "int"]]);
ObjC.bindFunction("mincore", ["int", ["void *", "unsigned long", "void *"]]);
ObjC.bindFunction("munmap", ["int", ["void *", "unsigned long"]]);
ObjC.bindFunction("getpagesize", ["int", []]);
function run(argv) {
  const page = $.getpagesize();
  return argv.map((file) => {
    const fh = $.NSFileHandle.fileHandleForReadingAtPath(file);
    if (fh.isNil()) return "0";
    let ok = false;
    const size = Number(fh.seekToEndOfFile);
    if (size === 0) ok = true;
    else {
      const at = $.mmap($(), size, 1, 1, fh.fileDescriptor, 0);
      if ($.msync(at, size, 2) === 0) {
        const pages = Math.ceil(size / page);
        const seen = $.NSMutableData.dataWithLength(pages);
        ok = $.mincore(at, size, seen.mutableBytes) === 0 && seen.isEqualToData($.NSMutableData.dataWithLength(pages));
      }
      $.munmap(at, size);
    }
    fh.closeFile;
    return ok ? "1" : "0";
  }).join("");
}`;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Takes these files (regular ones, already written to the disk) out of memory. Returns those that certainly are: the next reading comes from the disk. */
export async function uncache(files: string[]): Promise<Set<string>> {
  if (process.platform !== "darwin") return new Set();
  const out = await forget(files);
  // the system's search may be reading a file that was just written: again in a moment
  for (let n = 0; n < 3 && out.size < files.length; n++) {
    await pause(1000);
    for (const f of await forget(files.filter((f) => !out.has(f)))) out.add(f);
  }
  return out;
}

async function forget(files: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < files.length; ) {
    // one process for many files; the system limits how long the arguments may be
    const batch: string[] = [];
    for (let bytes = 0; i < files.length && batch.length < 500 && (!batch.length || bytes + Buffer.byteLength(files[i]) < 200_000); i++) {
      batch.push(files[i]);
      bytes += Buffer.byteLength(files[i]);
    }
    const answer = await new Promise<string>((resolve) =>
      execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", FORGET, ...batch], { env: childEnv(), timeout: 600_000 }, (e, text) => resolve(e ? "" : text.trim())),
    );
    if (answer.length === batch.length) batch.forEach((f, n) => answer[n] === "1" && out.add(f));
  }
  return out;
}
