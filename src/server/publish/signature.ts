/**
 * The signature of the publication records (BL-135). They live in the project, where whoever can write could forge them, so a
 * record acts only if this Frameback signed it. HMAC-SHA256 with a random secret of `$FRAMEBACK_HOME/publish-signature.json`
 * (0600, made on first use; it never leaves the server), over the whole file and the real path of the project: copied to another
 * project, or moved with it, a record is only read. An older signed version of a record is also valid: see SECURITY.md.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { assertPrivateHome, tightenPrivate, withFileLock, writePrivateJson } from "../home-file.js";
import { PublishError } from "./approved.js";

export const SIGNATURE_FILE = "publish-signature.json";
const HEX_256 = /^[0-9a-f]{64}$/;

/** What is signed: a record of one kind is never valid as the other. */
export type RecordKind = "frameback.publication" | "frameback.linked-post";

export class RecordSigner {
  private readonly file: string;

  constructor(home: string, private readonly root?: string) {
    this.file = path.join(home, SIGNATURE_FILE);
  }

  /** null: there is none yet. Throws when it is damaged: it is never replaced, every record would stop acting. */
  private async read(): Promise<Buffer | null> {
    await tightenPrivate(this.file);
    const text = await fs.readFile(this.file, "utf8").catch((e) => {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    });
    if (text === null) return null;
    const { secret } = JSON.parse(text) as { secret?: unknown };
    if (typeof secret !== "string" || !HEX_256.test(secret)) throw new Error("damaged");
    return Buffer.from(secret, "hex");
  }

  private async readOrMake(): Promise<Buffer> {
    try {
      await assertPrivateHome(path.dirname(this.file), this.root);
    } catch (e) {
      throw new PublishError(409, "signature_unavailable", (e as Error).message);
    }
    try {
      return (await this.read()) ?? (await withFileLock(this.file, async () => {
        const made = await this.read(); // another server may have been first
        if (made) return made;
        const secret = randomBytes(32);
        await writePrivateJson(this.file, { version: 1, secret: secret.toString("hex") });
        return secret;
      }));
    } catch {
      // without the detail: it could quote the file
      throw new PublishError(409, "signature_unavailable", `the secret that signs the publication records cannot be read or saved: check ${SIGNATURE_FILE} in the Frameback folder`);
    }
  }

  private hmac(secret: Buffer, kind: RecordKind, projectReal: string, content: object): Buffer {
    return createHmac("sha256", secret).update(JSON.stringify([kind, projectReal, content])).digest();
  }

  async sign<T extends object>(projectReal: string, content: T, kind: RecordKind = "frameback.publication"): Promise<T & { signature: string }> {
    return { ...content, signature: this.hmac(await this.readOrMake(), kind, projectReal, content).toString("hex") };
  }

  /** `(file) => did this Frameback write it, here?`, for the parsed content of each file. Never throws: without the secret, none. */
  async verifier(projectReal: string, kind: RecordKind = "frameback.publication"): Promise<(file: unknown) => boolean> {
    const secret = await this.read().catch(() => null);
    return (file) => {
      if (!secret || typeof file !== "object" || file === null) return false;
      const { signature, ...content } = file as { signature?: unknown };
      return typeof signature === "string" && HEX_256.test(signature) && timingSafeEqual(Buffer.from(signature, "hex"), this.hmac(secret, kind, projectReal, content));
    };
  }
}
