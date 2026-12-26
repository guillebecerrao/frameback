/**
 * Named publishing connections (EP-008, BL-132): a name, a provider and its key. They belong to the user, not to a
 * project: `$FRAMEBACK_HOME/publish.json` (0600), edited only by `frameback publish connect | disconnect` on this
 * computer; no HTTP route writes it or answers a key. A connection may also come from the environment:
 * `FRAMEBACK_PUBLISH_CONNECTION_<NAME>=<provider>:<key>` (`MY_BRAND` → `my-brand`), which wins over a saved one.
 *
 * Every connection has a random `id`, the only thing that says "the same one": projects and records keep it. Making a
 * connection again or replacing its key gives a new one, because the new key may belong to another account. For the
 * environment, `publish-env.json` (0600) remembers the id given to each name + provider + key, with the key as a salted
 * hash: the same value keeps its id across restarts. Without that file (a new FRAMEBACK_HOME) the id is new.
 */
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { CONNECTION_ENV_PREFIX, CONNECTION_ID, CONNECTION_NAME } from "../../core/index.js";
import { framebackHome } from "../devices.js";
import { assertPrivateHome, tightenPrivate, withFileLock, writePrivateJson } from "../home-file.js";

export const CONNECTIONS_FILE = "publish.json";
export const ENV_IDS_FILE = "publish-env.json";
const MAX_ENV_IDS = 200;
export const MAX_CONNECTIONS = 50;
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** printable ASCII without spaces: it cannot break out of an HTTP header */
const KEY = /^[\x21-\x7e]{8,1024}$/;

export function assertKey(key: string): void {
  if (!KEY.test(key)) throw new Error("that does not look like a key: 8 to 1024 characters, without spaces");
}

export interface Connection {
  id: string;
  name: string;
  provider: string;
  source: "file" | "env";
  key: string;
}
type Saved = Omit<Connection, "source"> & { created: string };

interface EnvId {
  id: string;
  salt: string;
  hash: string;
}
const newId = () => `con-${randomBytes(12).toString("hex")}`;
const envHash = (salt: string, c: { name: string; provider: string; key: string }) => createHash("sha256").update([salt, c.name, c.provider, c.key].join("\n")).digest("hex");

const isSaved = (c: unknown): c is Saved => {
  const v = c as Saved | null;
  return typeof v === "object" && v !== null && CONNECTION_ID.test(String(v.id)) && CONNECTION_NAME.test(String(v.name)) && PROVIDER_ID.test(String(v.provider)) && typeof v.key === "string" && KEY.test(v.key);
};

export class ConnectionStore {
  readonly file: string;

  private readonly env: NodeJS.ProcessEnv;

  /** `root`: the projects root, if there is one; connections are not kept inside it */
  constructor(readonly home: string = framebackHome(), env: NodeJS.ProcessEnv = process.env, readonly root: string | undefined = env.FRAMEBACK_ROOT || undefined) {
    this.env = { ...env }; // the process may drop its keys later (`openBrowser`)
    this.file = path.join(home, CONNECTIONS_FILE);
  }

  /** Throws when the file is damaged: it is never read as "no connections" nor overwritten. */
  private async saved(): Promise<Saved[]> {
    let text: string;
    try {
      text = await fs.readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error(`cannot read the publishing connections (${(e as NodeJS.ErrnoException).code ?? "error"})`);
    }
    await assertPrivateHome(this.home, this.root);
    await tightenPrivate(this.file);
    let list: unknown;
    try {
      list = (JSON.parse(text) as { connections?: unknown } | null)?.connections;
    } catch {
      // never the parser's message: it quotes the file, and the file holds keys
    }
    if (!Array.isArray(list) || !list.every(isSaved)) throw new Error(`the publishing connections file is damaged; fix it or delete ${CONNECTIONS_FILE} in the Frameback folder and connect again`);
    return list;
  }

  private fromEnv(): Omit<Connection, "id">[] {
    const out: Omit<Connection, "id">[] = [];
    const from = new Map<string, string>();
    for (const [k, v] of Object.entries(this.env)) {
      if (!k.startsWith(CONNECTION_ENV_PREFIX) || !v) continue;
      const name = k.slice(CONNECTION_ENV_PREFIX.length).toLowerCase().replace(/_/g, "-");
      const twin = from.get(name);
      if (twin) throw new Error(`${twin} and ${k} are the same connection '${name}': keep one`);
      from.set(name, k);
      const at = v.indexOf(":");
      const c = { id: newId(), name, provider: v.slice(0, at).trim(), key: v.slice(at + 1).trim(), created: "" };
      if (at < 1 || !isSaved(c)) throw new Error(`${k} must be <provider>:<key>`);
      out.push({ name, provider: c.provider, key: c.key, source: "env" });
    }
    return out;
  }

  private async withIds(env: Omit<Connection, "id">[], opts: { known?: boolean }): Promise<Connection[]> {
    if (!env.length) return [];
    const file = path.join(path.dirname(this.file), ENV_IDS_FILE);
    const read = async (): Promise<EnvId[]> => {
      try {
        const list = (JSON.parse(await fs.readFile(file, "utf8")) as { ids?: unknown }).ids;
        return Array.isArray(list) ? list.filter((x): x is EnvId => CONNECTION_ID.test(String(x?.id)) && typeof x.salt === "string" && typeof x.hash === "string") : [];
      } catch {
        return []; // missing or damaged: new ids, so nothing old is taken for the same connection
      }
    };
    const idOf = (ids: EnvId[], c: Omit<Connection, "id">) => ids.find((x) => x.hash === envHash(x.salt, c))?.id;
    let ids = await read();
    if (opts.known) env = env.filter((c) => idOf(ids, c));
    if (!env.every((c) => idOf(ids, c))) {
      try {
        await withFileLock(file, async () => {
          ids = await read();
          for (const c of env) {
            const salt = randomBytes(16).toString("hex");
            if (!idOf(ids, c)) ids.push({ id: newId(), salt, hash: envHash(salt, c) });
          }
          const used = new Set(env.map((c) => idOf(ids, c)));
          ids = [...ids.filter((x) => !used.has(x.id)), ...ids.filter((x) => used.has(x.id))].slice(-MAX_ENV_IDS); // the oldest unused go
          await writePrivateJson(file, { version: 1, ids });
        });
      } catch (e) {
        throw new Error(`cannot remember the publishing connections of the environment: the Frameback folder must be writable (${(e as NodeJS.ErrnoException).code ?? "busy"})`);
      }
    }
    return env.map((c) => ({ ...c, id: idOf(ids, c)! }));
  }

  /**
   * With keys: for the server's own calls only. `known`: without waiting for a lock nor writing, so an environment connection
   * never used before is left out (nothing was sent with it).
   */
  async all(opts: { known?: boolean } = {}): Promise<Connection[]> {
    const env = await this.withIds(this.fromEnv(), opts);
    const file = (await this.saved()).filter((c) => !env.some((e) => e.name === c.name)).map((c): Connection => ({ id: c.id, name: c.name, provider: c.provider, key: c.key, source: "file" }));
    return [...env, ...file].sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(name: string): Promise<Connection | null> {
    return (await this.all()).find((c) => c.name === name) ?? null;
  }

  /** `replace`: a new key for the same name and provider. It is another connection (a new id): projects choose it again. */
  async add(c: { name: string; provider: string; key: string }, opts: { replace?: boolean } = {}): Promise<void> {
    if (!CONNECTION_NAME.test(c.name)) throw new Error("the connection name must be lower case letters, digits and '-', at most 40");
    assertKey(c.key);
    await assertPrivateHome(this.home, this.root);
    await withFileLock(this.file, async () => {
      const list = await this.saved();
      const old = list.find((x) => x.name === c.name);
      if (old && !opts.replace) throw new Error(`there is already a connection '${c.name}'; use --replace to change its key, or another name`);
      if (old && old.provider !== c.provider) throw new Error(`'${c.name}' is a connection of another provider; disconnect it first or use another name`);
      if (!old && list.length >= MAX_CONNECTIONS) throw new Error(`there are already ${MAX_CONNECTIONS} connections`);
      const next: Saved = { id: newId(), name: c.name, provider: c.provider, key: c.key, created: new Date().toISOString() };
      await writePrivateJson(this.file, { version: 1, connections: [...list.filter((x) => x !== old), next] });
    });
  }

  async remove(name: string): Promise<boolean> {
    return withFileLock(this.file, async () => {
      const list = await this.saved();
      if (!list.some((c) => c.name === name)) return false;
      await writePrivateJson(this.file, { version: 1, connections: list.filter((c) => c.name !== name) });
      return true;
    });
  }
}
