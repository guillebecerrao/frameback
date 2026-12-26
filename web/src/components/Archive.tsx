/**
 * EP-009 (BL-147): archive a project on another disk, in three steps that never run together: choose what and where, watch
 * the copy (it runs in the server: this page can be closed), and, only when the copy was checked, free the space here.
 * Every name comes from the disk and is rendered as text.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ArchiveDisk, ArchiveCopies, ArchiveFolders, ArchiveJobView, ArchivePart, ArchiveParts, ArchiveState, ArchivedInfo, CopyPlace, ReleasePart, ReleasePlan } from "@core/space";
import { api, ApiError } from "../api/client";
import { formatSize } from "../lib/files";
import { DEFAULT_PARTS, NOT_RECORDED, PART_TEXT, RELEASE_TEXT, formatDay, percent } from "../lib/space";
import { Blockers } from "./FreeSpace";
import { ChevronIcon, FolderIcon } from "./icons";
import { Modal } from "./Modal";
import "./Space.css";

const CHANGED = "frameback:archive-changed";
const messageOf = (e: unknown) => (e as Error).message;
const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;

/** The state of the archive of a project; read again every second and a half while a copy runs. null = not for this visitor. */
function useArchive(projectPath: string) {
  const [state, setState] = useState<ArchiveState | null>(null);
  const load = useCallback(() => api.archiveState(projectPath).then(setState, () => undefined), [projectPath]);
  const running = !!state?.job && state.job.phase !== "paused";
  useEffect(() => {
    setState(null);
    void load();
    window.addEventListener(CHANGED, load);
    return () => window.removeEventListener(CHANGED, load);
  }, [load]);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(load, 1500);
    return () => clearInterval(t);
  }, [running, load]);
  return { state, load };
}

/** "Archive project…" in Files. Hidden where it cannot be done. */
export function ArchiveButton({ projectPath }: { projectPath: string }) {
  const { state } = useArchive(projectPath);
  const [open, setOpen] = useState(false);
  if (!state || state.unavailable) return null;
  return (
    <>
      <button type="button" className="files-btn ar-open" onClick={() => setOpen(true)}>{state.job || state.archived || state.problem ? "Archive…" : "Archive project…"}</button>
      {open && <ArchiveDialog projectPath={projectPath} onClose={() => setOpen(false)} />}
    </>
  );
}

/** One line over every section: a copy under way or stopped, or where the project was archived. */
export function ArchiveBar({ projectPath }: { projectPath: string }) {
  const { state } = useArchive(projectPath);
  const [open, setOpen] = useState(false);
  if (!state) return null;
  const { job, archived, waiting } = state;
  return (
    <>
    {waiting.map((w) => <div key={w} className="banner info adopt-bar sp-waiting" role="alert"><span>{w}</span></div>)}
    {(job || archived) && (
    <div className={`banner info adopt-bar${job?.phase === "paused" ? " sp-stopped" : ""}`} role="status" data-archive-bar>
      <span>
        {job ? (
          job.phase === "paused" ? <><strong>The copy to “{job.disk}” stopped.</strong> {job.pause?.message}</>
          : <><strong>{job.phase === "checking" ? "Checking the copy" : job.phase === "cancelling" ? "Cancelling the copy" : "Copying"}</strong> on “{job.disk}” · {percent(job.bytes)}%</>
        ) : <><strong>Archived</strong> on “{archived!.disk}”, in {archived!.folder}, on {formatDay(archived!.at)}.</>}
      </span>
      <button className="btn small" onClick={() => setOpen(true)}>{job?.phase === "paused" ? "Resume or cancel…" : "Details…"}</button>
    </div>
    )}
    {open && <ArchiveDialog projectPath={projectPath} onClose={() => setOpen(false)} />}
    </>
  );
}

function ArchiveDialog({ projectPath, onClose }: { projectPath: string; onClose: () => void }) {
  const { state, load } = useArchive(projectPath);
  const [view, setView] = useState<"main" | "again" | "free">("main");
  const changed = () => {
    setView("main");
    window.dispatchEvent(new Event(CHANGED));
  };
  const title = view === "free" ? "Free up space on this Mac" : "Archive project";
  return (
    <Modal title={title} onClose={onClose} wide>
      {!state ? <div className="modal-body ar"><p className="muted">Loading…</p></div>
        : state.problem ? <><div className="modal-body ar"><p className="warn-box" role="alert">{state.problem}</p></div><footer className="modal-foot final-dialog"><button type="button" className="btn primary" onClick={onClose}>Close</button></footer></>
        : state.job ? <Progress projectPath={projectPath} job={state.job} onChanged={changed} onClose={onClose} />
        : view === "free" ? <Release projectPath={projectPath} onBack={() => setView("main")} onFreed={load} onClose={onClose} />
        : state.archived && view === "main" ? <Done projectPath={projectPath} archived={state.archived} earlier={state.earlier} onAgain={() => setView("again")} onFree={() => setView("free")} onClose={onClose} />
        : <Choose projectPath={projectPath} onStarted={changed} onClose={onClose} />}
    </Modal>
  );
}

// -------------------------------------------------------------- 1. what and where ----

function Choose({ projectPath, onStarted, onClose }: { projectPath: string; onStarted: () => void; onClose: () => void }) {
  const [data, setData] = useState<ArchiveParts | null>(null);
  const [chosen, setChosen] = useState<Set<ArchivePart>>(new Set(DEFAULT_PARTS));
  const [dest, setDest] = useState<ArchiveFolders | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.archiveParts(projectPath).then(setData, (e: unknown) => setError(messageOf(e))); }, [projectPath]);

  const parts = data?.parts.filter((p) => chosen.has(p.part)) ?? [];
  const bytes = parts.reduce((n, p) => n + p.bytes, 0);
  const tooBig = dest?.disk.free != null && bytes > dest.disk.free;
  const ready = !!data && !data.blockers.length && bytes > 0 && !!dest && !dest.problem && !tooBig;
  const toggle = (p: ArchivePart) => setChosen((s) => {
    const next = new Set(s);
    if (!next.delete(p)) next.add(p);
    return next;
  });
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.archiveStart({ path: projectPath, disk: dest!.disk.id, folder: dest!.folder, parts: parts.map((p) => p.part), confirm: true });
      onStarted();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  };
  return (
    <>
      <div className="modal-body ar sp-dialog">
        <p>Frameback copies the project to another disk and checks every file. <strong>Nothing leaves this Mac now</strong>: freeing the space is a separate step, after the check.</p>
        {data && data.blockers.length > 0 && <div className="warn-box">Not now: <Blockers blockers={data.blockers} /></div>}
        <h3>What to copy{data && ` · ${formatSize(bytes)}`}</h3>
        {!data && !error && <p className="muted">Measuring the project…</p>}
        <ul className="sp-files">
          {data?.parts.map((p) => (
            <li key={p.part}>
              <label className="ar-part">
                <input type="checkbox" checked={chosen.has(p.part)} onChange={() => toggle(p.part)} />
                <span className="ar-part-text"><strong>{PART_TEXT[p.part].label}</strong><span className="muted">{PART_TEXT[p.part].hint}</span></span>
                <span className="ar-size">{formatSize(p.bytes)}<span className="muted">{files(p.files)}</span></span>
              </label>
            </li>
          ))}
        </ul>
        {data && data.outsideLinks.length > 0 && (
          <details className="warn-box">
            <summary>{data.outsideLinks.length === 1 ? "1 link leads" : `${data.outsideLinks.length} links lead`} outside the project. What they point to is not copied, only written down.</summary>
            <ul className="sp-blockers">{data.outsideLinks.slice(0, 50).map((l) => <li key={l} className="mono sp-name">{l}</li>)}</ul>
          </details>
        )}
        <h3>Where</h3>
        <DiskPicker projectPath={projectPath} onChange={setDest} />
        {tooBig && <p className="warn-box" role="alert">It does not fit: {formatSize(bytes)} to copy and {formatSize(dest!.disk.free!)} free.</p>}
        {error && <p className="warn-box" role="alert">{error}</p>}
      </div>
      <footer className="modal-foot final-dialog">
        <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="btn primary" onClick={start} disabled={busy || !ready}>{busy ? "Starting…" : ready ? `Copy ${formatSize(bytes)} to “${dest.folder.split("/").pop() || dest.disk.name}”` : "Copy"}</button>
      </footer>
    </>
  );
}

const DISK_KIND: Record<ArchiveDisk["kind"], string> = { internal: "Internal disk", external: "External disk", network: "Network disk", image: "Disk image" };

/** Like the Finder: disks, folders inside, the way back, and a new folder. Only disk ids and relative folders. */
function DiskPicker({ projectPath, onChange }: { projectPath: string; onChange: (d: ArchiveFolders | null) => void }) {
  const [disks, setDisks] = useState<ArchiveDisk[] | null>(null);
  const [at, setAt] = useState<{ disk: string; folder: string } | null>(null);
  const [data, setData] = useState<ArchiveFolders | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  const report = useRef(onChange);
  report.current = onChange;

  const loadDisks = useCallback(() => api.archiveDisks(projectPath).then((r) => setDisks(r.disks), (e: unknown) => setError(messageOf(e))), [projectPath]);
  useEffect(() => { void loadDisks(); }, [loadDisks]);
  useEffect(() => {
    let live = true;
    report.current(null);
    setData(null);
    setError(null);
    setName(null);
    if (at) api.archiveFolders(projectPath, at.disk, at.folder).then(
      (d) => { if (live) { setData(d); report.current(d); } },
      (e: unknown) => { if (live) { setError(messageOf(e)); } },
    );
    return () => { live = false; };
  }, [projectPath, at]);

  const add = async () => {
    if (!at || !name?.trim()) return;
    try {
      setAt({ disk: at.disk, folder: (await api.archiveNewFolder({ path: projectPath, ...at, name: name.trim() })).folder });
    } catch (e) {
      setError(messageOf(e));
    }
  };
  const back = () => { setAt(null); setError(null); void loadDisks(); };

  if (!at) return (
    <div className="folder-picker">
      <ul className="folder-list ar-disks" aria-label="Disks">
        {disks?.map((d) => (
          <li key={d.id}>
            <button type="button" className="folder-row" disabled={!!d.problem} onClick={() => setAt({ disk: d.id, folder: "" })}>
              <FolderIcon />
              <span className="ar-part-text"><strong>{d.name}</strong><span className="muted">{d.problem ?? `${DISK_KIND[d.kind]}${d.free === null ? "" : ` · ${formatSize(d.free)} free`}`}</span></span>
              <ChevronIcon />
            </button>
          </li>
        ))}
        {!disks && !error && <li className="muted folder-empty">Looking for disks…</li>}
      </ul>
      {error && <p className="warn-box" role="alert">{error}</p>}
      <button type="button" className="btn folder-add-btn" onClick={() => void loadDisks()}>Look for disks again</button>
    </div>
  );
  const segs = at.folder ? at.folder.split("/") : [];
  const diskName = disks?.find((d) => d.id === at.disk)?.name ?? "Disk";
  return (
    <div className="folder-picker">
      <nav className="folder-crumbs" aria-label="Folder">
        <button type="button" className="link" onClick={back}>Disks</button>
        {[diskName, ...segs].map((label, i) => (
          <span key={i} className="folder-crumb">
            <span aria-hidden className="folder-crumb-sep">›</span>
            {i === segs.length ? <strong aria-current="location">{label}</strong> : <button type="button" className="link" onClick={() => setAt({ disk: at.disk, folder: segs.slice(0, i).join("/") })}>{label}</button>}
          </span>
        ))}
        {data?.disk.free != null && <span className="muted ar-free">{formatSize(data.disk.free)} free</span>}
      </nav>
      <ul className="folder-list" aria-label="Folders">
        {data?.folders.map((f) => (
          <li key={f}>
            <button type="button" className="folder-row" onClick={() => setAt({ disk: at.disk, folder: at.folder ? `${at.folder}/${f}` : f })}>
              <FolderIcon /> <span className="folder-name">{f}</span> <ChevronIcon />
            </button>
          </li>
        ))}
        {data && !data.folders.length && <li className="muted folder-empty">No folders here. The project gets its own folder.</li>}
        {data?.truncated && <li className="muted folder-empty">More folders exist than can be shown.</li>}
        {!data && !error && <li className="muted folder-empty">Opening…</li>}
      </ul>
      {data?.problem && <p className="warn-box" role="alert">{data.problem}</p>}
      {data && !data.problem && data.notice && <p className="warn-box">{data.notice}</p>}
      {data && !data.problem && (name === null ? <button type="button" className="btn folder-add-btn" onClick={() => setName("")}>+ New folder</button> : (
        <div className="folder-add">
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void add(); } }} placeholder="Folder name" aria-label="New folder name" maxLength={80} autoCapitalize="off" />
          <button type="button" className="btn primary" disabled={!name.trim()} onClick={() => void add()}>Create folder</button>
          <button type="button" className="btn" onClick={() => setName(null)}>Cancel</button>
        </div>
      ))}
      {error && <p className="warn-box" role="alert">{error}</p>}
    </div>
  );
}

// --------------------------------------------------------------------- 2. the copy ----

function Progress({ projectPath, job, onChanged, onClose }: { projectPath: string; job: ArchiveJobView; onChanged: () => void; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [left, setLeft] = useState<string | null>(null);
  const act = async (what: "resume" | "cancel") => {
    setBusy(true);
    setError(null);
    try {
      if (what === "resume") await api.archiveResume(projectPath);
      else {
        const r = await api.archiveCancel(projectPath);
        if (r.left) return setLeft(r.left);
      }
      onChanged();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  if (left) return (
    <>
      <div className="modal-body ar"><p>The copy was cancelled. The project is as it was.</p><p className="warn-box">A folder stays on “{job.disk}”: <span className="mono sp-name">{left}</span>. Frameback only deletes what it is sure it wrote, so it left the rest there. Look inside before you delete it in the Finder.</p></div>
      <footer className="modal-foot final-dialog"><button type="button" className="btn primary" onClick={onChanged}>OK</button></footer>
    </>
  );
  const pct = percent(job.bytes);
  const paused = job.phase === "paused";
  const label = paused ? "Stopped" : job.phase === "checking" ? "Step 2 of 2 · Checking: every copied file is read back and compared" : job.phase === "cancelling" ? "Cancelling…" : "Step 1 of 2 · Copying";
  return (
    <>
      <div className="modal-body ar sp-dialog">
        <p>To “{job.disk}”, in <span className="mono sp-name">{job.folder}</span></p>
        <h3 aria-live="polite">{label}</h3>
        <progress className="ar-progress" max={100} value={pct} aria-label={label}>{pct}%</progress>
        <p className="muted">{pct}% · {formatSize(job.bytes.done)} of {formatSize(job.bytes.total)} · {job.files.done} of {files(job.files.total)}</p>
        {paused && job.pause && <p className="warn-box" role="alert">{job.pause.message}</p>}
        <p className="muted">{paused ? "What was copied is kept on the disk. The project on this Mac has not been touched." : "You can close this page: the copy goes on while Frameback runs. Do not disconnect the disk."}</p>
        {error && <p className="warn-box" role="alert">{error}</p>}
      </div>
      <footer className="modal-foot final-dialog">
        <button type="button" className="btn" onClick={() => void act("cancel")} disabled={busy || job.phase === "cancelling"}>Cancel the copy</button>
        {paused ? <button type="button" className="btn primary" onClick={() => void act("resume")} disabled={busy}>Resume</button> : <button type="button" className="btn primary" onClick={onClose}>Close</button>}
      </footer>
    </>
  );
}

/** What left this Mac after a copy. */
function Released({ copy }: { copy: ArchivedInfo }) {
  return <>{copy.released.map((r) => <p key={r.at} className="muted">On {formatDay(r.at)}, {r.parts.map((p) => PART_TEXT[p].label.toLowerCase()).join(" and ")} went to the Trash ({formatSize(r.bytes)}).</p>)}</>;
}
const PLACE: Record<CopyPlace, string | null> = {
  there: null,
  missing: "Frameback does not find this copy there any more: its folder was moved, renamed or deleted.",
  disconnected: "Its disk is not connected now.",
  unknown: "Its disk could not be read now, so Frameback cannot tell if the copy is there.",
};
function Place({ at }: { at: CopyPlace | undefined }) {
  const text = at && PLACE[at];
  return text ? <p className={at === "missing" ? "warn-box" : "muted"} data-place={at}>{text}</p> : null;
}
const onlyCopy = (c: ArchivedInfo) => c.released.some((r) => r.parts.includes("originals") && c.parts.includes("originals"));

function Done({ projectPath, archived: a, earlier, onAgain, onFree, onClose }: { projectPath: string; archived: ArchivedInfo; earlier: ArchivedInfo[]; onAgain: () => void; onFree: () => void; onClose: () => void }) {
  const [places, setPlaces] = useState<ArchiveCopies["copies"]>({});
  useEffect(() => { api.archiveCopies(projectPath).then((r) => setPlaces(r.copies), () => undefined); }, [projectPath, a.id]);
  return (
    <>
      <div className="modal-body ar sp-dialog final-dialog">
        <p className="ok-box">Copied and checked on {formatDay(a.at)}: {files(a.files)}, {formatSize(a.bytes)}.</p>
        <p>On “{a.disk}”, in <span className="mono sp-name">{a.folder}</span>. The list of files with their fingerprints is there, in <span className="mono">frameback-archive.json</span>.</p>
        <p>It holds: {a.parts.map((p) => PART_TEXT[p].label.toLowerCase()).join(", ")}.</p>
        {a.outsideLinks > 0 && <p className="muted">{a.outsideLinks === 1 ? "1 link leads" : `${a.outsideLinks} links lead`} outside the project: written down, not copied.</p>}
        {a.skipped > 0 && <p className="muted">{files(a.skipped)} left out (system or half-written files). They are named in the list, and they stay on this Mac.</p>}
        {!a.fromDisk && <p className="warn-box">Every file was read back and is equal, but this Mac may have answered from its memory and not from the disk. Frameback reads the disk again before it frees anything.</p>}
        <Place at={places[a.id]} />
        <Released copy={a} />
        {onlyCopy(a) && <p className="warn-box">This copy holds originals that left this Mac. Keep this disk.</p>}
        {earlier.length > 0 && (
          <>
            <h3>Earlier copies</h3>
            <ul className="sp-files ar-copies">
              {earlier.map((c) => (
                <li key={c.id}>
                  <p><strong>{formatDay(c.at)}</strong> · on “{c.disk}”, in <span className="mono sp-name">{c.folder}</span></p>
                  <p className="muted">{c.parts.map((p) => PART_TEXT[p].label).join(", ")} · {formatSize(c.bytes)}</p>
                  <Place at={places[c.id]} />
                  <Released copy={c} />
                  {onlyCopy(c) && <p className="warn-box">This copy holds originals that left this Mac. Keep this disk.</p>}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <footer className="modal-foot final-dialog">
        <button type="button" className="btn" onClick={onClose}>Close</button>
        <button type="button" className="btn" onClick={onAgain}>Archive again…</button>
        <button type="button" className="btn primary" onClick={onFree}>Free up space on this Mac…</button>
      </footer>
    </>
  );
}

// --------------------------------------------------------------- 3. freeing the space ----

function Release({ projectPath, onBack, onFreed, onClose }: { projectPath: string; onBack: () => void; onFreed: () => void; onClose: () => void }) {
  const [plan, setPlan] = useState<ReleasePlan | null>(null);
  const [chosen, setChosen] = useState<Set<ReleasePart["part"]>>(new Set());
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ bytes: number; trashName: string; recorded: boolean } | null>(null);
  const load = useCallback(async () => {
    const p = await api.releasePlan(projectPath);
    setPlan(p);
    setSure(false);
    setChosen(new Set(p.parts.filter((x) => x.copied && !x.problem).map((x) => x.part)));
  }, [projectPath]);
  useEffect(() => { load().catch((e: unknown) => setError(messageOf(e))); }, [load]);

  if (done) return (
    <>
      <div className="modal-body ar final-dialog">
        <p className="ok-box">{formatSize(done.bytes)} in the Trash, in the folder “{done.trashName}”.</p>
        <p>The space is free when you empty the Trash; until then you can take everything back.</p>
        {!done.recorded && <p className="warn-box" role="alert">{NOT_RECORDED}</p>}
      </div>
      <footer className="modal-foot final-dialog"><button type="button" className="btn primary" onClick={onClose}>Close</button></footer>
    </>
  );
  const why = plan && (plan.unavailable ?? plan.problem);
  const held = !!why || !!plan?.blockers.length;
  const picked = plan?.parts.filter((p) => chosen.has(p.part)) ?? [];
  const bytes = picked.reduce((n, p) => n + p.bytes, 0);
  const lost = picked.filter((p) => !p.copied);
  const toggle = (p: ReleasePart["part"]) => {
    setSure(false);
    setChosen((s) => {
      const next = new Set(s);
      if (!next.delete(p)) next.add(p);
      return next;
    });
  };
  const free = async () => {
    setBusy(true);
    setError(null);
    try {
      setDone(await api.release({ path: projectPath, parts: picked.map((p) => p.part), planHash: plan!.planHash, confirm: true, ...(lost.length ? { noOtherCopy: true } : {}) }));
      onFreed();
    } catch (e) {
      setError(messageOf(e));
      if (e instanceof ApiError && e.status === 409) await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };
  const row = (p: ReleasePart) => (
    <li key={p.part}>
      <label className="ar-part">
        <input type="checkbox" checked={chosen.has(p.part)} disabled={!!p.problem || busy} onChange={() => toggle(p.part)} />
        <span className="ar-part-text"><strong>{RELEASE_TEXT[p.part]}</strong>{p.problem && p.files > 0 && <span className="ar-held">Stays: {p.problem}</span>}</span>
        <span className="ar-size">{formatSize(p.bytes)}<span className="muted">{files(p.files)}</span></span>
      </label>
      {p.stays.files > 0 && (
        <details className="ar-stays">
          <summary>{files(p.stays.files)} {p.stays.files === 1 ? "stays" : "stay"} on this Mac</summary>
          <ul className="sp-blockers">{p.stays.list.map((s) => <li key={s.file}><span className="mono sp-name">{s.file}</span>: {s.why}</li>)}</ul>
          {p.stays.files > p.stays.list.length && <p className="muted">And {p.stays.files - p.stays.list.length} more.</p>}
        </details>
      )}
    </li>
  );
  const copied = plan?.parts.filter((p) => p.copied) ?? [];
  const only = plan?.parts.filter((p) => !p.copied) ?? [];
  return (
    <>
      <div className="modal-body ar sp-dialog">
        {!plan && !error && <p className="muted">Looking at the project and at the copy…</p>}
        {why && <p className="warn-box" role="alert">{why}</p>}
        {!why && plan && plan.blockers.length > 0 && <div className="warn-box">Not now: <Blockers blockers={plan.blockers} /></div>}
        {plan && !held && (
          <>
            <p>What you choose goes to the Trash. <strong>The finals, the comments and the history stay on this Mac</strong>, and the project keeps opening. The space comes back when you empty the Trash.</p>
            {copied.length > 0 && <><h3>In the copy</h3><p className="muted">Every copied file is read again from its disk, not from this Mac's memory, before anything moves.</p><ul className="sp-files">{copied.map(row)}</ul></>}
            {only.length > 0 && <><h3 className="ar-danger">NOT in the copy: no other copy exists</h3><p className="muted">If you choose these, the only copy goes to the Trash, and it is gone for good when you empty it.</p><ul className="sp-files ar-only">{only.map(row)}</ul></>}
            {!plan.parts.length && <p>There is nothing left to free here.</p>}
            {chosen.has("originals") && plan.linksToOriginals > 0 && !chosen.has("workshop") && <p className="warn-box">{plan.linksToOriginals === 1 ? "1 link" : `${plan.linksToOriginals} links`} of the edit lead to the originals. To edit this video again you will have to bring the originals back to the same place.</p>}
            {lost.length > 0 && <label className="warn-box ar-sure"><input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} disabled={busy} /><span>I know that {lost.map((p) => `the ${RELEASE_TEXT[p.part].toLowerCase()}`).join(" and ")} ({formatSize(lost.reduce((n, p) => n + p.bytes, 0))}) {lost.length > 1 ? "have" : "has"} no other copy.</span></label>}
          </>
        )}
        {error && <p className="warn-box" role="alert">{error}</p>}
        {busy && <p className="muted" role="status">Checking the copy again before moving anything. With big files this takes minutes: keep the disk connected.</p>}
      </div>
      <footer className="modal-foot final-dialog">
        <button type="button" className="btn" onClick={onBack} disabled={busy}>Back</button>
        <button type="button" className="btn primary" onClick={free} disabled={busy || held || !picked.length || (lost.length > 0 && !sure)}>{busy ? "Checking…" : picked.length ? `Move ${formatSize(bytes)} to the Trash` : "Move to the Trash"}</button>
      </footer>
    </>
  );
}
