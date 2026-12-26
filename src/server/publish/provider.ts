/**
 * The neutral interface of a publishing provider (EP-008, BL-132; PROTOCOL §10.11) and the closed list of adapters.
 *
 * Rules for an adapter
 * - It is part of this package. Nothing is ever loaded from a project, a folder of plugins or the configuration.
 * - It talks only to the fixed hosts of its provider, follows no redirect to another host, and reads no file: the bytes
 *   come from `MediaFile.open()`, which fails when they are not the approved ones.
 * - It answers `failed` for a network ONLY with proof that it did not go out; otherwise `checking`, with the reason.
 * - It passes every text of the provider through `cleanText` before cutting or joining it.
 * - It creates nothing once `when` has passed: `ProviderError("choose_date")`.
 * - It throws `ProviderError` ONLY when it is certain that nothing was published. Anything else it throws (a cut
 *   connection, a timeout, a bug) means "unknown": the publication stays in `checking` and is never sent again blindly.
 * - It passes `ctx.signal` to everything it waits for and stops when it is aborted: after the deadline nothing may be sent.
 * - It never retries `publish` by itself unless the provider guarantees that the same key is the same publication.
 * - Its answers are data: validated, stripped of the key and cut before they are stored or shown (`askProvider`).
 */
import type { Readable } from "node:stream";
import type { z } from "zod";
import type { PostFile, PostMetrics, PostSamples, ProviderAccounts, ProviderCapabilities, ProviderResult, ProviderView, PublishNetwork, PublishOptions, PublishProblem, RecentPosts } from "../../core/index.js";
import { redactPaths } from "../redact.js";
import { FakeProvider } from "./fake.js";
import { ZernioProvider } from "./zernio.js";

export interface ProviderContext {
  key: string;
  signal: AbortSignal;
}

export interface MediaFile {
  name: string;
  size: number;
  sha256: string;
  /** a new stream over the approved file; it errors before its last bytes if the content is not the approved one */
  open(): Readable;
}

export interface OutgoingPublication {
  video: MediaFile;
  /** seconds; null = it could not be read */
  duration: number | null;
  cover: { kind: "image"; file: MediaFile } | { kind: "frame"; at: number } | null;
  /** ISO; null = now */
  when: string | null;
  profile: string | null;
  targets: { account: string; network: PublishNetwork; text: string; title?: string; options: PublishOptions; collaborators?: string[]; userTags?: string[] }[];
}

export interface PublishProvider {
  readonly id: string;
  readonly label: string;
  capabilities(): ProviderCapabilities;
  /** read only: `connect` also uses it to check a key */
  listAccounts(ctx: ProviderContext): Promise<ProviderAccounts>;
  /** what the person should know about this key (too many permissions, no expiry), for `connect`; read only, optional */
  keyAdvice?(ctx: ProviderContext): Promise<string[]>;
  /** problems the provider sees before sending; optional */
  validate?(ctx: ProviderContext, publication: OutgoingPublication): Promise<PublishProblem[]>;
  /** uploads the files and creates the publication, now or scheduled; `key` is the idempotency key */
  publish(ctx: ProviderContext, publication: OutgoingPublication, key: string): Promise<ProviderResult>;
  /** the publication created with that idempotency key, or null when the provider does not have it; optional */
  find?(ctx: ProviderContext, key: string): Promise<ProviderResult | null>;
  status(ctx: ProviderContext, ref: string): Promise<ProviderResult>;
  /**
   * answers how each network ended: one that was already going out is not `cancelled`; optional. `key`: as in
   * `publish`; the adapter checks that `ref` was created with it, and touches nothing otherwise */
  cancel?(ctx: ProviderContext, ref: string, key: string): Promise<ProviderResult>;
  /** sends again one failed network of the same publication; optional. `key`: as in `cancel` */
  retry?(ctx: ProviderContext, ref: string, account: string, key: string): Promise<ProviderResult>;
  /** how those posts are doing, at most `METRICS_LOT` at a time; a post it does not know is left out. Read only, optional */
  metrics?(ctx: ProviderContext, refs: string[]): Promise<PostMetrics>;
  /** the numbers the provider kept of one post between two dates, of every time it read them; read only, optional */
  samples?(ctx: ProviderContext, ref: string, between: { from: Date; to: Date }): Promise<PostSamples>;
  /** the latest posts of a profile, whoever made them; read only, optional */
  recentPosts?(ctx: ProviderContext, profile: string | null): Promise<RecentPosts>;
  /** the video of one of those posts; null = it is not told, or there is more than one. Read only, optional */
  postFile?(ctx: ProviderContext, ref: string): Promise<PostFile>;
}

export const METRICS_LOT = 100;

/** The provider (or the adapter, before sending) said no, and nothing was published by this call. */
export class ProviderError extends Error {
  /** `about`: "connection" when any other question would get the same answer now (a limit, a key that is not accepted); "unclear": it failed, and it is not known if because of what was asked */
  constructor(public code: "rejected" | "reconnect" | "choose_date", message: string, public about: "connection" | "request" | "unclear" = "request") {
    super(message);
  }
}

/** The call failed and its effect is not known. Carries no text of the original error (it could hold the key). */
export class ProviderUnknownError extends Error {
  constructor() {
    super("the provider did not give a clear answer");
  }
}

export type Providers = ReadonlyMap<string, PublishProvider>;

export const FAKE_PROVIDER_ENV = "FRAMEBACK_FAKE_PROVIDER";

/** The adapters of this build. The fake one exists only with `FRAMEBACK_FAKE_PROVIDER=1` (tests and demos). */
export function builtinProviders(env: NodeJS.ProcessEnv = process.env): Providers {
  const list: PublishProvider[] = [new ZernioProvider()];
  if (env[FAKE_PROVIDER_ENV] === "1") list.push(new FakeProvider());
  return new Map(list.map((p) => [p.id, p]));
}

export function providerView(p: PublishProvider): ProviderView {
  return { id: p.id, label: p.label, ...p.capabilities(), validate: !!p.validate, cancel: !!p.cancel, retry: !!p.retry, find: !!p.find, metrics: !!p.metrics, recentPosts: !!p.recentPosts };
}

/** this many characters in a row of the key are removed too: a text may bring only a part of it */
const KEY_PART = 8;
const MAX_TEXT = 64 * 1024;
/** upper and lower case are one (a host name comes in lower case); every character keeps its position */
const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * Text from outside, safe to store and show: without control characters nor the key, whole or in part, in any usual spelling.
 * It cleans first and cuts last; whoever cuts before calling it only has `KEY_PART` as protection.
 */
export function cleanText(text: string, key: string, max = 2048): string {
  const raw = text.slice(0, MAX_TEXT);
  const folded = fold(raw);
  const size = Math.min(KEY_PART, key.length);
  const parts = new Set<string>();
  for (const k of [key, encodeURIComponent(key), Buffer.from(key).toString("base64"), Buffer.from(key).toString("base64url")].map(fold))
    for (let i = 0; i + size <= k.length; i++) parts.add(k.slice(i, i + size));
  let out = "";
  let from = 0; // what is before it is already in `out`
  for (let i = 0; i + size <= raw.length; i++) {
    if (!parts.has(folded.slice(i, i + size))) continue;
    let end = i + size;
    while (end < raw.length && parts.has(folded.slice(end - size + 1, end + 1))) end++;
    out += `${raw.slice(from, i)}[key]`;
    from = end;
    i = end - 1;
  }
  out += raw.slice(from);
  // eslint-disable-next-line no-control-regex
  return out.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").slice(0, max);
}

function cleanDeep(v: unknown, key: string): unknown {
  if (typeof v === "string") return cleanText(v, key);
  if (Array.isArray(v)) return v.map((x) => cleanDeep(x, key));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cleanDeep(x, key)]));
  return v;
}

/**
 * The only way Frameback calls an adapter: with a deadline, the answer validated against `schema` and cleaned, and every
 * error turned into `ProviderError` (certain, cleaned message) or `ProviderUnknownError` (no detail at all).
 */
export async function askProvider<S extends z.ZodType>(key: string, schema: S, timeoutMs: number, call: (ctx: ProviderContext) => Promise<unknown>): Promise<z.infer<S>> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = Date.now() + timeoutMs;
  try {
    const answer = await Promise.race([
      call({ key, signal: abort.signal }),
      new Promise<never>((_, reject) => {
        // by the clock, not by a long timer: timers stop while the computer sleeps, and other servers count on this deadline
        timer = setInterval(() => {
          if (Date.now() < deadline) return;
          reject(new ProviderUnknownError());
          abort.abort();
        }, Math.min(1000, timeoutMs));
      }),
    ]);
    return schema.parse(cleanDeep(answer, key)) as z.infer<S>;
  } catch (e) {
    if (e instanceof ProviderError) throw new ProviderError(e.code, redactPaths(cleanText(e.message, key, 500)), e.about);
    throw new ProviderUnknownError();
  } finally {
    clearInterval(timer);
  }
}
