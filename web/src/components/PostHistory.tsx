/**
 * How a published post went, reading by reading (BL-152): its age at each one, the marks that were missed and the stretches
 * without readings. What is not known is a dash, never a 0.
 */
import { useEffect, useState } from "react";
import type { HistoryTargetView, PieceHistory } from "@core/history";
import type { PostNumbers } from "@core/publish";
import { api } from "../api/client";
import { historyRows, type HistoryRow } from "../lib/history";
import { numberText } from "../lib/metrics";
import { networkName, shortWhen } from "../lib/publishTo";

/** Read again when `watch` changes; null = nothing of this piece is out. */
export function useHistory(project: string, piece: string, watch: string | null): PieceHistory | null {
  const [data, setData] = useState<PieceHistory | null>(null);
  useEffect(() => {
    let live = true;
    // without an answer of our own server, what was on screen stays
    if (watch !== null) void api.publishHistory(project, piece).then((d) => { if (live) setData(d); }, () => undefined);
    return () => { live = false; };
  }, [project, piece, watch]);
  return data?.path === project && data.piece === piece ? data : null;
}

export const historyIn = (data: PieceHistory | null, publication: string, t: { account: string; network: string }): HistoryTargetView | undefined =>
  data?.posts.find((p) => p.publication === publication)?.targets.find((x) => x.account === t.account && x.network === t.network);

const COLUMNS: [keyof PostNumbers, string][] = [["views", "Views"], ["likes", "Likes"], ["comments", "Comments"], ["shares", "Shares"], ["saves", "Saves"], ["averageWatch", "Avg. watch"]];

export function PostHistory({ h, now }: { h: HistoryTargetView; now: number }) {
  const [open, setOpen] = useState(false);
  const rows = historyRows(h);
  const n = h.readings.length;
  return (
    <div className="ph" data-history>
      <button type="button" className="btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide history" : `History (${n} ${n === 1 ? "reading" : "readings"})`}</button>
      {open && <HistoryTable h={h} rows={rows} now={now} />}
    </div>
  );
}

export function HistoryTable({ h, rows, now }: { h: HistoryTargetView; rows: HistoryRow[]; now: number }) {
  // a column that this network never gives only takes room
  const columns = COLUMNS.filter(([key]) => h.readings.some((r) => r.numbers[key] !== null));
  return (
    <>
      {!h.publishedAt && <p className="ps-text">The provider has not said when this went out, so the age of its numbers is not known.</p>}
      {!rows.length && <p className="ps-text">The first reading is taken one day after it went out, while Frameback is running.</p>}
      {rows.length > 0 && (
        <div className="ph-scroll" tabIndex={0} role="region" aria-label={`History on ${networkName(h.network)}`}>
          <table>
            <thead><tr><th scope="col">Age</th>{columns.map(([key, label]) => <th key={key} scope="col">{label}</th>)}</tr></thead>
            <tbody>
              {rows.map((r) => r.kind === "reading" ? (
                <tr key={r.r.at} className={r.r.mark === null ? undefined : "ph-mark"} data-mark={r.r.mark ?? undefined}>
                  <th scope="row">
                    <span>{r.label}</span>
                    {r.late && <span className="ph-late">{r.late}</span>}
                    <span className="ph-when">{shortWhen(r.r.at, now)}</span>
                    {r.r.recovered && <span className="ph-when">Recovered</span>}
                  </th>
                  {columns.map(([key]) => <td key={key}>{r.r.numbers[key] === null ? <span title="Not available">–</span> : numberText(key, r.r.numbers[key]!)}</td>)}
                </tr>
              ) : (
                <tr key={r.text} className="ph-gap" data-gap={r.kind}><th scope="row" colSpan={columns.length + 1}><span>{r.text}</span></th></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {h.readings.some((r) => r.recovered) && <p className="muted small">Recovered: taken by the provider on that date, and collected by Frameback later.</p>}
    </>
  );
}

/** What could not be read, and the way to take everything out. */
export function HistoryFoot({ data }: { data: PieceHistory }) {
  return (
    <>
      {data.unreadable.length > 0 && (
        <p className="warn-box" data-history-unreadable>
          The saved history of {data.unreadable.length === 1 ? "one post" : `${data.unreadable.length} posts`} of this piece cannot be read ({data.unreadable[0]}.json). The file was left as it is, and no readings are added to it until it is fixed on the computer.
        </p>
      )}
      <div className="ps-numbers-foot" data-history-export>
        <p className="muted small">The export has the history of every project: results, dates, accounts, connection names, tags, hashtags and what each post was like. Not the texts, the videos or any key.</p>
        <a className="btn" href="/api/publish/history.csv" download="frameback-results-history.csv">Export history (CSV)</a>
      </div>
    </>
  );
}
