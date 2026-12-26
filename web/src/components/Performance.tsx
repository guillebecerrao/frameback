/**
 * EP-010 (BL-150): how the published videos do, compared by tag, project or network. Bars of one measure, each with its
 * value written; the rules that keep the numbers honest are in lib/performance.ts.
 */
import { useMemo } from "react";
import type { BoardResponse } from "@core/board";
import { PUBLISH_NETWORKS } from "@core/publish";
import type { DashFilters } from "../lib/dashboard";
import { ENOUGH, GROUPINGS, GROUPING_LABEL, MEASURES, MEASURE_LABEL, behind, compact, compare, oldestRead, performanceFilters, resultsOf, statOf, statText, totalViews, valueText, type Group, type Measure, type Panel } from "../lib/performance";
import { inText, networkName, sentence, shortWhen } from "../lib/publishTo";

const TOO_FEW = `fewer than ${ENOUGH}: too few to compare`;

export function Performance({ data, filters, search, now, onChange }: { data: BoardResponse; filters: DashFilters; search: URLSearchParams; now: number; onChange: (change: Record<string, string | null>) => void }) {
  const results = useMemo(() => resultsOf(data, filters), [data, filters]);
  const { by, measure } = performanceFilters(search, results);
  const panels = useMemo(() => compare(results, by, measure, now, data.projects), [results, by, measure, now, data.projects]);
  const total = totalViews(results);
  const read = oldestRead(data);

  if (!data.metrics) return <p className="dash-empty">There are no metrics here yet: this Frameback cannot read them from a publishing connection.</p>;
  if (!results.length) return <p className="dash-empty">No published video with these filters. It counts what was published from here, and the posts made elsewhere that you linked to a piece.</p>;
  const { asking, error } = data.gathering;
  return (
    <>
      {asking ? <p className="perf-now" role="status">Getting the latest numbers…</p>
        : error && <p className="perf-now" role="status">The provider could not be asked just now: {sentence(error)} These are the last numbers.</p>}
      <div className="perf-tiles">
        <div className="perf-tile"><span className="perf-label">Total views, all networks</span><b>{total.total === null ? "No data" : compact(total.total)}</b><span>{behind(total)}</span></div>
        {PUBLISH_NETWORKS.map((n) => {
          const mine = results.filter((r) => r.network === n);
          if (!mine.length) return null;
          const s = statOf(mine, "views", now);
          return <div key={n} className="perf-tile"><span className="perf-label">{networkName(n)}, median views</span><b>{valueText(s.median, "views")}</b><span>{behind(s)}{s.few && s.known > 0 && `; ${TOO_FEW}`}</span></div>;
        })}
      </div>
      <div className="perf-by">
        <label>Compare by <select value={by} onChange={(e) => onChange({ by: e.target.value })}>{GROUPINGS.map((g) => <option key={g} value={g}>{GROUPING_LABEL[g]}</option>)}</select></label>
        <label>Measure <select value={measure} onChange={(e) => onChange({ measure: e.target.value })}>{MEASURES.map((m) => <option key={m} value={m}>{MEASURE_LABEL[m]}</option>)}</select></label>
      </div>
      <p className="perf-how">
        Each bar is the median: half of those videos got more, half got less. {by === "network" ? "Each network counts in its own way. " : ""}
        {by !== "network" && by !== "project" ? "A video with several tags counts in each one. " : ""}
        Videos out for longer had more time to add up, so look at the days too (also a median). This tells what happened, not why.
        {read && ` Oldest numbers read ${inText(shortWhen(read, now))}.`}
      </p>
      <div className={`perf-nets${panels.length === 1 ? " is-one" : ""}`}>{panels.map((p) => <PanelView key={p.network ?? "all"} panel={p} measure={measure} />)}</div>
    </>
  );
}

function PanelView({ panel, measure }: { panel: Panel; measure: Measure }) {
  const enough = panel.groups.filter((g) => !g.few);
  const few = panel.groups.filter((g) => g.few);
  const max = Math.max(...enough.map((g) => g.median!), 0);
  const title = panel.network ? networkName(panel.network) : "Networks";
  const none = panel.groups.every((g) => g.known === 0);
  return (
    <section className="perf-net" aria-label={title}>
      <h3>{title}</h3>
      <span className="perf-meta">Median {MEASURE_LABEL[measure].toLowerCase()} per video</span>
      {none ? <p className="perf-few">No {MEASURE_LABEL[measure].toLowerCase()} known for these videos on {title}.</p> : (
        <>
          <ul>{enough.map((g) => <Row key={g.key} g={g} measure={measure} width={max > 0 ? (g.median! / max) * 100 : 0} />)}</ul>
          {few.length > 0 && <p className="perf-few">Fewer than {ENOUGH} videos: too few to compare</p>}
          <ul>{few.map((g) => <Row key={g.key} g={g} measure={measure} width={null} />)}</ul>
        </>
      )}
    </section>
  );
}

/** `width` null: no bar, so that nothing looks longer than something else. */
function Row({ g, measure, width }: { g: Group; measure: Measure; width: number | null }) {
  return (
    <li className={`perf-row${width === null ? " is-few" : ""}`}>
      <div className="perf-line"><span className="perf-name" title={g.label}>{g.label}</span><b>{valueText(g.median, measure)}</b></div>
      {width !== null && <div className="perf-bar" aria-hidden><i style={{ width: `${width}%` }} /></div>}
      <span className="perf-meta">{statText(g)}</span>
    </li>
  );
}
