/**
 * Collaborators and tagged people of a publication (BL-143): from what a person types or pastes to the users that are sent, and
 * the last ones used, which are only suggested. Where they exist and how many fit is what the provider declares. No DOM (publishPeople.test.ts).
 */
import { PEOPLE_FIELDS, USERNAME, userIn, type NetworkCapabilities, type PeopleField, type PublishNetwork } from "@core/publish";
import type { KeyValueStore } from "./layout";

/** Of one network. `typed`: what is in each field and is not in its list yet. */
export type People = Partial<Record<PeopleField, string[]>> & { typed?: Partial<Record<PeopleField, string>> };
type Limits = NonNullable<NetworkCapabilities["people"]>;

export const PEOPLE_LABELS: Record<PeopleField, { ask: string; said: string; note: string }> = {
  collaborators: { ask: "Invite collaborators", said: "Collaborators", note: "They need a public Business or Creator account, and must accept the invitation." },
  userTags: { ask: "Tag people", said: "Tagged", note: "" },
};
export const atNames = (users: readonly string[]): string => users.map((u) => `@${u}`).join(", ");

/** Adds the users in `text`. `wrong`: what is not one, as it was written. `over`: some did not fit. */
export function addPeople(list: readonly string[], text: string, network: PublishNetwork, max: number): { list: string[]; wrong: string[]; over: boolean } {
  const out = { list: [...list], wrong: [] as string[], over: false };
  for (const word of text.split(/[\s,;]+/).filter(Boolean)) {
    const user = userIn(network, word);
    if (!user) out.wrong.push(word);
    else if (out.list.includes(user)) continue;
    else if (out.list.length >= max) out.over = true;
    else out.list.push(user);
  }
  return out;
}

/** Takes what is written in one field into its list. With something wrong it stays written, with the reason, and nothing is lost. */
export function settleField(people: People, id: PeopleField, network: PublishNetwork, max: number): { people: People; problem: string | null } {
  const text = people.typed?.[id] ?? "";
  if (!text.trim()) return { people, problem: null };
  const { list, wrong, over } = addPeople(people[id] ?? [], text, network, max);
  if (over) return { people, problem: `${PEOPLE_LABELS[id].ask}: at most ${max}. Take one out first.` };
  return {
    people: { ...people, [id]: list, typed: { ...people.typed, [id]: wrong.join(" ") } },
    problem: wrong.length ? `${PEOPLE_LABELS[id].ask}: “${wrong.join(" ")}” is not a user. Write @user, or paste the link of the profile.` : null,
  };
}

/** The same for every field of a network, before reviewing. */
export function settlePeople(people: People, network: PublishNetwork, limits: Limits): { people: People; problems: string[] } {
  const problems: string[] = [];
  for (const { id, max } of limits) {
    const next = settleField(people, id, network, max);
    people = next.people;
    if (next.problem) problems.push(next.problem);
  }
  return { people, problems };
}

/** What goes in the request: only what the network takes, and nothing at all for an empty list. */
export function peopleToSend(people: People | undefined, limits: NetworkCapabilities["people"]): Partial<Record<PeopleField, string[]>> {
  return Object.fromEntries((limits ?? []).flatMap(({ id }) => (people?.[id]?.length ? [[id, people[id]]] : [])));
}
export const usedPeople = (people: People | undefined): string[] => [...new Set(PEOPLE_FIELDS.flatMap((id) => people?.[id] ?? []))];

// ------------------------------------------------- the last ones, in this browser ----

const KEPT = 12;
const keyOf = (place: string) => `frameback.publish.people.${place}`;
const browser = (): KeyValueStore | null => { try { return localStorage; } catch { return null; } };
/** Each brand has its own: the connection, the profile and the network. */
export const peoplePlace = (connection: string, profile: string | null, network: PublishNetwork): string => [connection, profile ?? "", network].join("|");

export function recentPeople(place: string, store: KeyValueStore | null = browser()): string[] {
  try {
    const v: unknown = JSON.parse(store?.getItem(keyOf(place)) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && USERNAME.test(x)).slice(0, KEPT) : [];
  } catch {
    return [];
  }
}

export function rememberPeople(place: string, users: string[], store: KeyValueStore | null = browser()): void {
  if (!users.length) return;
  try { store?.setItem(keyOf(place), JSON.stringify([...new Set([...users, ...recentPeople(place, store)])].slice(0, KEPT))); } catch { /* storage unavailable */ }
}
