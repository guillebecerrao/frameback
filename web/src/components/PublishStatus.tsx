/**
 * What a piece has on social networks (BL-134, EP-008): which version is published and where, and the state of every
 * publication network by network, with what can be done about it. Nothing is drawn without access, or with no connection and
 * nothing published. Text of the provider is shown as text; its links only when they are of that network.
 * A record not made by this Frameback is only read.
 */
import { useEffect, useRef, useState } from "react";
import type { PiecePackage } from "@core/api";
import type { HistoryTargetView } from "@core/history";
import { networkLink, type LinkedPostView, type PublicationView, type PublishDuplicate, type PublishedMetrics, type ScheduledOfPiece } from "@core/publish";
import { api, ApiError } from "../api/client";
import { publishErrorText, usePublish } from "../hooks/usePublish";
import { useMetrics } from "../hooks/useMetrics";
import { inDoubt } from "../lib/publishOutbox";
import { isReopened } from "../lib/publishPackage";
import {
  acceptedOf, deviceZone, duplicateKey, duplicateText, duplicatesIn, fromLocalInput, fullDate, inProgress, inText, listOf, needsEyes, networkName, optionLabel, publishView, publishedText, publishedVersions, retriedIn,
  isPast, stillWaiting,
  sentence, shortWhen, targetStatus, valueLabel, versionOf, whenText, zoneName, type ViewTarget,
} from "../lib/publishTo";
import { PeopleOf } from "./PeopleFields";
import { useFrame } from "./AppShell";
import { LinkPost, LinkedCard, NumbersFoot, PostNumbers, linkedText, metricsOf } from "./PostNumbers";
import { HistoryFoot, PostHistory, historyIn, useHistory } from "./PostHistory";
import { PublishButton } from "./PublishButton";
import { PublishTo } from "./PublishTo";
import "./PublishTo.css";

export function PublishPanel({ projectPath, pkg, onPackage }: { projectPath: string; pkg: PiecePackage; /** reads the piece again: it may have changed while the dialog was open */ onPackage: () => void }) {
  const { overview, data, error, reload } = usePublish(projectPath, pkg.piece);
  const [open, setOpen] = useState(false);
  const [older, setOlder] = useState(false);
  const settled = useFrame()?.settled ?? true;
  const [shield, raiseShield] = useShield();
  const section = useRef<HTMLElement>(null);
  const now = useNow(!!data && inProgress(data.publications));
  const tells = (provider: string | undefined, what: "metrics" | "recentPosts") => !!overview?.providers.some((p) => (!provider || p.id === provider) && p[what]);
  const followed = [
    ...(data?.publications ?? []).filter((p) => !p.foreign && tells(p.provider, "metrics")).flatMap((p) => p.targets.filter((t) => t.state === "published").map((t) => `${p.id} ${t.account}`)),
    ...(data?.linked ?? []).filter((l) => !l.foreign && tells(l.provider, "metrics")).map((l) => l.id),
  ];
  const metrics = useMetrics(projectPath, followed.length ? followed.join("\n") : null);
  const out = [...(data?.publications ?? []).filter((p) => !p.foreign && p.targets.some((t) => t.state === "published")), ...(data?.linked ?? []).filter((l) => !l.foreign)].map((p) => p.id);
  const history = useHistory(projectPath, pkg.piece, out.length ? `${out.join(" ")} ${metrics.data?.checkedAt}` : null);
  const video = pkg.elements.find((e) => e.key === "video");
  const doubt = inDoubt(projectPath, pkg.piece);
  const view = publishView(overview, data, video) ?? (doubt ? { canPublish: false } : null);
  if (!view || !overview || !data) return error ? <p className="pp-error" role="alert">Social networks: {sentence(error)} <button type="button" className="btn small" onClick={() => void reload()}>Try again</button></p> : null;

  if (!settled) return null; // BL-140: "Publish to…" appears where it stays
  const all = data.publications;
  const versions = publishedVersions(all);
  const eyes = all.filter((p) => needsEyes(all, p));
  const main = all.filter((p) => eyes.includes(p) || p === all[0]);
  const rest = all.filter((p) => !main.includes(p));
  const reopened = !!video && isReopened(video);
  const stale = (p: PublicationView) => !p.foreign && p.targets.some((t) => t.state === "scheduled") && (reopened || (!!video?.finalState?.source && video.finalState.source !== p.video.from));
  const others = linkedText(data.linked);
  const provider = overview.connections.find((c) => c.name === data.settings?.connection)?.provider;
  const card = (p: PublicationView) => <PublicationCard key={p.id} projectPath={projectPath} p={p} numbers={(t) => metricsOf(metrics.data, p.id, t)} history={(t) => historyIn(history, p.id, t)} all={all} now={now} stale={stale(p) ? (reopened ? "reopened" : "replaced") : null} onChanged={reload} />;
  return (
    <section className="ps" aria-label="Social networks" ref={section} data-publish-panel>
      <header className="ps-head">
        <div className="ps-title">
          <h3>Social networks</h3>
          {doubt && <p className="ps-text" data-publish-doubt>The answer to your last confirmation was lost: open “Publish to…” to see whether it arrived.</p>}
          {!doubt && versions.length === 0 && all.length === 0 && !others && <p className="muted">Publish the approved final, now or on a date.</p>}
          {versions.map((v, i) => <p key={v.version} className={i ? "muted small" : "ps-live"} data-published={v.version}>{i === 0 && <span aria-hidden>✓ </span>}{publishedText(v)}</p>)}
          {others && <p className={versions.length ? "muted small" : "ps-live"} data-published-elsewhere>{!versions.length && <span aria-hidden>✓ </span>}{others}</p>}
        </div>
        {(view.canPublish || doubt) && <button type="button" className={`files-btn ps-open${all.length ? "" : " files-btn--primary"}`} onClick={() => setOpen(true)} data-publish-to>Publish to…</button>}
      </header>
      {data.unreadable.length > 0 && <p className="warn-box">A record of what was published cannot be read ({data.unreadable[0]}). It could be this same video, so nothing new is sent until it is fixed on the computer.</p>}
      {error && <p className="pp-error" role="alert">{sentence(error)}</p>}
      {main.length > 0 && <ul className="ps-list">{main.map(card)}</ul>}
      {rest.length > 0 && (older ? <ul className="ps-list">{rest.map(card)}</ul> : <button type="button" className="btn ps-older" onClick={() => setOlder(true)}>Show {rest.length} earlier</button>)}
      {data.linked.length > 0 && <ul className="ps-list">{data.linked.map((l) => <LinkedCard key={l.id} projectPath={projectPath} l={l} metrics={metrics.data} history={history} now={now} onChanged={reload} />)}</ul>}
      {followed.length > 0 && metrics.data && <NumbersFoot data={metrics.data} busy={metrics.busy} now={now} onUpdate={metrics.update} />}
      {out.length > 0 && history && <HistoryFoot data={history} />}
      {tells(provider, "recentPosts") && <LinkPost projectPath={projectPath} piece={pkg.piece} ready={!!data.settings?.available} now={now} onLinked={reload} />}
      {open && (
        <PublishTo projectPath={projectPath} pkg={pkg} overview={overview} settings={data.settings} reload={reload} onPackage={onPackage} onClose={() => { setOpen(false); raiseShield(); onPackage(); }}
          onSent={() => { setOpen(false); raiseShield(); void reload().then(() => section.current?.scrollIntoView({ block: "nearest" })); }} />
      )}
      {shield && <div className="pt-shield" aria-hidden />}
    </section>
  );
}

/** BL-140: for a moment after the dialog goes, the second tap of a double one lands here and not on what was under it. */
function useShield(): [boolean, () => void] {
  const [up, setUp] = useState(false);
  useEffect(() => {
    if (!up) return;
    const id = window.setTimeout(() => setUp(false), 600);
    return () => window.clearTimeout(id);
  }, [up]);
  return [up, () => setUp(true)];
}

/** "Tomorrow" and "Today" move on by themselves while something waits for its date. */
function useNow(ticking: boolean): number {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!ticking) return;
    const id = window.setInterval(() => tick((n) => n + 1), 60_000);
    return () => window.clearInterval(id);
  }, [ticking]);
  return Date.now();
}

// -------------------------------------------------------------- publication ----

export function PublicationCard({ projectPath, p, all, now, stale, numbers, history, onChanged }: { projectPath: string; p: PublicationView; numbers?: (t: ViewTarget) => PublishedMetrics | undefined; history?: (t: ViewTarget) => HistoryTargetView | undefined; all: PublicationView[]; now: number; stale: "reopened" | "replaced" | null; onChanged: () => Promise<void> }) {
  const version = versionOf(p.video.from);
  return (
    <li className="ps-pub" data-publication={p.id}>
      <p className="ps-pub-head">
        <strong>{version || "Video"}</strong>
        <span className="muted">{p.when ? `for ${inText(whenText(p.when, now))}` : `sent ${inText(shortWhen(p.createdAt, now))}`} · {p.connection}</span>
      </p>
      {p.foreign && <p className="warn-box" data-foreign><strong>Not made by this Frameback.</strong> The record of this publication comes from another computer, the project was moved, or somebody changed it. It can only be read here: look at the network or at the provider.</p>}
      {stale && <p className="warn-box">{stale === "reopened" ? "You reopened this final" : "Another version is the final now"}, {p.when && isPast(p.when, now) ? `and the date of ${version || "this one"} has passed: it may already be out.` : `and ${version || "this one"} will still go out on its date. Cancel it if you do not want that.`}</p>}
      <ul className="ps-targets">
        {p.targets.map((t) => <TargetRow key={`${t.network}:${t.account}`} projectPath={projectPath} p={p} t={t} retried={retriedIn(all, p, t.account)} numbers={numbers?.(t)} history={history?.(t)} now={now} onChanged={onChanged} />)}
      </ul>
      {p.refreshError && <p className="muted small">The provider could not be asked just now: {sentence(p.refreshError.message)}</p>}
      {p.canCancel && !p.foreign && <CancelButton projectPath={projectPath} p={p} onChanged={onChanged} />}
    </li>
  );
}

/** Runs one action at a time; a second press while it runs does nothing. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);
  const run = async (fn: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try { await fn(); } catch (e) { setError(publishErrorText(e)); } finally { running.current = false; setBusy(false); }
  };
  return { busy, error, run };
}

export function CancelButton({ projectPath, p, onChanged }: { projectPath: string; p: PublicationView; onChanged: (p: PublicationView) => void | Promise<void> }) {
  const [sure, setSure] = useState(false);
  const { busy, error, run } = useAction();
  const scheduled = p.targets.filter((t) => t.state === "scheduled");
  const cancel = () => run(async () => {
    const after = await api.publishCancel({ path: projectPath, id: p.id });
    setSure(false);
    await onChanged(after);
  });
  return (
    <div className="ps-ask">
      {sure && <p>Cancel it on {listOf(scheduled.map((t) => `${networkName(t.network)} (${t.accountName})`))}?</p>}
      <div className="ps-buttons">
        {sure
          ? <><button type="button" className="btn danger" onClick={() => void cancel()} disabled={busy}>{busy ? "Cancelling…" : "Yes, cancel it"}</button><button type="button" className="btn" onClick={() => setSure(false)} disabled={busy}>Keep it</button></>
          : <button type="button" className="btn" onClick={() => setSure(true)}>Cancel what is scheduled</button>}
      </div>
      {error && <p className="pp-error" role="alert">{error}</p>}
    </div>
  );
}

export function TargetRow({ projectPath, p, t, retried, numbers, history, now, onChanged }: { numbers?: PublishedMetrics; history?: HistoryTargetView; projectPath: string; p: PublicationView; t: ViewTarget; retried: PublicationView | undefined; now: number; onChanged: () => Promise<void> }) {
  const st = targetStatus(p, t, now);
  const url = t.state === "published" && !p.foreign ? networkLink(t.network, t.url) : null;
  const { busy, error, run } = useAction();
  const [ask, setAsk] = useState<"close" | "send" | "date" | "duplicates" | null>(null);
  const [duplicates, setDuplicates] = useState<PublishDuplicate[]>([]);
  /** the date chosen for this retry; undefined = the original one */
  const [when, setWhen] = useState<string | null | undefined>(undefined);

  const retry = (date: string | null | undefined, allow: PublishDuplicate[] = []) => run(async () => {
    try {
      setWhen(date);
      await api.publishRetry({ path: projectPath, id: p.id, account: t.account, ...(date === undefined ? {} : { when: date }), ...(allow.length ? { allowDuplicates: acceptedOf(allow, new Set(allow.map(duplicateKey))) } : {}) });
      setAsk(null);
    } catch (e) {
      if (e instanceof ApiError && e.code === "choose_date") return setAsk("date");
      const found = e instanceof ApiError && e.code === "already_published" ? duplicatesIn(e.body) : [];
      if (!found.length) throw e;
      setDuplicates(found);
      return setAsk("duplicates");
    } finally {
      await onChanged();
    }
  });
  const close = () => run(async () => {
    await api.publishClose({ path: projectPath, id: p.id, account: t.account });
    setAsk(null);
    await onChanged();
  });

  const left = p.foreign ? [] : t.droppedCollaborators ?? [];
  return (
    <li className="ps-target" data-network={t.network} data-state={t.state}>
      <div className="ps-line">
        <span className="ps-where"><strong>{networkName(t.network)}</strong> <span className="muted">{t.accountName}</span></span>
        <span className={`ps-state ps-state--${st.tone}`}>{st.label}</span>
      </div>
      {st.text && <p className="ps-text">{st.text}</p>}
      {!p.foreign && ask === null && <PeopleOf collaborators={t.collaborators} userTags={t.userTags} left={left.map((d) => d.username)} />}
      {left.map((d) => <p key={d.username} className="pt-note" data-code="dropped_collaborator">{networkName(t.network)} left out @{d.username} as a collaborator; the post is up without them.{d.reason && ` The reason: ${sentence(d.reason)}`}</p>)}
      {retried && t.state === "failed" && <p className="ps-text">You sent it again: its state is in that publication.</p>}
      {numbers && t.state === "published" && !p.foreign && <PostNumbers m={numbers} now={now} />}
      {history && t.state === "published" && !p.foreign && <PostHistory h={history} now={now} />}
      {ask === null && (
        <div className="ps-buttons">
          {url && <a className="btn" href={url} target="_blank" rel="noopener noreferrer">Open on {networkName(t.network)}</a>}
          {t.canRetry && !retried && !p.foreign && <button type="button" className="btn" onClick={() => { setWhen(undefined); setAsk(p.when && isPast(p.when, now) ? "date" : "send"); }}>Retry on {networkName(t.network)}</button>}
          {t.canClose && !p.foreign && <button type="button" className="btn" onClick={() => setAsk("close")}>I checked, it was not posted</button>}
        </div>
      )}
      {ask === "close" && (
        <div className="ps-ask">
          <p>Say this only after looking at {t.accountName} on {networkName(t.network)}. You will then be able to send it again: if it was there, it would be posted twice.</p>
          <div className="ps-buttons">
            <button type="button" className="btn" onClick={() => void close()} disabled={busy}>{busy ? "Asking the provider…" : "Yes, it is not there"}</button>
            <button type="button" className="btn" onClick={() => setAsk(null)} disabled={busy}>Not yet</button>
          </div>
        </div>
      )}
      {(ask === "send" || ask === "date" || ask === "duplicates") && <WhatGoesOut p={p} t={t} when={ask === "date" ? undefined : when === undefined ? p.when : when} now={now} />}
      {ask === "send" && (
        <div className="ps-buttons">
          <PublishButton onPress={() => void retry(undefined)} disabled={busy}>{busy ? "Sending…" : "Send it again"}</PublishButton>
          <button type="button" className="btn" onClick={() => setAsk(null)} disabled={busy}>Not now</button>
        </div>
      )}
      {ask === "date" && <RetryDate busy={busy} date={p.when} now={now} onChoose={(d) => void retry(d)} onCancel={() => setAsk(null)} />}
      {ask === "duplicates" && <RetryDuplicates busy={busy} duplicates={duplicates} now={now} onAccept={() => void retry(when, duplicates)} onCancel={() => setAsk(null)} />}
      {error && <p className="pp-error" role="alert">{error}</p>}
    </li>
  );
}

/** What a retry sends, before the button that sends it. `when` undefined: it is being asked. */
export function WhatGoesOut({ p, t, when, now }: { p: PublicationView; t: ViewTarget; when: string | null | undefined; now: number }) {
  const options = Object.entries(t.options);
  return (
    <div className="ps-ask" data-retry-what>
      <p>This is what goes out:</p>
      <dl className="pt-facts">
        <div><dt>Where</dt><dd><strong>{networkName(t.network)} {t.accountName}</strong><span className="muted">Connection {p.connection}</span></dd></div>
        <div><dt>What</dt><dd><strong>{versionOf(p.video.from) || "Video"}</strong><span className="muted">{!p.cover ? "The network chooses the cover" : p.cover.kind === "frame" ? `Cover: the frame at second ${p.cover.at.toFixed(1)}` : "With its approved cover"}</span></dd></div>
        {when !== undefined && <div><dt>When</dt><dd>{when ? <><strong>{whenText(when, now)}</strong><span className="muted">{fullDate(when)}</span></> : <strong>Now</strong>}</dd></div>}
      </dl>
      {t.title !== undefined && <p className="pt-title">{t.title}</p>}
      {t.text.trim() ? <p className="pp-block-text">{t.text}</p> : <p className="pt-note">Without text.</p>}
      {options.length > 0 && <p className="pt-chosen">{options.map(([id, v]) => <span key={id}>{optionLabel(id)}: <strong>{valueLabel(v)}</strong></span>)}</p>}
      <PeopleOf collaborators={t.collaborators} userTags={t.userTags} />
    </div>
  );
}

function RetryDate({ busy, date, now, onChoose, onCancel }: { busy: boolean; date: string | null; now: number; onChoose: (when: string | null) => void; onCancel: () => void }) {
  const [value, setValue] = useState("");
  const when = fromLocalInput(value);
  return (
    <div className="ps-ask" data-retry-date>
      <p>{date ? `Its date, ${inText(whenText(date, now))}, has passed.` : "Its date has passed."} Publish it now, or choose another one.</p>
      <DateField value={value} onChange={setValue} now={now} />
      <div className="ps-buttons">
        <PublishButton onPress={() => onChoose(null)} disabled={busy}>Publish now</PublishButton>
        <PublishButton onPress={() => when && onChoose(when)} disabled={busy || !when}>Schedule</PublishButton>
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>Close</button>
      </div>
    </div>
  );
}

function RetryDuplicates({ busy, duplicates, now, onAccept, onCancel }: { busy: boolean; duplicates: PublishDuplicate[]; now: number; onAccept: () => void; onCancel: () => void }) {
  const [yes, setYes] = useState(false);
  return (
    <div className="ps-ask">
      <ul>{duplicates.map((d) => <li key={duplicateKey(d)}>{duplicateText(d, now)}</li>)}</ul>
      <label className="pt-check"><input type="checkbox" checked={yes} onChange={(e) => setYes(e.target.checked)} /> Publish this same video there again</label>
      <div className="ps-buttons">
        <PublishButton onPress={onAccept} disabled={!yes || busy}>{busy ? "Sending…" : "Send it again"}</PublishButton>
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>Close</button>
      </div>
    </div>
  );
}

/** Date and time on this device's clock, read back in words with its time zone. */
export function DateField({ value, onChange, now }: { value: string; onChange: (v: string) => void; now: number }) {
  const when = fromLocalInput(value);
  const local = new Date(now - new Date(now).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  return (
    <label className="pt-field pt-date">
      <span>Date and time <span className="muted">· {zoneName(deviceZone())}</span></span>
      <input type="datetime-local" value={value} min={local} onChange={(e) => onChange(e.target.value)} />
      <span className="pt-when" role="status">{when ? <><strong>{whenText(when, now)}</strong> <span className="muted">{fullDate(when)}</span>{Date.parse(when) <= now && <span className="pe-problem"> This date has already passed.</span>}</> : <span className="muted">Choose a day and a time.</span>}</span>
    </label>
  );
}

// ------------------------------------------------- after reopening a final ----

/** A reopened final with something scheduled: say it, and offer to cancel it here. Reopening cancelled nothing. */
export function ScheduledAfterReopen({ projectPath, scheduled }: { projectPath: string; scheduled: ScheduledOfPiece }) {
  const [list, setList] = useState(scheduled.publications);
  const now = Date.now();
  const own = list.filter((p) => !p.foreign);
  const waiting = own.filter(stillWaiting);
  return (
    <div className="ps-reopen" data-scheduled-after-reopen>
      {own.length > 0 && (waiting.length
        ? <p role="status">The final is reopened. <strong>{waiting.length < own.length ? "Some of what you had scheduled" : "What you had scheduled"} was not cancelled</strong>{waiting.every((p) => p.when && isPast(p.when, now)) ? ", and its date has passed: it may already be out:" : " and will go out on its date:"}</p>
        : <p role="status">The final is reopened. {own.every((p) => p.targets.every((t) => t.state === "cancelled")) ? <strong>What was scheduled is cancelled.</strong> : <strong>Nothing is waiting for its date any more.</strong>}</p>)}
      {own.length < list.length && <p role="status">{own.length ? "There is also a record" : "The final is reopened. There is a record"} not made by this Frameback that says something may still go out. Look at the provider.</p>}
      <ul className="ps-list">
        {list.map((p) => (
          <li key={p.id} className="ps-pub">
            <p className="ps-pub-head"><strong>{versionOf(p.video.from) || "Video"}</strong> {p.when && <span className="muted">for {inText(whenText(p.when, now))}</span>}</p>
            <ul className="ps-targets">
              {p.targets.map((t) => {
                const st = targetStatus(p, t, now);
                return <li key={`${t.network}:${t.account}`} className="ps-target" data-state={t.state}><div className="ps-line"><span className="ps-where"><strong>{networkName(t.network)}</strong> <span className="muted">{t.accountName}</span></span><span className={`ps-state ps-state--${st.tone}`}>{st.label}</span></div></li>;
              })}
            </ul>
            {p.canCancel && !p.foreign
              ? <CancelButton projectPath={projectPath} p={p} onChanged={(after) => setList((all) => all.map((x) => (x.id === after.id ? after : x)))} />
              : p.targets.some((t) => t.state !== "cancelled") && <p className="ps-text">Frameback cannot cancel it from here{p.connectionMissing ? `: the connection “${p.connection}” is gone` : p.foreign ? ": the record was not made by this Frameback" : ""}. Cancel it at the provider.</p>}
          </li>
        ))}
      </ul>
      {!scheduled.complete && <p className="warn-box">Some records of what was published could not be read, so something else may be scheduled. Look at the provider.</p>}
    </div>
  );
}

// ----------------------------------------------------- in the Review list ----

/** One line in the detail of a row: what is published and what waits for its date. Nothing when there is nothing. */
export function PublishedLine({ project, piece }: { project: string; piece: string }) {
  const [list, setList] = useState<PublicationView[]>([]);
  const [linked, setLinked] = useState<LinkedPostView[]>([]);
  useEffect(() => {
    let live = true;
    api.projectPublish(project, piece).then((d) => { if (live) { setList(d.publications); setLinked(d.linked); } }, () => {});
    return () => { live = false; };
  }, [project, piece]);
  const now = Date.now();
  const waiting = list.filter((p) => !p.foreign && p.when && p.targets.some((t) => t.state === "scheduled"));
  const versions = publishedVersions(list);
  const others = linkedText(linked);
  if (!versions.length && !waiting.length && !others) return null;
  return (
    <p className="q-facts" data-published-line>
      {versions.slice(0, 1).map((v) => <span key={v.version}><span className="t-ok" aria-hidden>✓ </span>{publishedText(v)}</span>)}
      {others && <span><span className="t-ok" aria-hidden>✓ </span>{others}</span>}
      {waiting.map((p) => <span key={p.id}>{versionOf(p.video.from) || "Video"} {isPast(p.when!, now) ? "was due" : "scheduled for"} {inText(whenText(p.when!, now))}</span>)}
    </p>
  );
}
