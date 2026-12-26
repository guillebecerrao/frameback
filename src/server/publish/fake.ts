/**
 * A provider that publishes nothing and opens no connection: for tests and demos (`FRAMEBACK_FAKE_PROVIDER=1`). It keeps
 * its "publications" in memory. In a demo, a text with `#fail` makes that network fail once, to see a partial success,
 * and a collaborator whose name starts with `dropped` is left out by the network.
 */
import { networkLink } from "../../core/index.js";
import type { PostFile, PostMetrics, PostSamples, ProviderAccounts, ProviderCapabilities, ProviderResult, PublishProblem, RecentPosts } from "../../core/index.js";
import type { OutgoingPublication, ProviderContext, PublishProvider } from "./provider.js";

interface FakePost {
  ref: string;
  key: string;
  when: string | null;
  targets: ProviderResult["targets"];
  /** by account */
  invited: Record<string, string[]>;
}

/** of the real networks, or they would not be shown; there is nothing at these addresses */
const PLACES = { instagram: "https://www.instagram.com/reel/", tiktok: "https://www.tiktok.com/@brand/video/", youtube: "https://www.youtube.com/shorts/" };
const COMMENTS = { id: "comments", required: false } as const;
const AI = { id: "aiContent", required: false } as const;

/** posts that "somebody made straight at the provider" */
const DIRECT = [
  { ref: "fake-direct-1", profile: "brand-a", days: 2, text: "Three review rounds became one. Here is how we did it.", targets: [{ account: "a-ig", network: "instagram" }, { account: "a-tt", network: "tiktok" }] },
  { ref: "fake-direct-2", profile: "brand-a", days: 9, text: "A tip for your next cut", targets: [{ account: "a-yt", network: "youtube" }] },
  { ref: "fake-direct-3", profile: "brand-b", days: 1, text: "Another brand", targets: [{ account: "b-ig", network: "instagram" }] },
] as const;
/** BL-157: the files of those posts; it says nothing of the others */
const DIRECT_FILES: Record<string, PostFile> = { "fake-direct-1": { name: "demo_talk_reel-2-hook_final.mp4", size: 2_000_000 } };
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

export class FakeProvider implements PublishProvider {
  readonly id: string = "fake";
  readonly label: string = "Fake provider (publishes nothing)";
  readonly posts: FakePost[] = [];

  capabilities(): ProviderCapabilities {
    return {
      profiles: true,
      publicUpload: true,
      networks: [
        { network: "instagram", schedule: true, cover: ["image", "frame"], titleMax: null, textMax: 2200, maxDuration: 900, maxBytes: null, options: [COMMENTS, AI], people: [{ id: "collaborators", max: 3 }, { id: "userTags", max: 20 }] },
        { network: "tiktok", schedule: true, cover: ["frame"], titleMax: null, textMax: 2200, maxDuration: 600, maxBytes: null, options: [{ id: "visibility", required: true, values: ["public", "friends", "private"] }, COMMENTS, { id: "duet", required: false }, AI, { id: "commercial", required: false }] },
        { network: "youtube", schedule: true, cover: [], titleMax: 100, textMax: 5000, maxDuration: 180, maxBytes: null, options: [{ id: "visibility", required: false, values: ["public", "unlisted", "private"] }, AI] },
      ],
    };
  }

  async listAccounts(_ctx: ProviderContext): Promise<ProviderAccounts> {
    return {
      profiles: [{ id: "brand-a", name: "Brand A" }, { id: "brand-b", name: "Brand B" }],
      accounts: [
        { id: "a-ig", network: "instagram", name: "@brand.a", profile: "brand-a", status: "connected" },
        { id: "a-tt", network: "tiktok", name: "@brand.a", profile: "brand-a", status: "connected" },
        { id: "a-yt", network: "youtube", name: "Brand A", profile: "brand-a", status: "connected" },
        { id: "b-ig", network: "instagram", name: "@brand.b", profile: "brand-b", status: "connected" },
        { id: "b-tt", network: "tiktok", name: "@brand.b", profile: "brand-b", status: "reconnect" },
      ],
    };
  }

  async validate(_ctx: ProviderContext, p: OutgoingPublication): Promise<PublishProblem[]> {
    return p.targets.filter((t) => t.text.includes("#refuse")).map((t) => ({ account: t.account, code: "provider_rule", message: "the fake provider refuses this text", blocking: true }));
  }

  async publish(_ctx: ProviderContext, p: OutgoingPublication, key: string): Promise<ProviderResult> {
    const before = this.posts.find((x) => x.key === key);
    if (before) return this.answer(before);
    for await (const _chunk of p.video.open()); // reads the whole file, like an upload
    if (p.cover?.kind === "image") for await (const _chunk of p.cover.file.open());
    const post: FakePost = {
      ref: `fake-${this.posts.length + 1}`,
      key,
      when: p.when,
      invited: Object.fromEntries(p.targets.map((t) => [t.account, t.collaborators ?? []])),
      targets: p.targets.map((t) =>
        t.text.includes("#fail")
          ? { account: t.account, network: t.network, state: "failed", error: { code: "rejected", message: "the fake network refused it" } }
          : { account: t.account, network: t.network, state: p.when ? "scheduled" : "publishing" },
      ),
    };
    this.posts.push(post);
    return this.answer(post);
  }

  async find(_ctx: ProviderContext, key: string): Promise<ProviderResult | null> {
    const post = this.posts.find((x) => x.key === key);
    return post ? this.answer(this.advance(post)) : null;
  }

  async status(_ctx: ProviderContext, ref: string): Promise<ProviderResult> {
    return this.answer(this.advance(this.post(ref)));
  }

  async cancel(_ctx: ProviderContext, ref: string): Promise<ProviderResult> {
    const post = this.post(ref);
    for (const t of post.targets) if (t.state === "scheduled") t.state = "cancelled";
    return this.answer(post);
  }

  async retry(_ctx: ProviderContext, ref: string, account: string, _key: string): Promise<ProviderResult> {
    const post = this.post(ref);
    for (const t of post.targets) if (t.account === account && t.state === "failed") Object.assign(t, { state: "publishing", error: null });
    return this.answer(post);
  }

  async metrics(_ctx: ProviderContext, refs: string[]): Promise<PostMetrics> {
    const known = [...this.posts.map((p) => ({ ref: p.ref, targets: p.targets.filter((t) => t.state === "published") })), ...DIRECT];
    return {
      posts: known.filter((p) => refs.includes(p.ref)).flatMap((p) => p.targets.map((t) => {
        // the same numbers for the same post, and of YouTube only what it gives
        const n = [...`${p.ref}${t.account}`].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 9973, 7);
        const all = t.network !== "youtube";
        return { ref: p.ref, account: t.account, network: t.network!, status: "ready" as const, at: new Date(Date.now() - 40 * 60_000).toISOString(), publishedAt: daysAgo("days" in p ? p.days : 1), numbers: { views: n * 3 + 120, likes: n % 400, comments: n % 23, shares: all ? n % 41 : null, saves: all ? n % 67 : null, averageWatch: all ? 4 + (n % 90) / 10 : null } };
      })),
    };
  }

  /** every six hours since it went out, growing up to the numbers of now */
  async samples(ctx: ProviderContext, ref: string, { from, to }: { from: Date; to: Date }): Promise<PostSamples> {
    const { posts } = await this.metrics(ctx, [ref]);
    return {
      networks: posts.map((p) => {
        const [start, end] = [Date.parse(p.publishedAt!), Date.parse(p.at!)];
        const samples = [];
        for (let at = start + 3_600_000; at < end; at += 6 * 3_600_000) {
          const part = (n: number | null) => (n === null ? null : Math.round((n * (at - start)) / (end - start)));
          const { views, likes, comments, shares, saves, averageWatch } = p.numbers;
          if (at >= from.getTime() && at <= to.getTime()) samples.push({ at: new Date(at).toISOString(), numbers: { views: part(views), likes: part(likes), comments: part(comments), shares: part(shares), saves: part(saves), averageWatch } });
        }
        return { account: p.account, network: p.network, samples };
      }),
    };
  }

  async recentPosts(_ctx: ProviderContext, profile: string | null): Promise<RecentPosts> {
    return {
      posts: DIRECT.filter((p) => !profile || p.profile === profile).map((p) => ({ ref: p.ref, publishedAt: daysAgo(p.days), text: p.text, targets: p.targets.map((t) => ({ ...t, url: `${PLACES[t.network]}${p.ref}/` })) })),
    };
  }

  async postFile(_ctx: ProviderContext, ref: string): Promise<PostFile> {
    return DIRECT_FILES[ref] ?? null;
  }

  private post(ref: string): FakePost {
    const post = this.posts.find((x) => x.ref === ref);
    if (!post) throw new Error("unknown publication");
    return post;
  }

  private advance(post: FakePost): FakePost {
    if (!post.when || Date.parse(post.when) <= Date.now())
      for (const t of post.targets) if (t.state === "publishing" || t.state === "scheduled") {
        const dropped = (post.invited[t.account] ?? []).filter((u) => u.startsWith("dropped"));
        Object.assign(t, { state: "published", url: networkLink(t.network!, `${PLACES[t.network!]}${post.ref}/`) });
        if (dropped.length) t.droppedCollaborators = dropped.map((username) => ({ username, reason: "the fake network does not let this account collaborate" }));
      }
    return post;
  }

  private answer(post: FakePost): ProviderResult {
    return { ref: post.ref, targets: structuredClone(post.targets) };
  }
}
