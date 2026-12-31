// The rows of the section "Marketplace" on an extension's settings page
// (cinatra#7706), as a pure function: the marketplace's own answer to "list my
// submissions" plus what this instance knows by itself, in; what the section
// shows, out. No screen calls it yet.
//
// Anything the answer does not say clearly reads as "the status cannot be read".
// Why a submission was refused is not part of any type here.

import { comparePluginVersions } from "@cinatra-ai/registries/src/version-compare";

/** @internal Until the settings page calls the function, only its tests use these. */
export type MarketplaceStatusWord =
  | "Rejected"
  | "Not submitted"
  | "Submitted"
  | "Pending review"
  | "Changes needed"
  | "Declined"
  | "Draft"
  | "Online";

/** @internal */
export type MarketplaceSection = {
  status: {
    version: string;
    state: MarketplaceStatusWord;
    dateLabel: "Submitted on" | "Attempted on" | "Published on";
    /** UTC, ISO 8601. */
    date: string;
  } | null;
  /** "Publish on marketplace": live, muted, muted as "Submitting…", or absent. */
  button: "publish" | "muted" | "submitting" | null;
  /** "Connect to marketplace", or "Open on marketplace" at `url`. */
  link: { to: "connect" } | { to: "marketplace"; url: string } | null;
  /** The sentence that says this extension cannot be published. */
  cannotBePublished: boolean;
};

/** @internal */
export type MarketplaceSectionFacts = {
  /** "@scope/name". */
  packageName: string;
  installedVersion: string;
  /** Whether the installed version can be submitted at all. */
  canBeSubmitted: boolean;
  /** `waiting` covers a vendor that waits for approval or is suspended. */
  vendor: "not-connected" | "waiting" | "approved" | "unknown";
  /** The vendor account on the marketplace, when known. */
  vendorAccountUrl: string | null;
  sending: boolean;
  /** A send of this extension from which nothing arrived. */
  notArrived: { version: string; attemptedAt: string } | null;
  /** The address of the configured marketplace. */
  marketplaceUrl: string;
  /** False when the answer may not carry all of the vendor's submissions. */
  listIsComplete: boolean;
};

type Json = Record<string, unknown>;

type Entry = { row: Json; version: string; time: number; kind: "submission" | "refused" | "not-arrived" };

/** On the same second an accepted send has removed the refused one, so the refused one is later. */
const RANK_ON_A_TIE: Record<Entry["kind"], number> = { refused: 2, submission: 1, "not-arrived": 0 };

const STATE_WORDS: ReadonlyMap<unknown, MarketplaceStatusWord> = new Map([
  ["submitted", "Submitted"],
  ["pending_review", "Pending review"],
  ["changes_needed", "Changes needed"],
  ["declined", "Declined"],
  ["draft", "Draft"],
  ["online", "Online"],
]);

/** The states that offer the button for the version they show, not only for a newer one. */
const MAY_SEND_AGAIN: ReadonlySet<MarketplaceStatusWord> = new Set([
  "Rejected",
  "Not submitted",
  "Changes needed",
  "Declined",
  "Draft",
]);

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** The marketplace writes `YYYY-MM-DD HH:MM:SS` in UTC. */
function marketplaceTime(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return null;
  const iso = `${value.replace(" ", "T")}.000Z`;
  const time = Date.parse(iso);
  // A day that does not exist is moved to another one by the parser.
  return Number.isNaN(time) || new Date(time).toISOString() !== iso ? null : time;
}

const asDate = (time: number): string => new Date(time).toISOString().replace(".000Z", "Z");

/** `value` when it is an https address of the configured marketplace. */
function marketplaceLink(value: unknown, marketplaceUrl: string): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
    return url.host === new URL(marketplaceUrl).host ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The entries of this package, newest first; `null` when the answer cannot be
 * read. A superseded submission is left out: another one took its place.
 */
function entriesOf(answer: unknown, facts: MarketplaceSectionFacts): Entry[] | null {
  if (!isObject(answer) || !Array.isArray(answer.submissions) || !Array.isArray(answer.attempts)) return null;
  // The marketplace keeps the scope as "@scope" and the name in lower case.
  const wanted = facts.packageName.toLowerCase();
  const entries: Entry[] = [];
  let listed = false;
  for (const [kind, rows] of [
    ["submission", answer.submissions],
    ["refused", answer.attempts],
  ] as const) {
    for (const row of rows as unknown[]) {
      if (!isObject(row) || !isText(row.namespace) || !isText(row.extension_name)) return null;
      if (`${row.namespace}/${row.extension_name}`.toLowerCase() !== wanted) continue;
      const time = marketplaceTime(row.submitted_at);
      if (!isText(row.version) || !isText(row.status) || time === null) return null;
      if (kind === "refused" && row.status !== "rejected") return null;
      if (kind === "submission") {
        listed = true;
        if (row.status === "superseded") continue;
      }
      entries.push({ row, version: row.version, time, kind });
    }
  }
  // An older submission of this package may be further down the list. A newer one cannot: the
  // marketplace sends the newest first.
  if (!listed && !facts.listIsComplete) return null;
  // Superseded submissions alone: the one that took their place is not here.
  if (listed && !entries.some((entry) => entry.kind === "submission")) return null;
  if (facts.notArrived) {
    const time = Date.parse(facts.notArrived.attemptedAt);
    if (Number.isNaN(time)) return null;
    // The marketplace counts whole seconds.
    entries.push({ row: {}, version: facts.notArrived.version, time: time - (time % 1000), kind: "not-arrived" });
  }
  return entries.sort((a, b) => b.time - a.time || RANK_ON_A_TIE[b.kind] - RANK_ON_A_TIE[a.kind]);
}

/**
 * The section for one extension.
 *
 * The newest entry is the one with the latest submission or attempt time. On the
 * same second a refused attempt comes before a submission, and a submission
 * before a send that did not arrive. Two submissions of the same second cannot
 * be ordered: the status cannot be read.
 *
 * @param answer the marketplace's answer to "list my submissions", as received;
 *   `null` when there is none.
 * @internal Until the settings page calls it, only its tests do.
 */
export function marketplaceSection(answer: unknown, facts: MarketplaceSectionFacts): MarketplaceSection {
  const section = (part: Partial<MarketplaceSection>): MarketplaceSection => ({
    status: null,
    button: null,
    link: null,
    cannotBePublished: false,
    ...part,
  });
  const linkTo = (value: unknown): MarketplaceSection["link"] => {
    const url = marketplaceLink(value, facts.marketplaceUrl);
    return url === null ? null : { to: "marketplace", url };
  };
  const startPage = (): MarketplaceSection["link"] => linkTo(facts.marketplaceUrl);
  const unreadable = () => section({ link: startPage() });

  if (!facts.canBeSubmitted) return section({ button: "muted", cannotBePublished: true });
  if (facts.vendor === "not-connected") return section({ button: "muted", link: { to: "connect" } });
  if (facts.vendor === "waiting") return section({ button: "muted", link: linkTo(facts.vendorAccountUrl) ?? startPage() });
  if (facts.sending) return section({ button: "submitting" });
  if (facts.vendor !== "approved") return unreadable();

  const entries = entriesOf(answer, facts);
  if (entries === null) return unreadable();
  const [newest, next] = entries;
  if (!newest) return section({ button: "publish" });
  if (newest.kind === "submission" && next?.kind === "submission" && next.time === newest.time) return unreadable();

  let state: MarketplaceStatusWord;
  let dateLabel: NonNullable<MarketplaceSection["status"]>["dateLabel"] = "Submitted on";
  let date = newest.time;
  let link: MarketplaceSection["link"] = null;
  if (newest.kind === "not-arrived") {
    state = "Not submitted";
    dateLabel = "Attempted on";
  } else if (newest.kind === "refused") {
    state = "Rejected";
    // A refused attempt has no address; the extension's own, if any, stands on its submissions.
    const address = entries.find((entry) => entry.kind === "submission" && entry.row.url != null)?.row.url;
    if (address !== undefined) {
      link = linkTo(address);
      if (link === null) return unreadable();
    }
  } else {
    const { state: told, since, url } = newest.row;
    const word = STATE_WORDS.get(told);
    const sinceTime = marketplaceTime(since);
    if (word === undefined || (since !== null && sinceTime === null)) return unreadable();
    state = word;
    if (url !== null) {
      link = linkTo(url);
      if (link === null) return unreadable();
    }
    if (word === "Online") {
      if (sinceTime === null) return unreadable();
      dateLabel = "Published on";
      date = sinceTime;
    }
  }

  const newer = comparePluginVersions(facts.installedVersion, newest.version) === "installed-newer";
  return section({
    status: { version: newest.version, state, dateLabel, date: asDate(date) },
    button: MAY_SEND_AGAIN.has(state) || newer ? "publish" : null,
    // Every row with a status has a link. The marketplace gives no address for a refused attempt, nor
    // for a product that is not public and shows no version: the start page stands in.
    link: link ?? startPage(),
  });
}
