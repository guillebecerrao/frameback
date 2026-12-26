/**
 * What the owner had on screen when approving (PROTOCOL §9.9): a token of the content of an open file, so that a file changed
 * under the same name meanwhile is not approved without being seen. `sha256:…` of the bytes; for a large file, which would keep the
 * owner waiting, `stat:…` of its inode, size, date and change time (writing cannot set that last one back).
 */
import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";

/** read whole in well under a second */
export const SEEN_HASH_MAX = 32 * 1024 ** 2;

export async function statToken(fh: FileHandle): Promise<string> {
  const st = await fh.stat({ bigint: true });
  return `stat:${[st.ino, st.size, st.mtimeNs, st.ctimeNs].join("-")}`;
}

export const contentToken = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** The token, and the bytes that it is of unless the file is large. */
export async function seenToken(fh: FileHandle): Promise<{ token: string; bytes: Buffer | null }> {
  if ((await fh.stat()).size > SEEN_HASH_MAX) return { token: await statToken(fh), bytes: null };
  const bytes = await fh.readFile();
  return { token: contentToken(bytes), bytes };
}
