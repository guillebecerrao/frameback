/**
 * How a published post is doing, and the posts made straight at the provider that the owner links to a piece (BL-145,
 * EP-008). Only to look: nothing here sends, cancels or changes anything at the provider. Its words are shown as text and its
 * links only when they are of that network.
 */
import { useState } from "react";
import { networkLink, type LinkablePosts, type LinkedPostView, type ProjectMetrics, type PublishedMetrics } from "@core/publish";
import { api, ApiError } from "../api/client";
import type { PieceHistory } from "@core/history";
import { publishErrorText } from "../hooks/usePublish";
import { numberItems } from "../lib/metrics";
import { PostHistory, historyIn } from "./PostHistory";
import { inText, listOf, networkName, sentence, shortWhen } from "../lib/publishTo";
import { formatRoute, onLinkClick } from "../lib/routes";
import { useFrame } from "./AppShell";

export const metricsOf = (data: ProjectMetrics | null, publication: string, t: { account: string; network: string }): PublishedMetrics | undefined =>
  data?.posts.find((m) => m.publication === publication && m.account === t.account && m.network === t.network);

export function PostNumbers({ m, now }: { m: PublishedMetrics; now: number }) {
  const items = numberItems(m.numbers);
  if (!items.length) return <p className="ps-text">{m.status === "unavailable" ? "The provider gives no numbers for this post." : "No numbers yet."}</p>;
  return (
    <div className="ps-numbers" data-numbers>
      <dl>{items.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {m.at && <p className="muted small">Numbers from {inText(shortWhen(m.at, now))}</p>}
    </div>
  );
}

/** When the provider was asked, why it could not be, and the button to ask again. */
export function NumbersFoot({ data, busy, now, onUpdate }: { data: ProjectMetrics; busy: boolean; now: number; onUpdate: () => void }) {
  return (
    <div className="ps-numbers-foot" data-numbers-foot>
      <p className="muted small" role="status">
        {data.error
          ? <>The numbers could not be updated: {sentence(data.error.message)}{data.posts.length > 0 && " These are the last ones."}</>
          : data.checkedAt && `Checked ${inText(shortWhen(data.checkedAt, now))}. The provider collects them from time to time, so they may be a little behind.`}
      </p>
      <button type="button" className="btn" onClick={onUpdate} disabled={busy}>{busy ? "Updating…" : "Update numbers"}</button>
    </div>
  );
}

/** A post of this piece that was not made by Frameback. */
export function LinkedCard({ projectPath, l, metrics, history = null, now, onChanged }: { projectPath: string; l: LinkedPostView; metrics: ProjectMetrics | null; history?: PieceHistory | null; now: number; onChanged: () => Promise<void> }) {
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unlink = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.publishUnlink({ path: projectPath, id: l.id });
      await onChanged();
    } catch (e) {
      setError(publishErrorText(e));
      setBusy(false);
    }
  };
  return (
    <li className="ps-pub" data-linked={l.id}>
      <p className="ps-pub-head"><strong>Linked post</strong><span className="muted">{l.publishedAt ? `posted ${inText(shortWhen(l.publishedAt, now))}` : "posted outside Frameback"} · {l.connection}</span></p>
      {l.foreign && <p className="warn-box" data-foreign><strong>Not linked by this Frameback.</strong> The project was moved, or this record comes from another computer or was changed. Remove it and link the post again to see its numbers.</p>}
      <ul className="ps-targets">
        {l.targets.map((t) => {
          const url = l.foreign ? null : networkLink(t.network, t.url);
          const m = l.foreign ? undefined : metricsOf(metrics, l.id, t);
          const h = l.foreign ? undefined : historyIn(history, l.id, t);
          return (
            <li key={`${t.network}:${t.account}`} className="ps-target" data-network={t.network}>
              <div className="ps-line">
                <span className="ps-where"><strong>{networkName(t.network)}</strong> <span className="muted">{t.accountName}</span></span>
                <span className={`ps-state ps-state--${l.foreign ? "off" : "ok"}`}>{l.foreign ? "Not verified" : "Published"}</span>
              </div>
              {m && <PostNumbers m={m} now={now} />}
              {h && <PostHistory h={h} now={now} />}
              {url && <div className="ps-buttons"><a className="btn" href={url} target="_blank" rel="noopener noreferrer">Open on {networkName(t.network)}</a></div>}
            </li>
          );
        })}
      </ul>
      <div className="ps-ask">
        {sure && <p>Stop following this post here? It stays on the network, and nothing changes at the provider.</p>}
        <div className="ps-buttons">
          {sure
            ? <><button type="button" className="btn" onClick={() => void unlink()} disabled={busy}>{busy ? "Removing…" : "Yes, unlink it"}</button><button type="button" className="btn" onClick={() => setSure(false)} disabled={busy}>Keep it</button></>
            : <button type="button" className="btn" onClick={() => setSure(true)}>Unlink</button>}
        </div>
        {error && <p className="pp-error" role="alert">{error}</p>}
      </div>
    </li>
  );
}

/** BL-157: the post's file is the approved video of other pieces. Of one, linking it there goes first; of several, they are only named. */
export function OtherPiece({ pieces, nameOf, busy, onLink, onAnyway }: { pieces: string[]; nameOf: (id: string) => string; busy: boolean; onLink: (piece: string) => void; onAnyway: () => void }) {
  const one = pieces.length === 1 ? pieces[0] : null;
  return (
    <div className="warn-box ps-other" role="alert" data-other-piece>
      <p><strong>{one ? `This looks like “${nameOf(one)}”, not this piece.` : "This may be another piece."}</strong> The file of the post has the name and size of the approved video of {one ? "that piece" : listOf(pieces.map((id) => `“${nameOf(id)}”`))}.</p>
      <div className="ps-buttons">
        {one && <button type="button" className="btn primary" onClick={() => onLink(one)} disabled={busy} data-link-other>Link it to “{nameOf(one)}”</button>}
        <button type="button" className="btn" onClick={onAnyway} disabled={busy} data-link-anyway>Link it to this piece anyway</button>
      </div>
    </div>
  );
}

/** The latest posts of the project's accounts, to say which one is of this piece. */
export function LinkPost({ projectPath, piece, ready, now, onLinked }: { projectPath: string; piece: string; /** the project has its connection */ ready: boolean; now: number; onLinked: () => Promise<void> }) {
  const [found, setFound] = useState<LinkablePosts | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** BL-157: the post's file is the approved video of these other pieces */
  const [other, setOther] = useState<{ ref: string; pieces: string[] } | null>(null);
  const [linkedTo, setLinkedTo] = useState<string | null>(null);
  const names = useFrame()?.pieceNames;
  const nameOf = (id: string) => names?.get(id) ?? id;
  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try { await fn(); } catch (e) { setError(publishErrorText(e)); } finally { setBusy(null); }
  };
  const start = () => {
    setOpen(true);
    setFound(null);
    setOther(null);
    setLinkedTo(null);
    if (ready) void run("list", async () => setFound(await api.publishPosts(projectPath)));
  };
  const link = (ref: string, to = piece, acknowledgeOtherPiece = false) => run(ref, async () => {
    try {
      await api.publishLink({ path: projectPath, piece: to, ref, ...(acknowledgeOtherPiece ? { acknowledgeOtherPiece } : {}) });
    } catch (e) {
      const named = e instanceof ApiError && e.code === "other_piece" ? e.body?.pieces : null;
      if (!Array.isArray(named)) throw e;
      return setOther({ ref, pieces: named.map(String) });
    }
    await onLinked();
    setOther(null);
    setLinkedTo(to === piece ? null : to);
    setOpen(false);
  });
  if (!open) {
    const href = linkedTo && formatRoute(projectPath, "publish", [linkedTo]);
    return (
      <>
        {href && <p className="ps-text" role="status" data-linked-to={linkedTo}>Linked to <a href={href} onClick={(e) => onLinkClick(e, href)}>{nameOf(linkedTo)}</a>.</p>}
        <button type="button" className="btn ps-older" onClick={start} data-link-post>Link a post made elsewhere</button>
      </>
    );
  }
  return (
    <div className="ps-link" data-link-posts>
      <p><strong>Which post is this piece?</strong> <span className="muted">Recent posts that were not made from this project. Linking one only shows here how it is doing.</span></p>
      {!ready && <p className="ps-text">First choose the connection of this project: press “Publish to…”, choose it, and come back.</p>}
      {busy === "list" && <p className="muted" role="status">Asking the provider…</p>}
      {found && !found.posts.length && <p className="ps-text">The provider lists no other post on the accounts of this project. A new one may take a couple of hours to appear.</p>}
      {found && found.posts.length > 0 && (
        <ul className="ps-link-list">
          {found.posts.map((p) => (
            <li key={p.ref} data-ref={p.ref}>
              <div>
                <p className="ps-link-text">{p.text || "Without text"}</p>
                <p className="muted small">{p.publishedAt ? shortWhen(p.publishedAt, now) : "No date"} · {p.targets.map((t, i) => {
                  const url = networkLink(t.network, t.url);
                  const name = `${networkName(t.network)} ${t.accountName}`;
                  return <span key={`${t.network}:${t.account}`}>{i > 0 && ", "}{url ? <a href={url} target="_blank" rel="noopener noreferrer">{name}</a> : name}</span>;
                })}</p>
              </div>
              <button type="button" className="btn" onClick={() => void link(p.ref)} disabled={busy !== null}>{busy === p.ref ? "Linking…" : "Link this one"}</button>
              {other?.ref === p.ref && <OtherPiece pieces={other.pieces} nameOf={nameOf} busy={busy !== null} onLink={(to) => void link(p.ref, to)} onAnyway={() => void link(p.ref, piece, true)} />}
            </li>
          ))}
        </ul>
      )}
      {error && <p className="pp-error" role="alert">{error}</p>}
      <div className="ps-buttons"><button type="button" className="btn" onClick={() => setOpen(false)} disabled={busy !== null && busy !== "list"}>Close</button></div>
    </div>
  );
}

/** "Published on Instagram (@brand), outside Frameback" */
export function linkedText(linked: LinkedPostView[]): string | null {
  const places = linked.filter((l) => !l.foreign).flatMap((l) => l.targets.map((t) => `${networkName(t.network)} (${t.accountName})`));
  return places.length ? `Published on ${listOf([...new Set(places)])}, outside Frameback` : null;
}
