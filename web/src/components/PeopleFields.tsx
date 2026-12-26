/** Collaborators and tagged people of one network (BL-143), folded: whoever does not use them only sees one line. */
import { useState } from "react";
import type { NetworkCapabilities, PeopleField, PublishNetwork } from "@core/publish";
import { atNames, PEOPLE_LABELS, recentPeople, settleField, usedPeople, type People } from "../lib/publishPeople";

/** `place`: where the last users are remembered. `reviewed`: what the last review found wrong in here. */
export function PeopleFields({ network, limits, people, place, reviewed, onChange }: {
  network: PublishNetwork;
  limits: NonNullable<NetworkCapabilities["people"]>;
  people: People;
  place: string;
  reviewed: string[];
  onChange: (p: People) => void;
}) {
  const [open, setOpen] = useState(false);
  const [recent] = useState(() => recentPeople(place));
  const count = usedPeople(people).length;
  return (
    <details className="pt-more" data-people={network} open={open || reviewed.length > 0} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{limits.map(({ id }, i) => (i ? PEOPLE_LABELS[id].ask.toLowerCase() : PEOPLE_LABELS[id].ask)).join(" or ")}{count ? ` (${count})` : ""}</summary>
      <div className="pt-people">
        {limits.map(({ id, max }) => <PeopleInput key={id} id={id} max={max} network={network} people={people} recent={recent} reviewed={reviewed} onChange={onChange} />)}
      </div>
    </details>
  );
}

function PeopleInput({ id, max, network, people, recent, reviewed, onChange }: { id: PeopleField; max: number; network: PublishNetwork; people: People; recent: string[]; reviewed: string[]; onChange: (p: People) => void }) {
  const [tried, setTried] = useState(false);
  const list = people[id] ?? [];
  const typed = people.typed?.[id] ?? "";
  const { ask, note } = PEOPLE_LABELS[id];
  const full = list.length >= max;
  const wrong = settleField(people, id, network, max).problem;
  const problem = wrong && (tried || reviewed.includes(wrong)) ? wrong : null;
  const set = (users: string[], text = typed) => onChange({ ...people, [id]: users, typed: { ...people.typed, [id]: text } });
  const take = (text: string) => {
    setTried(true);
    onChange(settleField({ ...people, typed: { ...people.typed, [id]: text } }, id, network, max).people);
  };
  const write = (text: string) => {
    if (/[\s,;]/.test(text.trimStart())) return take(text); // a space or a comma ends a user, and a pasted list has them
    setTried(false);
    set(list, text);
  };
  const part = typed.replace(/^@+/, "").toLowerCase();
  const offered = full ? [] : recent.filter((u) => !list.includes(u) && u.includes(part)).slice(0, 5);
  return (
    <div className="pt-person-field" role="group" aria-label={ask} data-people-field={id}>
      <label className="pt-field">
        <span>{ask} <span className="muted">(optional, up to {max})</span></span>
        {(!full || typed.trim()) && (
          <span className="pt-person-add">
            <input type="text" value={typed} placeholder="@user or profile link" autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} enterKeyHint="done"
              onChange={(e) => write(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); take(typed); } }} />
            <button type="button" className="btn" disabled={!typed.trim()} onClick={() => take(typed)}>Add</button>
          </span>
        )}
      </label>
      {problem && <p className="pt-problem" role="alert">{problem}</p>}
      {list.length > 0 && (
        <ul className="pt-persons">
          {list.map((u) => <li key={u}><button type="button" className="btn" aria-label={`Take out @${u}`} onClick={() => set(list.filter((x) => x !== u))}>@{u} <span aria-hidden="true">×</span></button></li>)}
        </ul>
      )}
      {offered.length > 0 && (
        <div className="pt-persons" data-people-recent><span className="pt-note">Used before:</span> {offered.map((u) => <button key={u} type="button" className="btn" onClick={() => set([...list, u], "")}>+ @{u}</button>)}</div>
      )}
      {note && <p className="pt-note">{note}</p>}
    </div>
  );
}

/** Who goes, or went, in a publication. `left`: the ones the network left out, which are told apart. */
export function PeopleOf({ collaborators = [], userTags = [], left = [] }: { collaborators?: string[]; userTags?: string[]; left?: string[] }) {
  const rows = ([["collaborators", collaborators.filter((u) => !left.includes(u))], ["userTags", userTags]] as const).filter(([, users]) => users.length);
  return rows.length ? <p className="pt-chosen" data-people-of>{rows.map(([id, users]) => <span key={id}>{PEOPLE_LABELS[id].said}: <strong>{atNames(users)}</strong></span>)}</p> : null;
}
