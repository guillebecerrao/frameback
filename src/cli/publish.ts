/**
 * `frameback publish connect | list | disconnect` (EP-008, BL-132): the user's publishing connections. Publishing itself has
 * no command on purpose: a person does it in the app, after seeing what goes out and where.
 *
 * `connect` asks the provider for the accounts of the key (read only) before saving it: a wrong key is not saved.
 *
 * The key is read from the terminal without echo, or from stdin; never from an argument (arguments end up in the shell
 * history and in the process list), and it is never printed.
 */
import type { ReadStream } from "node:tty";
import { z } from "zod";
import { CONNECTION_NAME, ProviderAccounts } from "../core/index.js";
import { ConnectionStore, assertKey } from "../server/publish/connections.js";
import { askProvider, builtinProviders, type Providers } from "../server/publish/provider.js";

const MAX_INPUT = 8192;
const ASK_MS = 60_000;

/** One line typed without echo (a terminal), or all of stdin (a pipe). Trimmed. */
export async function readSecret(input: NodeJS.ReadStream, prompt: string, err: (text: string) => void): Promise<string> {
  if (!input.isTTY) {
    let text = "";
    for await (const chunk of input) {
      text += String(chunk);
      if (text.length > MAX_INPUT) throw new Error("the key is too long");
    }
    return text.trim();
  }
  const tty = input as ReadStream;
  err(prompt);
  tty.setRawMode(true);
  tty.setEncoding("utf8");
  try {
    return await new Promise<string>((resolve, reject) => {
      let text = "";
      const done = (fn: () => void) => {
        tty.off("data", onData);
        fn();
      };
      const onData = (chunk: string | Buffer) => {
        for (const ch of String(chunk)) {
          if (ch === "\r" || ch === "\n" || ch === "\u0004") return done(() => resolve(text.trim()));
          if (ch === "\u0003") return done(() => reject(new Error("cancelled; nothing was saved")));
          if (ch === "\u007f" || ch === "\b") text = text.slice(0, -1);
          else text += ch;
          if (text.length > MAX_INPUT) return done(() => reject(new Error("the key is too long")));
        }
      };
      tty.on("data", onData);
      tty.resume();
    });
  } finally {
    tty.setRawMode(false);
    tty.pause();
    err("\n");
  }
}

export interface PublishCliDeps {
  store: ConnectionStore;
  providers?: Providers;
  input?: NodeJS.ReadStream;
  err?: (text: string) => void;
  out: (line: string) => void;
}

/** Refuses a command that is not exactly `count` words, without repeating it: one of them is probably a key. */
export function exactArgs(args: string[], count: number, usage: string): void {
  if (args.length !== count) throw new Error(`usage: frameback publish ${usage}. Never write a key in the command: \`connect\` asks for it, or reads it from stdin. If you just did, replace that key at the provider`);
}

export async function connectCommand(args: string[], o: { name?: string; replace?: boolean }, deps: PublishCliDeps): Promise<void> {
  exactArgs(args, 1, "connect <provider> --name <connection>");
  const providers = deps.providers ?? builtinProviders();
  const id = args[0];
  const provider = providers.get(id);
  if (!provider) throw new Error(`unknown provider. Available: ${[...providers.keys()].join(", ")}`);
  if (!o.name || !CONNECTION_NAME.test(o.name)) throw new Error("give the connection a name with --name: lower case letters, digits and '-', at most 40");
  const key = await readSecret(deps.input ?? process.stdin, `Key for ${provider.label} (it is not shown): `, deps.err ?? ((t) => void process.stderr.write(t)));
  if (!key) throw new Error("no key was given; nothing was saved");
  assertKey(key);
  const found = await askProvider(key, ProviderAccounts, ASK_MS, (ctx) => provider.listAccounts(ctx)).catch((e) => {
    throw new Error(`the key could not be checked: ${(e as Error).message}. Nothing was saved`);
  });
  const advice = provider.keyAdvice ? await askProvider(key, z.array(z.string()).max(20), ASK_MS, (ctx) => provider.keyAdvice!(ctx)).catch(() => ["The permissions of this key could not be checked."]) : [];
  await deps.store.add({ name: o.name, provider: id, key }, { replace: o.replace });
  deps.out(`Saved the connection '${o.name}'. Choose it in each project that should publish with it.`);
  if (!found.accounts.length) deps.out(`No Instagram, TikTok or YouTube account was found with this key: connect them at ${provider.label}.`);
  else deps.out("Accounts found:");
  for (const a of found.accounts) {
    const profile = found.profiles.find((p) => p.id === a.profile)?.name;
    deps.out(`  ${a.network}  ${a.name}${profile ? `  (${profile})` : ""}${a.status === "reconnect" ? `  -> connect it again at ${provider.label}` : ""}`);
  }
  for (const line of advice) deps.out(`Note: ${line}`);
}

export async function listCommand(o: { json?: boolean }, deps: PublishCliDeps): Promise<void> {
  const providers = deps.providers ?? builtinProviders();
  const list = (await deps.store.all()).map(({ name, provider, source }) => ({ name, provider, source, available: providers.has(provider) }));
  if (o.json) return deps.out(JSON.stringify(list, null, 2));
  if (!list.length) return deps.out("No publishing connections. Frameback does not publish anywhere.");
  for (const c of list) deps.out(`  ${c.name}  ${c.provider}${c.source === "env" ? "  (from the environment)" : ""}${c.available ? "" : "  (no adapter in this version)"}`);
}

export async function disconnectCommand(name: string, deps: PublishCliDeps): Promise<void> {
  if (!(await deps.store.remove(name))) throw new Error("no saved connection with that name (see frameback publish list)");
  deps.out(`Removed the connection '${name}' and its key from this computer. What was already scheduled stays scheduled at the provider; revoke the key there if you no longer use it.`);
}
