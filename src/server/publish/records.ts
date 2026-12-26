/**
 * What a project keeps about publishing, without secrets: `.frameback/publish.json` (its connection, profile and accounts)
 * `.frameback/publications/<id>.json` (one record per publication) and `.frameback/publication-links/<id>.json` (one per post
 * made elsewhere that the owner linked to a piece). Writers hold the project lock.
 */
import { constants as FS, promises as fsp } from "node:fs";
import path from "node:path";
import { FRAMEBACK_DIR, LinkedPost, Publication, PublishSettings } from "../../core/index.js";
import { fsyncDir, plainDir, writeFileSynced } from "../finals.js";
import { PublishError } from "./approved.js";
import type { RecordKind, RecordSigner } from "./signature.js";

export const SETTINGS_FILE = "publish.json";
export const PUBLICATIONS_DIR = "publications";
export const LINKS_DIR = "publication-links";
/** 20 networks with the longest text and title */
const MAX_RECORD_BYTES = 4 * 1024 * 1024;

async function readPlain(file: string): Promise<string | null> {
  let fh;
  try {
    fh = await fsp.open(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_RECORD_BYTES) throw new Error("not a plain file");
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

/** null: nothing chosen yet, or a file that cannot be read (the owner chooses again: nothing is guessed). */
export async function readSettings(projectReal: string): Promise<PublishSettings | null> {
  const dir = await plainDir(projectReal, FRAMEBACK_DIR, false);
  if (!dir) return null;
  try {
    const parsed = PublishSettings.safeParse(JSON.parse((await readPlain(path.join(dir, SETTINGS_FILE))) ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function writeSettings(projectReal: string, settings: PublishSettings): Promise<void> {
  const dir = (await plainDir(projectReal, FRAMEBACK_DIR, true))!;
  await writeFileSynced(path.join(dir, SETTINGS_FILE), `${JSON.stringify(settings, null, 2)}\n`);
}

const newestFirst = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);

/**
 * Every record, newest first, and the names of the files that cannot be read. `foreign`: not signed by this Frameback for this
 * project (`signature.ts`). They may be true, so they count as possible duplicates; nothing is ever done with them.
 */
export const readRecords = (projectReal: string, signer: RecordSigner) => readSigned(projectReal, signer, PUBLICATIONS_DIR, "frameback.publication", (file) => Publication.parse(file));

/** The same of the linked posts. */
export const readLinks = (projectReal: string, signer: RecordSigner) => readSigned(projectReal, signer, LINKS_DIR, "frameback.linked-post", (file) => LinkedPost.parse(file));

async function readSigned<T extends { id: string; createdAt: string }>(projectReal: string, signer: RecordSigner, folder: string, kind: RecordKind, parse: (file: unknown) => T): Promise<{ records: T[]; foreign: T[]; unreadable: string[] }> {
  const records: T[] = [];
  const foreign: T[] = [];
  const unreadable: string[] = [];
  const dir = await plainDir(projectReal, `${FRAMEBACK_DIR}/${folder}`, false);
  if (!dir) return { records, foreign, unreadable };
  const signed = await signer.verifier(projectReal, kind);
  for (const name of await fsp.readdir(dir)) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue;
    try {
      const file = JSON.parse((await readPlain(path.join(dir, name))) ?? "");
      const rec = parse(file);
      if (`${rec.id}.json` !== name) throw new Error("name and id differ");
      (signed(file) ? records : foreign).push(rec);
    } catch {
      unreadable.push(name);
    }
  }
  return { records: records.sort(newestFirst), foreign: foreign.sort(newestFirst), unreadable: unreadable.sort() };
}

/** To act on it: one that is not signed is refused. */
export async function readRecord(projectReal: string, signer: RecordSigner, id: string): Promise<Publication> {
  const { records, foreign } = await readRecords(projectReal, signer);
  const rec = records.find((r) => r.id === id);
  if (!rec && foreign.some((r) => r.id === id)) throw new PublishError(409, "foreign_record", "this record was not made by this Frameback, or it was changed or moved: nothing can be done with it from here. Look at the network or at the provider");
  if (!rec) throw new PublishError(404, "not_found", "no such publication in this project");
  return rec;
}

/** Signed and on disk (fsynced, folder included) when it returns. */
export async function writeRecord(projectReal: string, signer: RecordSigner, rec: Publication): Promise<void> {
  const signed = await signer.sign(projectReal, Publication.parse(rec));
  const dir = (await plainDir(projectReal, `${FRAMEBACK_DIR}/${PUBLICATIONS_DIR}`, true))!;
  await writeFileSynced(path.join(dir, `${rec.id}.json`), `${JSON.stringify(signed, null, 2)}\n`);
  await fsyncDir(dir);
}

export async function writeLink(projectReal: string, signer: RecordSigner, link: LinkedPost): Promise<void> {
  const signed = await signer.sign(projectReal, LinkedPost.parse(link), "frameback.linked-post");
  const dir = (await plainDir(projectReal, `${FRAMEBACK_DIR}/${LINKS_DIR}`, true))!;
  await writeFileSynced(path.join(dir, `${link.id}.json`), `${JSON.stringify(signed, null, 2)}\n`);
  await fsyncDir(dir);
}

/** Whatever it says, signed or not: it only served to look. `id` must be a `LINKED_POST_ID`. false: it was not there. */
export async function removeLink(projectReal: string, id: string): Promise<boolean> {
  const dir = await plainDir(projectReal, `${FRAMEBACK_DIR}/${LINKS_DIR}`, false);
  if (!dir) return false;
  try {
    await fsp.unlink(path.join(dir, `${id}.json`));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  await fsyncDir(dir);
  return true;
}
