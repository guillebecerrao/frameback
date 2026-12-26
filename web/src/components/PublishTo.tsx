/**
 * "Publish to…" (BL-134, EP-008; PROTOCOL §10.11): publish an approved final now, or on a date. Two steps: what goes out
 * (accounts, date, text and choices per network, cover), then a summary of exactly that, checked by the server, with one OK. The
 * rules are the server's: its problems are shown as they come. Nothing a network obliges the person to choose is filled in.
 *
 * On a phone it covers the screen and follows the visible area, so the main button stays above the keyboard.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PiecePackage } from "@core/api";
import { countChars, type PostBlock } from "@core/post";
import { networkLink, type NetworkCapabilities, type ProjectPublishResponse, type ProviderAccounts, type ProviderView, type PublicationView, type PublishAccount, type PublishCheck, type PublishDraft, type PublishNetwork, type PublishOverview, type PublishProblem } from "@core/publish";
import { api, ApiError, statusOf } from "../api/client";
import { useComposeSurface } from "../hooks/useComposeSurface";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { publishErrorText } from "../hooks/usePublish";
import { useToasts } from "../hooks/useToasts";
import { fileUrl, formatSize } from "../lib/files";
import { COARSE_QUERY, MOBILE_QUERY } from "../lib/layout";
import { blockProblem, cleanInput, versionLabel } from "../lib/postEdit";
import { ELEMENT_LABELS } from "../lib/publishPackage";
import {
  acceptedOf, accountsOf, attemptOf, changedFinals, changedText, coverKinds, draftOf, duplicateKey, duplicateText, duplicatesIn, finalCovers, fromLocalInput, fullDate, inText, isConfirm, isPast, listOf, networkName, networksOf, onNewFinal,
  optionChoices, optionLabel, plural, problemText, problemsFor, problemsIn, sentence, startCompose, targetStatus, textBlock, textNotFinal, titleBlock, unconfirm, valueLabel, versionOf, whenText, withOption, type Compose,
} from "../lib/publishTo";
import { peoplePlace, rememberPeople, settlePeople, usedPeople } from "../lib/publishPeople";
import { outboxOf, type Outgoing } from "../lib/publishOutbox";
import { Modal } from "./Modal";
import { PeopleFields, PeopleOf } from "./PeopleFields";
import { PublishButton } from "./PublishButton";
import { DateField } from "./PublishStatus";
import "./PostEditor.css";
import "./PublishTo.css";

type Settings = ProjectPublishResponse["settings"];

interface Props {
  projectPath: string;
  pkg: PiecePackage;
  overview: PublishOverview;
  settings: Settings;
  onClose: () => void;
  /** the server took it: the state of each network goes on in the page */
  onSent: () => void;
  /** reads again what the piece has published */
  reload: () => Promise<void>;
  /** the piece is not what the page shows */
  onPackage: () => void;
}

/** Without an answer for this long, the person is let go and the server is asked. */
const PATIENCE_MS = 10_000;

/** What goes on with a confirmation that got no answer, also if the dialog was closed meanwhile. */
interface Kept {
  /** "v01 to Instagram @brand, now" */
  what: string;
  /** the piece as it was shown */
  pkg: PiecePackage;
  compose: Compose;
  date: { later: boolean; value: string };
  /** to save in the piece once it is known that it arrived; emptied when done */
  edits: TextEdit[];
}

export function PublishTo({ projectPath, pkg: opened, overview, settings: saved, onClose, onSent, reload, onPackage }: Props) {
  /** the piece as it was last read: what is shown here is what is compared before asking for the OK */
  const box = outboxOf<PublicationView, Kept>(projectPath, opened.piece, api.publish);
  const [doubt, setDoubt] = useState<Outgoing<Kept> | null>(box.open);
  const [arrived, setArrived] = useState<{ publication: PublicationView; /** it was there before this press */ before: boolean } | null>(null);
  const told = useRef(false); // the server already said that it arrived: what its own answer says later adds nothing
  const [pkg, setPkg] = useState(doubt?.extra.pkg ?? opened);
  const full = [useMediaQuery(MOBILE_QUERY), useMediaQuery(COARSE_QUERY)].some(Boolean);
  const surface = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const toasts = useToasts();
  useComposeSurface(full, surface);

  const [settings, setSettings] = useState<Settings>(saved);
  const [choosing, setChoosing] = useState(!saved?.available);
  const connection = settings?.available ? settings.connection : null;
  const provider = overview.providers.find((p) => p.id === overview.connections.find((c) => c.name === connection)?.provider) ?? null;
  const [accounts, setAccounts] = useState<ProviderAccounts | null>(null);
  const [compose, setCompose] = useState<Compose | null>(doubt?.extra.compose ?? null);
  const [date, setDate] = useState(doubt?.extra.date ?? { later: false, value: "" });
  const [touched, setTouched] = useState(!!doubt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [problems, setProblems] = useState<PublishProblem[]>([]);
  const [summary, setSummary] = useState<{ draft: PublishDraft; check: PublishCheck } | null>(null);
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(new Set());
  const [keepText, setKeepText] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const question = useRef<HTMLDivElement>(null);
  /** checking or sending; a ref because a double press comes before `busy` disables the button */
  const working = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const usable = useMemo(() => (accounts && provider ? accountsOf(accounts, provider, settings?.profile ?? null) : []), [accounts, provider, settings?.profile]);
  const loadAccounts = useCallback(() => {
    if (!connection) return () => {};
    let live = true;
    setAccountsError(null);
    api.publishAccounts(connection).then((a) => live && setAccounts(a), (e) => live && setAccountsError(publishErrorText(e)));
    return () => { live = false; };
  }, [connection]);
  useEffect(() => loadAccounts(), [loadAccounts]);
  // what was typed stays when another profile is chosen; the accounts are the ones the project remembers
  useEffect(() => {
    if (!accounts || !provider || choosing) return;
    const start = startCompose(pkg, settings?.accounts ?? [], usable);
    setCompose((c) => (c ? { ...c, accounts: c.accounts.some((id) => usable.some((a) => a.id === id)) ? c.accounts.filter((id) => usable.some((a) => a.id === id)) : start.accounts } : start));
  }, [accounts, choosing, usable]); // eslint-disable-line react-hooks/exhaustive-deps

  const edit = (next: Compose) => { setCompose(next); setTouched(true); setLeaving(false); setError(null); };
  const leave = () => {
    if (busy) return;
    if (touched && !doubt && !arrived) return setLeaving(true); // the doubt is kept outside: closing loses nothing
    onClose();
  };
  const toTop = () => { if (body.current) body.current.scrollTop = 0; };
  // after a step the focus waits in the content, never on a button that publishes
  const step = doubt ? "doubt" : arrived ? "arrived" : summary ? "summary" : "compose";
  const moved = useRef(false);
  useEffect(() => {
    if (moved.current) (leaving ? question : body).current?.focus({ preventScroll: true });
    moved.current = true;
  }, [step, leaving]);

  /**
   * Reads the piece again. If what goes out is not what is on screen, says so and goes back to the first step, with nothing
   * confirmed. The server has the last word: the request carries the fingerprints of the video and the cover that were shown.
   */
  const latest = useRef({ pkg, compose, provider });
  latest.current = { pkg, compose, provider };
  const changed = async (said = ""): Promise<boolean> => {
    const next = (await api.publishPackage(projectPath, opened.piece)).pieces[0];
    const { pkg: before, compose: mine, provider: with_ } = latest.current;
    if (!next || !alive.current || box.open()) return false; // while something sent has no answer, that is the only news
    latest.current.pkg = next;
    setPkg(next);
    const keys = changedFinals(before, next).filter((k) => k === "video" || k === "post" || (mine?.cover?.kind === "image" && mine.cover.artifact === k));
    if (!keys.length) return false;
    if (with_) setCompose((c) => c && onNewFinal(c, before, next, with_));
    setProblems([]);
    setSummary(null);
    setError(said + changedText(next, keys));
    toTop();
    return true;
  };
  useEffect(() => {
    const look = () => { if (document.visibilityState === "visible" && !working.current && !box.open()) void changed().catch(() => {}); };
    look();
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** Another tab or device chose where this project publishes: say it, and show it. */
  const elsewhere = async (said = ""): Promise<boolean> => {
    const d = await api.projectPublish(projectPath, opened.piece).catch(() => null);
    if (!d || !alive.current) return false;
    const other = d.settings?.connection !== settings?.connection || d.settings?.connectionId !== settings?.connectionId;
    if (!other && d.settings?.profile === settings?.profile && d.settings?.available) return false;
    if (other) setAccounts(null);
    setSettings(d.settings);
    setChoosing(!d.settings?.available);
    setProblems([]);
    setSummary(null);
    toTop();
    if (d.settings?.available) setError(`${said}Where this project publishes was changed in another tab or device: now it is ${other ? `the connection “${d.settings.connection}”` : "another profile"}. Check the accounts and review again.`);
    void reload();
    return !!d.settings?.available;
  };
  const showProblems = (list: PublishProblem[]) => {
    setProblems(list);
    setSummary(null);
    window.setTimeout(() => {
      const first = body.current?.querySelector(".pt-problem") ?? body.current?.querySelector("[role=alert]");
      const folded = first?.closest("details");
      if (folded) folded.open = true;
      first?.scrollIntoView({ block: "center" });
    }, 0);
  };
  /** back to the first step with a reason, and what the server knows now. `said`: what is certain about what was sent */
  const refuse = async (e: unknown, said = "") => {
    const list = e instanceof ApiError ? problemsIn(e.body) : [];
    // the better reason first: what changed, and where
    if (e instanceof ApiError && (e.code === "no_connection" || list.some(otherPlace)) && (await elsewhere(said))) return;
    if (e instanceof ApiError && e.code === "final_changed" && (await changed(said).catch(() => false))) return;
    if (!alive.current) return;
    if (!list.length) setError(said + publishErrorText(e));
    showProblems(list);
  };

  const review = async () => {
    if (working.current || !compose || !provider || !connection) return;
    setError(null);
    setProblems([]);
    if (!compose.accounts.length) return showProblems([{ account: null, code: "no_accounts", message: "choose at least one account", blocking: true }]);
    const when = date.later ? fromLocalInput(date.value) : null;
    if (date.later && !when) return showProblems([{ account: null, code: "no_date", message: "choose the day and the time, or publish now", blocking: true }]);
    // a user still being written counts too; one that is not a user is said here, not left out in silence
    const settled = { ...compose, people: { ...compose.people } };
    const wrong: PublishProblem[] = [];
    for (const { network, people: limits } of provider.networks) {
      const account = usable.find((a) => a.network === network && compose.accounts.includes(a.id))?.id;
      if (!limits || !account) continue;
      const s = settlePeople(compose.people?.[network] ?? {}, network, limits);
      settled.people[network] = s.people;
      wrong.push(...s.problems.map((message) => ({ account, code: "people", message, blocking: true })));
    }
    setCompose(settled);
    if (wrong.length) return showProblems(wrong);
    working.current = true;
    setBusy(true);
    try {
      const draft = draftOf({ path: projectPath, piece: pkg.piece, connection }, { ...settled, when }, usable, provider);
      const check = await api.publishValidate(draft);
      if (!alive.current) return;
      if (await changed()) return; // read after the check, so what was checked is what is on screen
      if (!alive.current) return;
      if (!check.ok) return check.problems.some(otherPlace) && (await elsewhere()) ? undefined : showProblems(check.problems);
      setAccepted(new Set());
      setSummary({ draft, check });
      toTop();
    } catch (e) {
      if (alive.current) await refuse(e);
    } finally {
      working.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const edits = compose ? textEdits(pkg, compose, networksOf(compose, usable)) : [];
  const confirm = async () => {
    if (!summary || !compose || working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    const { draft, check } = summary;
    const where = listOf(draft.targets.map((t) => { const a = check.accounts.find((x) => x.id === t.account); return `${networkName(a?.network ?? "")} ${a?.name ?? t.account}`; }));
    const kept: Kept = { what: `${versionOf(check.video.from) || "the video"} to ${where}, ${check.when ? `for ${inText(whenText(check.when, Date.now()))}` : "now"}`, pkg, compose, date, edits: keepText ? edits : [] };
    const answer = await patiently(box.send(attemptOf(draft, check, acceptedOf(check.duplicates, accepted)), kept), kept);
    if (!answer) return;
    working.current = true; // also if it took so long that it was in doubt
    setBusy(true);
    const e = answer.error;
    const found = e instanceof ApiError && e.code === "already_published" ? duplicatesIn(e.body) : [];
    if (found.length) {
      // it went out meanwhile, maybe from another device: one more decision, and not a ticked one
      const known = summary.check.duplicates.filter((d) => !found.some((f) => duplicateKey(f) === duplicateKey(d)));
      setSummary({ ...summary, check: { ...summary.check, duplicates: [...known, ...found] } });
      setError("This video got there meanwhile. Nothing new was sent.");
    } else await refuse(e, "Nothing was sent. "); // a refusal of the server: it took nothing
    working.current = false;
    if (!alive.current) return;
    setBusy(false);
    if (found.length) toTop(); // the reason is there
    void reload();
  };
  /** It is certain that Frameback has it: now the text can be saved, once. */
  const received = (kept: Kept) => {
    const mine = kept.edits;
    for (const n of networksOf(kept.compose, usable)) if (connection) rememberPeople(peoplePlace(connection, settings?.profile ?? null, n), usedPeople(kept.compose.people?.[n]));
    kept.edits = [];
    if (mine.length) void saveText(projectPath, kept.pkg, mine).then((said) => { toasts.info(said); onPackage(); }, (e: Error) => toasts.error(new Error(`Frameback received the publication, but the text was not saved in the piece: ${e.message}`)));
    onPackage();
  };
  /** Waits for the answer of a confirmation; if it takes too long it goes on in doubt, without touching the request. Returns only a refusal. */
  const patiently = async (sent: Promise<PublicationView>, kept: Kept): Promise<{ error: unknown } | null> => {
    told.current = false;
    const doubtNow = () => {
      const open = box.open();
      if (!alive.current || !open) return;
      working.current = false;
      setDoubt({ ...open });
      setBusy(false);
      toTop();
    };
    const timer = window.setTimeout(doubtNow, PATIENCE_MS);
    try {
      const publication = await sent;
      received(kept);
      if (!alive.current || told.current) return null;
      if (statusOf(publication) !== 200) { onSent(); return null; }
      setArrived({ publication, before: true });
      setDoubt(null);
      setBusy(false);
      void reload();
    } catch (error) {
      if (!alive.current || told.current) return null;
      if (box.open()) { doubtNow(); return null; }
      setDoubt(null);
      return { error };
    } finally {
      window.clearTimeout(timer);
    }
    return null;
  };

  // ---- in doubt: ask the server for that very confirmation until it can tell
  const [news, setNews] = useState("Asking Frameback…");
  const asking = doubt?.requestId;
  useEffect(() => {
    if (!asking) return;
    const { extra } = doubt!;
    let live = true, timer = 0;
    const ask = async () => {
      const askedAt = Date.now();
      try {
        const data = await api.projectPublish(projectPath, opened.piece);
        if (!live) return;
        const found = working.current ? null : box.settle(asking, data, askedAt); // being sent again: its answer comes first
        if (found?.is === "arrived") {
          told.current = true;
          received(extra);
          setArrived({ publication: found.publication, before: false });
          setDoubt(null);
          void reload();
          return;
        }
        if (found?.is === "lost") {
          const said = `It did not arrive: Frameback has no record of it.${found.reason ? ` What it said: ${found.reason}` : ""} `;
          setSummary(null);
          setError(`${said}Review it and send it again.`);
          setDoubt(null);
          toTop();
          void changed(said).catch(() => {});
          void reload();
          return;
        }
        const now = box.open();
        if (now) setDoubt((d) => (d && d.phase !== now.phase ? { ...now } : d)); // opened again while it was being sent
        if (found) setNews(found.is === "preparing" ? "Frameback received it and is still checking it." : found.is === "unreadable" ? "A record of what was published cannot be read, and it could be this one. Nothing else can be sent until it is fixed on the computer." : "Frameback has no record of it yet. It may still be on its way.");
      } catch (e) {
        if (live) setNews(`Frameback could not be asked: ${sentence((e as Error).message)} It keeps trying.`);
      }
      timer = window.setTimeout(() => void ask(), 2000);
    };
    void ask();
    return () => { live = false; window.clearTimeout(timer); };
  }, [asking]); // eslint-disable-line react-hooks/exhaustive-deps
  const again = async () => {
    if (working.current || !doubt) return;
    working.current = true;
    setBusy(true);
    await patiently(box.again(), doubt.extra);
  };

  const undecided = summary?.check.duplicates.filter((d) => !accepted.has(duplicateKey(d))).length ?? 0;
  const title = doubt ? "Did it arrive?" : arrived ? (arrived.before ? "It was already there" : "It arrived") : summary ? "Check and confirm" : "Publish to…";
  const content = doubt ? (
    <div className="pt-part">
      <div className="warn-box pt-dup" role="alert">
        <p><strong>It is not known whether Frameback received this:</strong> {doubt.extra.what}.</p>
        {doubt.reason ? <p>The last answer was: {doubt.reason}</p> : <p>{doubt.phase === "sending" ? "It has not answered yet." : "The connection was cut before the answer."}</p>}
      </div>
      <p role="status">{news}</p>
      <p className="pt-note">Until it is known, nothing else of this piece can be sent from here. You can send the same again: one confirmation is never published twice. You can also close this and come back.</p>
    </div>
  ) : arrived ? (
    <div className="pt-part">
      <p role="status">{arrived.before ? "Frameback already had this confirmation" : "It arrived: Frameback has it"}: {versionOf(arrived.publication.video.from) || "the video"}, confirmed {inText(whenText(arrived.publication.createdAt, Date.now()))}. {arrived.before && "Nothing new was sent. "}When it was asked, its state was:</p>
      <ul className="pt-targets">
        {arrived.publication.targets.map((t) => { const st = targetStatus(arrived.publication, t, Date.now()); return <li key={`${t.network}:${t.account}`} className="pt-set" data-state={t.state}><div className="ps-line"><span className="ps-where"><strong>{networkName(t.network)}</strong> <span className="muted">{t.accountName}</span></span><span className={`ps-state ps-state--${st.tone}`}>{st.label}</span></div>{st.text && <p className="pt-note">{st.text}</p>}</li>; })}
      </ul>
    </div>
  ) : summary && compose ? (
    <Summary projectPath={projectPath} pkg={pkg} draft={summary.draft} check={summary.check} provider={provider!} profile={accounts?.profiles.find((p) => p.id === settings?.profile)?.name ?? null}
      accepted={accepted} onAccept={setAccepted} keepText={keepText} onKeepText={setKeepText} edits={edits} textNote={textNotFinal(pkg, compose, networksOf(compose, usable))} />
  ) : choosing || !connection || !provider ? (
    <ChooseConnection projectPath={projectPath} overview={overview} current={settings} onSaved={(s) => { setSettings(s); setAccounts((a) => (s?.connection === connection ? a : null)); setChoosing(false); setProblems([]); setError(null); void reload(); }}
      onCancel={settings?.available ? () => setChoosing(false) : undefined} />
  ) : !compose || !accounts ? (
    accountsError ? null : <p className="muted">Asking for your accounts…</p>
  ) : (
    <ComposeForm projectPath={projectPath} pkg={pkg} provider={provider} connection={connection} profile={accounts.profiles.find((p) => p.id === settings?.profile)?.name ?? null}
      peopleAt={(n) => peoplePlace(connection, settings?.profile ?? null, n)} accounts={usable} compose={compose} onChange={edit} date={date} onDate={(d) => { setDate(d); setTouched(true); }} problems={problems} onSwitch={() => setChoosing(true)} />
  );
  const count = summary?.draft.targets.length ?? 0;

  return (
    <Modal title={title} onClose={leave} bare>
      <div ref={surface} className={`pt${full ? " pt-full" : ""}`} data-publish-dialog={doubt ? "doubt" : arrived ? "arrived" : summary ? "summary" : choosing || !connection ? "connection" : "compose"}>
        <header className="pt-head">
          <h2>{title}</h2>
          <button type="button" className="btn pt-close" onClick={leave} disabled={busy}>Close</button>
        </header>
        {/* up here, far from the button that publishes: a second press on "Stay" must not land on it */}
        {leaving && (
          <div className="pt-leave" ref={question} tabIndex={-1} role="alert">
            <p>Nothing was sent. What you changed here will be lost.</p>
            <div className="pt-bar-actions"><button type="button" className="btn" onClick={onClose}>Close anyway</button><button type="button" className="btn primary" onClick={() => setLeaving(false)}>Stay</button></div>
          </div>
        )}
        <div className="pt-scroll" data-compose-scroll ref={body} tabIndex={-1}>
          {error && <p className="warn-box" role="alert">{error}</p>}
          {accountsError && !choosing && !doubt && !arrived && <p className="warn-box" role="alert">{accountsError}{!accounts && <> <button type="button" className="btn small" onClick={loadAccounts}>Try again</button></>}</p>}
          {content}
        </div>
        {doubt ? (
          <footer className="pt-bar" key="doubt">
            <p className="muted">The same confirmation, not another one.</p>
            <div className="pt-bar-actions"><PublishButton onPress={() => void again()} disabled={busy || doubt.phase === "sending"}>{busy ? "Sending…" : "Send the same again"}</PublishButton></div>
          </footer>
        ) : arrived ? (
          <footer className="pt-bar" key="arrived">
            <p className="muted">You can follow it in the piece.</p>
            <div className="pt-bar-actions"><button type="button" className="btn primary" onClick={onSent}>Done</button></div>
          </footer>
        ) : summary ? (
          <footer className="pt-bar" key="summary">
            <p role="status">{undecided ? "Decide about the repeated video first." : summary.check.when && isPast(summary.check.when, Date.now()) ? "That date has passed. Go back and choose another one." : summary.check.when ? `Goes out ${inText(whenText(summary.check.when, Date.now()))}.` : "Goes out as soon as it is uploaded."}</p>
            <div className="pt-bar-actions">
              <button type="button" className="btn" onClick={() => { setSummary(null); setError(null); toTop(); }} disabled={busy || leaving}>Back</button>
              <PublishButton ok className="btn primary" onPress={() => void confirm()} disabled={busy || leaving || undecided > 0}>{busy ? "Sending…" : `${summary.check.when ? "Schedule" : "Publish now"} on ${plural(count, "account")}`}</PublishButton>
            </div>
          </footer>
        ) : compose && !choosing && connection && (
          <footer className="pt-bar" key="compose">
            <p className="muted">Nothing is sent yet.</p>
            <div className="pt-bar-actions"><button type="button" className="btn primary" onClick={() => void review()} disabled={busy || leaving} data-publish-review>{busy ? "Checking…" : "Review"}</button></div>
          </footer>
        )}
      </div>
    </Modal>
  );
}

/** The account is not of the profile this screen believes: the project may publish with another one now. */
const otherPlace = (p: PublishProblem) => p.code === "other_profile" || p.code === "no_profile";

// ------------------------------------------------------- connection, profile ----

/** Never guessed: the project says once where it publishes, and changing it is confirmed. */
function ChooseConnection({ projectPath, overview, current, onSaved, onCancel }: { projectPath: string; overview: PublishOverview; current: Settings; onSaved: (s: Settings) => void; onCancel?: () => void }) {
  const options = overview.connections.filter((c) => c.available);
  const [name, setName] = useState(current?.available ? current.connection : options.length === 1 ? options[0].name : "");
  const provider = overview.providers.find((p) => p.id === options.find((c) => c.name === name)?.provider);
  const [found, setFound] = useState<ProviderAccounts | null>(null);
  const [profile, setProfile] = useState<string | null>(current?.available ? current.profile : null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!name) return;
    let live = true;
    setFound(null);
    setError(null);
    api.publishAccounts(name).then((a) => {
      if (!live) return;
      setFound(a);
      setProfile((p) => (a.profiles.some((x) => x.id === p) ? p : a.profiles.length === 1 ? a.profiles[0].id : null));
    }, (e) => live && setError(publishErrorText(e)));
    return () => { live = false; };
  }, [name]);
  const needsProfile = !!provider?.profiles;
  const same = current?.available && current.connection === name && current.profile === (needsProfile ? profile : null);
  const save = async (confirmChange: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const d = await api.publishSettings({ path: projectPath, connection: name, profile: needsProfile ? profile : null, accounts: same ? current!.accounts : [], ...(confirmChange ? { confirmChange } : {}) });
      onSaved(d.settings);
    } catch (e) {
      if (e instanceof ApiError && e.code === "confirm_change") setAsking(true);
      else setError(publishErrorText(e));
      setBusy(false);
    }
  };
  const label = (id: string) => listOf((found?.accounts ?? []).filter((a) => a.profile === id).map((a) => `${networkName(a.network)} ${a.name}`));
  return (
    <div className="pt-part" data-choose-connection>
      <p>{current && !current.available ? `The connection “${current.connection}” this project used is gone or has another key. Choose where it publishes.` : "Choose where this project publishes. Frameback remembers it."}</p>
      <fieldset className="pt-set">
        <legend>Connection</legend>
        {options.map((c) => <label key={c.name} className="pt-check"><input type="radio" name="pt-connection" checked={name === c.name} onChange={() => { setName(c.name); setAsking(false); }} disabled={busy} /> <span><strong>{c.name}</strong> <span className="muted">{overview.providers.find((p) => p.id === c.provider)?.label}</span></span></label>)}
      </fieldset>
      {name && !found && !error && <p className="muted">Asking for its accounts…</p>}
      {found && needsProfile && (
        <fieldset className="pt-set">
          <legend>Profile</legend>
          {found.profiles.map((p) => <label key={p.id} className="pt-check"><input type="radio" name="pt-profile" checked={profile === p.id} onChange={() => { setProfile(p.id); setAsking(false); }} disabled={busy} /> <span><strong>{p.name}</strong> <span className="muted">{label(p.id) || "no accounts"}</span></span></label>)}
        </fieldset>
      )}
      {error && <p className="warn-box" role="alert">{error}</p>}
      {asking && <p className="warn-box" role="alert">This project already publishes somewhere else{current ? ` (${current.connection})` : ""}. From now on it would publish with <strong>{name}{profile && found ? ` · ${found.profiles.find((p) => p.id === profile)?.name}` : ""}</strong>.</p>}
      <div className="ps-buttons">
        <button type="button" className="btn primary" onClick={() => void save(asking)} disabled={busy || !found || (needsProfile && !profile)}>{asking ? "Yes, change it" : "Use this one"}</button>
        {onCancel && <button type="button" className="btn" onClick={onCancel} disabled={busy}>Leave it as it was</button>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ step one ----

const Problems = ({ list }: { list: PublishProblem[] }) => <>{list.map((p) => <p key={p.message} className={p.blocking ? "pt-problem" : "pt-note"} data-code={p.code} role={p.blocking ? "alert" : undefined}>{problemText(p)}</p>)}</>;

function ComposeForm({ projectPath, pkg, provider, connection, profile, peopleAt, accounts, compose, onChange, date, onDate, problems, onSwitch }: {
  projectPath: string;
  pkg: PiecePackage;
  provider: ProviderView;
  connection: string;
  profile: string | null;
  /** where the last people used are remembered */
  peopleAt: (n: PublishNetwork) => string;
  accounts: PublishAccount[];
  compose: Compose;
  onChange: (c: Compose) => void;
  date: { later: boolean; value: string };
  onDate: (d: { later: boolean; value: string }) => void;
  problems: PublishProblem[];
  onSwitch: () => void;
}) {
  const networks = networksOf(compose, accounts);
  const blocks = pkg.elements.find((e) => e.key === "post")?.blocks ?? [];
  const toggle = (id: string, on: boolean) => onChange({ ...compose, accounts: accounts.filter((a) => (a.id === id ? on : compose.accounts.includes(a.id))).map((a) => a.id) });
  return (
    <>
      <Problems list={problemsFor(problems, accounts, null)} />
      <fieldset className="pt-set">
        <legend>Where</legend>
        <p className="pt-from"><span><strong>{connection}</strong>{profile && ` · ${profile}`}</span> <button type="button" className="btn" onClick={onSwitch}>Change</button></p>
        {accounts.map((a) => (
          <label key={`${a.network}:${a.id}`} className="pt-check" data-account={a.id}>
            <input type="checkbox" checked={compose.accounts.includes(a.id)} disabled={a.status !== "connected"} onChange={(e) => toggle(a.id, e.target.checked)} />
            <span><strong>{networkName(a.network)}</strong> <span className="muted">{a.name}</span>{a.status !== "connected" && <span className="pt-note"> Connect it again at the provider.</span>}</span>
          </label>
        ))}
        {accounts.length === 0 && <p className="muted">This profile has no accounts.</p>}
      </fieldset>
      <fieldset className="pt-set">
        <legend>When</legend>
        <label className="pt-check"><input type="radio" name="pt-when" checked={!date.later} onChange={() => onDate({ ...date, later: false })} /> <span>Now</span></label>
        <label className="pt-check"><input type="radio" name="pt-when" checked={date.later} onChange={() => onDate({ ...date, later: true })} /> <span>On a date</span></label>
        {date.later && <DateField value={date.value} onChange={(value) => onDate({ later: true, value })} now={Date.now()} />}
      </fieldset>
      <VideoAndCover projectPath={projectPath} pkg={pkg} kinds={coverKinds(provider, networks)} compose={compose} onChange={(cover) => onChange(unconfirm({ ...compose, cover }, provider))} />
      {networks.length > 0 && <p className="pt-note">{textSource(pkg)}</p>}
      {networks.map((n) => (
        <NetworkFields key={n} network={n} names={accounts.filter((a) => a.network === n && compose.accounts.includes(a.id)).map((a) => a.name)} caps={provider.networks.find((x) => x.network === n)} blocks={blocks} peopleAt={peopleAt(n)}
          compose={compose} onText={(c) => onChange(unconfirm(c, provider, n))} onOption={onChange} problems={problemsFor(problems, accounts, n)} />
      ))}
    </>
  );
}

/** Which version of the text the fields start from. */
function textSource(pkg: PiecePackage): string {
  const post = pkg.elements.find((e) => e.key === "post");
  if (!post || post.status === "missing" || !post.file) return "This piece has no text file yet. Write the text here.";
  if (post.postError) return "The text file of this piece cannot be read. Write the text here.";
  if (post.status !== "final") return `Text ${post.version != null ? versionLabel(post.version) : "of the piece"}, not approved as final yet.`;
  return `The final text of this piece${post.newer ? `. ${versionLabel(post.newer.version)} is newer and not approved` : ""}.`;
}

function VideoAndCover({ projectPath, pkg, kinds, compose, onChange }: { projectPath: string; pkg: PiecePackage; kinds: Set<"image" | "frame">; compose: Compose; onChange: (c: Compose["cover"]) => void }) {
  const file = pkg.elements.find((e) => e.key === "video")?.file ?? null;
  const covers = finalCovers(pkg);
  const video = useRef<HTMLVideoElement>(null);
  const [length, setLength] = useState(0);
  const { cover } = compose;
  const image = cover?.kind === "image" ? covers.find((c) => c.artifact === cover.artifact) : null;
  const value = !cover || !kinds.has(cover.kind) ? "none" : cover.kind === "frame" ? "frame" : cover.artifact;
  const choose = (v: string) => {
    if (v === "frame") return onChange({ kind: "frame", at: Math.round((video.current?.currentTime ?? 0) * 10) / 10 });
    const c = covers.find((x) => x.artifact === v);
    onChange(c ? { kind: "image", artifact: c.artifact } : null);
  };
  return (
    <fieldset className="pt-set">
      <legend>Video and cover</legend>
      <div className="pt-media">
        {file && <video ref={video} className="pt-video" src={`${fileUrl(projectPath, file)}#t=0.1`} controls playsInline preload="metadata" onLoadedMetadata={(e) => setLength(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)} aria-label="The approved video" />}
        {image && value !== "none" && <img className="pt-cover-img" src={fileUrl(projectPath, image.file)} alt="The approved cover" />}
        <div className="pt-media-text">
          {file && <span className="mono pt-file">{file.name}</span>}
          {(kinds.size > 0) && (
            <label className="pt-field">
              <span>Cover</span>
              <select value={value} onChange={(e) => choose(e.target.value)} data-publish-cover>
                <option value="none">Let each network choose</option>
                {kinds.has("image") && covers.map((c) => <option key={c.artifact} value={c.artifact}>{ELEMENT_LABELS[c.artifact]}, {c.version ? `${c.version} ` : ""}approved</option>)}
                {kinds.has("frame") && <option value="frame">A frame of the video</option>}
              </select>
            </label>
          )}
          {value === "frame" && cover?.kind === "frame" && (
            <label className="pt-field">
              <span>Second {cover.at.toFixed(1)}</span>
              <input type="range" min={0} max={Math.max(0, Math.floor(length * 10) / 10)} step={0.1} value={cover.at} onChange={(e) => { const at = Number(e.target.value); video.current?.pause(); if (video.current) video.current.currentTime = at; onChange({ kind: "frame", at }); }} />
            </label>
          )}
        </div>
      </div>
    </fieldset>
  );
}

function NetworkFields({ network, names, caps, blocks, peopleAt, compose, onText, onOption, problems }: {
  network: PublishNetwork;
  names: string[];
  caps: NetworkCapabilities | undefined;
  blocks: PostBlock[];
  peopleAt: string;
  compose: Compose;
  onText: (c: Compose) => void;
  onOption: (c: Compose) => void;
  problems: PublishProblem[];
}) {
  const options = caps?.options ?? [];
  const must = options.filter((o) => o.required && !isConfirm(o));
  const may = options.filter((o) => !o.required && !isConfirm(o));
  const confirm = options.filter(isConfirm);
  const chosen = compose.options[network] ?? {};
  const set = (id: string, v: string | boolean | undefined) => onOption(withOption(compose, network, id, v));
  const select = (o: (typeof options)[number]) => {
    const choices = optionChoices(o);
    const at = choices.findIndex((c) => c === chosen[o.id]);
    return (
      <label key={o.id} className="pt-field" data-option={o.id}>
        <span>{optionLabel(o.id)}</span>
        <select value={at} onChange={(e) => set(o.id, choices[Number(e.target.value)])}>
          <option value={-1}>{o.required ? "Choose…" : "Not set"}</option>
          {choices.map((c, i) => <option key={String(c)} value={i}>{valueLabel(c)}</option>)}
        </select>
      </label>
    );
  };
  return (
    <section className="pt-set pt-network" aria-label={networkName(network)} data-network={network}>
      <h3>{networkName(network)} <span className="muted">{listOf(names)}</span></h3>
      <Problems list={problems.filter((p) => p.code !== "people") /* those are said in their field */} />
      {caps && caps.titleMax !== null && <GrowField label="Title" value={compose.titles[network] ?? ""} max={caps.titleMax} missing={blocks.length > 0 && !titleBlock(blocks, network)} onChange={(v) => onText({ ...compose, titles: { ...compose.titles, [network]: v.replace(/\n/g, " ") } })} />}
      <GrowField label={caps && caps.titleMax !== null ? "Description" : "Text"} value={compose.texts[network] ?? ""} max={caps?.textMax ?? null} missing={blocks.length > 0 && !textBlock(blocks, network)} onChange={(v) => onText({ ...compose, texts: { ...compose.texts, [network]: v } })} />
      {must.length > 0 && <div className="pt-options">{must.map(select)}</div>}
      {caps?.people && <PeopleFields network={network} limits={caps.people} people={compose.people?.[network] ?? {}} place={peopleAt} reviewed={problems.filter((p) => p.code === "people").map((p) => p.message)} onChange={(p) => onText({ ...compose, people: { ...compose.people, [network]: p } })} />}
      {may.length > 0 && (
        <details className="pt-more">
          <summary>More options{may.some((o) => chosen[o.id] !== undefined) ? ` (${may.filter((o) => chosen[o.id] !== undefined).length} set)` : ""}</summary>
          <div className="pt-options">{may.map(select)}</div>
        </details>
      )}
      {confirm.map((o) => <label key={o.id} className="pt-check" data-option={o.id}><input type="checkbox" checked={chosen[o.id] === true} onChange={(e) => set(o.id, e.target.checked ? true : undefined)} /> <span>{optionLabel(o.id)}</span></label>)}
    </section>
  );
}

function GrowField({ label, value, max, missing, onChange }: { label: string; value: string; max: number | null; missing: boolean; onChange: (v: string) => void }) {
  const chars = countChars(value);
  return (
    <label className="pt-field pt-text">
      <span className="pt-text-head">{label} <span className={`pp-counter${max !== null && chars > max ? " pp-counter--over" : ""}`}>{max !== null ? `${chars} / ${max}` : chars}</span></span>
      <span className="pe-grow" data-text={value}><textarea rows={1} value={value} onChange={(e) => onChange(cleanInput(e.target.value))} spellCheck /></span>
      {missing && !value && <span className="pt-note">The text file has nothing for this.</span>}
    </label>
  );
}

// -------------------------------------------------------------------- summary ----

function Summary({ projectPath, pkg, draft, check, provider, profile, accepted, onAccept, keepText, onKeepText, edits, textNote }: {
  projectPath: string;
  pkg: PiecePackage;
  draft: PublishDraft;
  check: PublishCheck;
  provider: ProviderView;
  profile: string | null;
  accepted: ReadonlySet<string>;
  onAccept: (s: ReadonlySet<string>) => void;
  keepText: boolean;
  onKeepText: (v: boolean) => void;
  edits: TextEdit[];
  /** the text is not the approved one */
  textNote: string | null;
}) {
  const now = Date.now();
  const version = versionOf(check.video.from);
  const account = (id: string) => check.accounts.find((a) => a.id === id);
  const repeated = [...new Set(check.duplicates.map((d) => d.account))];
  const notes = check.problems.filter((p) => p.code !== "duplicate");
  const coverText = !check.cover ? "Each network chooses it" : check.cover.kind === "frame" ? `The frame at second ${check.cover.at.toFixed(1)}` : `${finalCovers(pkg).find((c) => c.artifact === (check.cover as { artifact: string }).artifact)?.version || "The cover"}, approved`;
  const newer = pkg.elements.find((e) => e.key === "post")?.newer;
  const bad = edits.find((e) => e.problem);
  return (
    <div className="pt-summary" data-publish-summary>
      <div className="pt-media">
        <video className="pt-video" src={`${fileUrl(projectPath, { path: check.video.file, sha256: check.video.sha256 })}#t=0.1`} controls playsInline preload="metadata" aria-label="The video that goes out" />
        {check.cover?.kind === "image" && <img className="pt-cover-img" src={fileUrl(projectPath, { path: check.cover.file, sha256: check.cover.sha256 })} alt="The cover that goes out" />}
        <dl className="pt-facts">
          <div><dt>What</dt><dd><strong>{pkg.label ?? pkg.piece}{version && `, ${version}`}</strong><span className="mono pt-file">{check.video.file.split("/").pop()} · {formatSize(check.video.size)}</span></dd></div>
          <div><dt>When</dt><dd>{check.when ? <><strong>{whenText(check.when, now)}</strong><span className="muted">{fullDate(check.when)}</span></> : <strong>Now</strong>}</dd></div>
          <div><dt>Where</dt><dd><strong>{listOf(draft.targets.map((t) => `${networkName(account(t.account)?.network ?? "")} ${account(t.account)?.name ?? t.account}`))}</strong><span className="muted">{check.connection}{profile && ` · ${profile}`} · {provider.label}</span></dd></div>
          <div><dt>Cover</dt><dd>{coverText}</dd></div>
        </dl>
      </div>

      {repeated.map((id) => {
        const mine = check.duplicates.filter((d) => d.account === id);
        const on = mine.every((d) => accepted.has(duplicateKey(d)));
        const a = account(id);
        return (
          <div key={id} className="warn-box pt-dup" data-duplicate={id}>
            <p><strong>This same video again on {networkName(a?.network ?? "")} {a?.name}?</strong></p>
            <ul>{mine.map((d) => { const url = a && networkLink(a.network, d.url); return <li key={duplicateKey(d)}>{duplicateText(d, now)}{url && <> <a href={url} target="_blank" rel="noopener noreferrer">Open it</a></>}</li>; })}</ul>
            <label className="pt-check"><input type="checkbox" checked={on} onChange={(e) => { const next = new Set(accepted); for (const d of mine) { if (e.target.checked) next.add(duplicateKey(d)); else next.delete(duplicateKey(d)); } onAccept(next); }} /> <span>Yes, publish it there again</span></label>
          </div>
        );
      })}

      <div className="pt-warnings">
        <p>Once it is out, Frameback cannot take it back. Some networks only let you delete it in their own app.{check.cover?.kind === "image" && " The cover may not be changeable later."}</p>
        {check.publicUpload && <p>The video{check.cover?.kind === "image" ? " and the cover are" : " is"} uploaded to a public address of {provider.label}: anyone with that link can open {check.cover?.kind === "image" ? "them" : "it"}.</p>}
      </div>

      {textNote && <p className="pt-note" data-code="text_not_final">{textNote}</p>}
      <ul className="pt-targets">
        {draft.targets.map((t) => {
          const a = account(t.account);
          const own = notes.filter((p) => p.account === t.account);
          const options = Object.entries(t.options);
          return (
            <li key={t.account} className="pt-set" data-summary={t.account}>
              <h3>{networkName(a?.network ?? "")} <span className="muted">{a?.name}</span></h3>
              <Problems list={own} />
              {t.title !== undefined && <p className="pt-title">{t.title}</p>}
              {t.text.trim() ? <p className="pp-block-text">{t.text}</p> : <p className="pt-note">Without text.</p>}
              {options.length > 0 && <p className="pt-chosen">{options.map(([id, v]) => <span key={id}>{optionLabel(id)}: <strong>{valueLabel(v)}</strong></span>)}</p>}
              <PeopleOf collaborators={t.collaborators} userTags={t.userTags} />
            </li>
          );
        })}
      </ul>
      <Problems list={notes.filter((p) => p.account === null)} />

      {edits.length > 0 && (
        <div className="pt-keep">
          <label className="pt-check"><input type="checkbox" checked={keepText && !bad} disabled={!!bad} onChange={(e) => onKeepText(e.target.checked)} /> <span>Also save my changes in the text of the piece, as a new version{newer ? ` after ${versionLabel(newer.version)}` : ""}</span></label>
          <p className="pt-note">{bad ? `They cannot be saved there: ${bad.problem}` : `Changed here: ${listOf(edits.map((e) => e.label))}. What is published is this text either way.`}</p>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------- saving the text in the piece ----

export interface TextEdit { id: string; label: string; text: string; problem: string | null }

/** What was changed here against the blocks of the text file. A field without a block there cannot be saved (§10.12: no block is added). */
export function textEdits(pkg: Pick<PiecePackage, "elements">, compose: Compose, networks: PublishNetwork[]): TextEdit[] {
  const blocks = pkg.elements.find((e) => e.key === "post")?.blocks ?? [];
  const out: TextEdit[] = [];
  const add = (b: { id: string; text: string } | undefined, label: string, text: string | undefined) => {
    const block = blocks.find((x) => x.id === b?.id);
    if (!block || text === undefined || text === block.text || out.some((x) => x.id === block.id)) return;
    out.push({ id: block.id, label, text, problem: blockProblem(block, text) });
  };
  for (const n of networks) {
    add(titleBlock(blocks, n), `${networkName(n)} title`, compose.titles[n]);
    add(textBlock(blocks, n), networkName(n), compose.texts[n]);
  }
  return out;
}

/** Saves the next version of the text (BL-137), from the newest one on disk. Answers what to tell the person. */
async function saveText(projectPath: string, pkg: PiecePackage, edits: TextEdit[]): Promise<string> {
  const review = pkg.elements.find((e) => e.key === "post")?.review;
  if (!review) throw new Error("the text has no current version to start from.");
  const rid = review.rid ?? (await api.openReview({ path: projectPath, file: review.file })).rid;
  const { base } = await api.postText(rid);
  const res = await api.savePostText(rid, { base: { name: base.name, hash: base.hash }, blocks: edits.map(({ id, text }) => ({ id, text })) });
  return res.saved ? `Text saved as ${versionLabel(res.version)}.` : "The text of the piece already said that.";
}
