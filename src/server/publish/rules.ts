/** Frameback's own checks before sending, from the provider's capabilities alone (the provider may add its own). Pure. */
import { PEOPLE_FIELDS, PUBLISH_OPTIONS, countChars, type ProviderAccounts, type ProviderCapabilities, type PublishDraft, type PublishProblem, type PublishSettings } from "../../core/index.js";

export interface RuleInput {
  draft: PublishDraft;
  settings: PublishSettings;
  accounts: ProviderAccounts;
  capabilities: ProviderCapabilities;
  video: { size: number; duration: number | null };
  now: number;
}

export function localProblems({ draft, settings, accounts, capabilities, video, now }: RuleInput): PublishProblem[] {
  const out: PublishProblem[] = [];
  const add = (account: string | null, code: string, message: string, blocking = true) => out.push({ account, code, message, blocking });

  if (capabilities.profiles && !settings.profile) add(null, "no_profile", "choose the profile this project publishes with");
  if (draft.when && Date.parse(draft.when) <= now) add(null, "past_date", "the date has already passed");
  const seen = new Set<string>();
  for (const t of draft.targets) {
    const problem = (code: string, message: string, blocking = true) => add(t.account, code, message, blocking);
    if (seen.has(t.account)) problem("repeated_account", "this account is there twice");
    seen.add(t.account);
    const [account, twin] = accounts.accounts.filter((a) => a.id === t.account);
    if (twin) {
      problem("ambiguous_account", "the provider gives this account in more than one network: Frameback cannot tell which one it is");
      continue;
    }
    if (!account) {
      problem("unknown_account", "this account is not in the connection");
      continue;
    }
    if (capabilities.profiles && account.profile !== settings.profile) problem("other_profile", "this account belongs to another profile");
    if (account.status === "reconnect") problem("reconnect", "connect this account again at the provider");
    const net = capabilities.networks.find((n) => n.network === account.network);
    if (!net) {
      problem("network_not_supported", "the provider does not publish on this network");
      continue;
    }
    if (countChars(t.text) > net.textMax) problem("text_too_long", `the text has ${countChars(t.text)} characters; at most ${net.textMax}`);
    if (net.titleMax === null && t.title) problem("no_title", "this network has no title", false);
    if (net.titleMax !== null && !t.title?.trim()) problem("title_required", "this network needs a title");
    if (net.titleMax !== null && countChars(t.title ?? "") > net.titleMax) problem("title_too_long", `the title has ${countChars(t.title ?? "")} characters; at most ${net.titleMax}`);
    if (draft.when && !net.schedule) problem("no_schedule", "this network cannot be scheduled");
    if (draft.cover && !net.cover.includes(draft.cover.kind)) problem("cover_not_supported", "this network does not take this kind of cover: it will choose its own", false);
    if (net.maxBytes !== null && video.size > net.maxBytes) problem("file_too_large", "the video is too large for this network");
    if (net.maxDuration !== null && video.duration === null) problem("duration_unknown", `the duration could not be read; this network takes up to ${net.maxDuration} s`, false);
    if (net.maxDuration !== null && video.duration !== null && video.duration > net.maxDuration) problem("too_long", `the video lasts ${Math.ceil(video.duration)} s; at most ${net.maxDuration}`);
    for (const [id, value] of Object.entries(t.options)) {
      const opt = net.options.find((o) => o.id === id);
      if (!opt) {
        problem("unknown_option", `this network has no option '${id}'`);
        continue;
      }
      const values: readonly string[] | null = opt.values ?? PUBLISH_OPTIONS[opt.id];
      if (values ? !values.includes(String(value)) : typeof value !== "boolean") problem("invalid_option", `'${id}' has an invalid value`);
    }
    for (const id of PEOPLE_FIELDS) {
      const users = t[id] ?? [];
      const max = net.people?.find((p) => p.id === id)?.max;
      const what = id === "collaborators" ? "collaborators" : "tagged people";
      if (!users.length) continue;
      if (max === undefined) problem("people_not_supported", `the provider does not send ${what} to this network`);
      else if (users.length > max) problem("too_many_people", `there are ${users.length} ${what}; at most ${max}`);
      if (new Set(users).size < users.length) problem("repeated_person", `somebody is twice in the ${what}`);
    }
    for (const o of net.options) {
      if (o.confirm && t.options[o.id] !== true) problem("confirmation_required", `this network needs you to confirm '${o.id}'`);
      else if (o.required && t.options[o.id] === undefined) problem("option_required", `choose '${o.id}' for this network`);
    }
  }
  return out;
}
