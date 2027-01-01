// One case per row of the table of cinatra#7706, and the cases in which the
// status cannot be read. Every result is compared whole.
import { describe, expect, it } from "vitest";

import { marketplaceSection, type MarketplaceSection, type MarketplaceSectionFacts } from "../marketplace-section-model";

const MARKET = "https://market.example";
const PRODUCT = `${MARKET}/product/foo/`;

const facts = (part: Partial<MarketplaceSectionFacts> = {}): MarketplaceSectionFacts => ({
  packageName: "@acme/foo",
  installedVersion: "1.0.0",
  canBeSubmitted: true,
  vendor: "approved",
  vendorAccountUrl: `${MARKET}/account/`,
  sending: false,
  notArrived: null,
  marketplaceUrl: MARKET,
  listIsComplete: true,
  ...part,
});

const row = (part: Record<string, unknown> = {}) => ({
  namespace: "@acme",
  extension_name: "foo",
  version: "1.0.0",
  status: "pending",
  submitted_at: "2026-03-01 10:00:00",
  state: "submitted",
  since: "2026-03-01 10:00:00",
  url: PRODUCT,
  ...part,
});

const attempt = (part: Record<string, unknown> = {}) => ({
  namespace: "@acme",
  extension_name: "foo",
  version: "1.0.0",
  status: "rejected",
  submitted_at: "2026-03-05 09:30:00",
  ...part,
});

const answer = (submissions: unknown[] = [], attempts: unknown[] = []) => ({ submissions, attempts });

const section = (part: Partial<MarketplaceSection>): MarketplaceSection => ({
  status: null,
  button: null,
  link: null,
  cannotBePublished: false,
  ...part,
});

const open = (url: string) => ({ to: "marketplace" as const, url });
const START = open(`${MARKET}/`);
const UNREADABLE = section({ link: START });

const shown = (
  state: NonNullable<MarketplaceSection["status"]>["state"],
  date = "2026-03-01T10:00:00Z",
  dateLabel: NonNullable<MarketplaceSection["status"]>["dateLabel"] = "Submitted on",
  version = "1.0.0",
) => ({ version, state, dateLabel, date });

describe("marketplaceSection: the rows of the table", () => {
  it("never submitted: nothing shown, the button", () => {
    const other = row({ extension_name: "bar" });
    expect(marketplaceSection(answer([other], [attempt({ namespace: "@other" })]), facts())).toStrictEqual(
      section({ button: "publish" }),
    );
  });

  it("not connected: button muted, link to connect", () => {
    expect(marketplaceSection(answer([row()]), facts({ vendor: "not-connected", sending: true }))).toStrictEqual(
      section({ button: "muted", link: { to: "connect" } }),
    );
  });

  it("vendor waits or is suspended: button muted, link to the vendor account", () => {
    expect(marketplaceSection(answer([row()]), facts({ vendor: "waiting", sending: true }))).toStrictEqual(
      section({ button: "muted", link: open(`${MARKET}/account/`) }),
    );
  });

  it("being sent: muted as submitting", () => {
    expect(marketplaceSection(answer([row()]), facts({ sending: true }))).toStrictEqual(
      section({ button: "submitting" }),
    );
  });

  it("refused at once: Rejected, with the attempt's date and the extension's address", () => {
    const older = row({ state: "online", status: "promoted", since: "2026-03-02 00:00:00" });
    expect(marketplaceSection(answer([older], [attempt()]), facts())).toStrictEqual(
      section({ status: shown("Rejected", "2026-03-05T09:30:00Z"), button: "publish", link: open(PRODUCT) }),
    );
  });

  it("refused at once without any submission: the start page", () => {
    expect(marketplaceSection(answer([], [attempt()]), facts())).toStrictEqual(
      section({ status: shown("Rejected", "2026-03-05T09:30:00Z"), button: "publish", link: START }),
    );
  });

  it("nothing arrived: Not submitted, Attempted on, the start page", () => {
    const notArrived = { version: "1.1.0", attemptedAt: "2026-03-07T12:00:00.500Z" };
    expect(marketplaceSection(answer([row()], [attempt()]), facts({ notArrived }))).toStrictEqual(
      section({
        status: shown("Not submitted", "2026-03-07T12:00:00Z", "Attempted on", "1.1.0"),
        button: "publish",
        link: START,
      }),
    );
  });

  it.each([
    ["submitted", "Submitted"],
    ["pending_review", "Pending review"],
  ] as const)("%s: status, Submitted on and the link, no button", (state, word) => {
    const stored = row({ state, since: "2026-03-09 00:00:00" });
    expect(marketplaceSection(answer([stored]), facts())).toStrictEqual(
      section({ status: shown(word), link: open(PRODUCT) }),
    );
  });

  it.each([
    ["changes_needed", "Changes needed"],
    ["declined", "Declined"],
    ["draft", "Draft"],
  ] as const)("%s: the button and the link", (state, word) => {
    const stored = row({ state, since: "2026-03-09 00:00:00" });
    expect(marketplaceSection(answer([stored]), facts())).toStrictEqual(
      section({ status: shown(word), button: "publish", link: open(PRODUCT) }),
    );
  });

  it("online: Published on the date of the state, the link", () => {
    const stored = row({ state: "online", status: "promoted", since: "2026-03-04 08:00:00" });
    expect(marketplaceSection(answer([stored]), facts())).toStrictEqual(
      section({ status: shown("Online", "2026-03-04T08:00:00Z", "Published on"), link: open(PRODUCT) }),
    );
  });

  it("cannot be published: the sentence and a muted button", () => {
    expect(marketplaceSection(answer([row()]), facts({ canBeSubmitted: false, vendor: "not-connected" }))).toStrictEqual(
      section({ button: "muted", cannotBePublished: true }),
    );
  });
});

describe("marketplaceSection: the button for a newer version", () => {
  it.each(["submitted", "pending_review", "online"])("%s with a newer installed version offers it", (state) => {
    expect(marketplaceSection(answer([row({ state })]), facts({ installedVersion: "1.0.1" })).button).toBe("publish");
  });

  it("an older installed version offers none", () => {
    const stored = row({ state: "online", version: "2.0.0" });
    expect(marketplaceSection(answer([stored]), facts()).button).toBe(null);
  });
});

describe("marketplaceSection: which entry is the newest", () => {
  const second = row({ version: "2.0.0", submitted_at: "2026-03-02 10:00:00", state: "declined" });
  const declined = section({
    status: shown("Declined", "2026-03-02T10:00:00Z", "Submitted on", "2.0.0"),
    button: "publish",
    link: open(PRODUCT),
  });

  it("the latest submission time, in any order of the list", () => {
    expect(marketplaceSection(answer([row(), second]), facts())).toStrictEqual(declined);
    expect(marketplaceSection(answer([second, row()]), facts())).toStrictEqual(declined);
  });

  it("an attempt older than the submission is not shown", () => {
    const old = attempt({ submitted_at: "2026-03-01 09:00:00" });
    expect(marketplaceSection(answer([second], [old]), facts())).toStrictEqual(declined);
  });

  it("a superseded submission of the same second is not the newest", () => {
    const gone = row({ status: "superseded", submitted_at: second.submitted_at, state: null, since: null, url: null });
    expect(marketplaceSection(answer([gone, second]), facts())).toStrictEqual(declined);
  });

  it("an attempt of the same second comes before the submission", () => {
    const same = attempt({ submitted_at: second.submitted_at });
    expect(marketplaceSection(answer([second], [same]), facts()).status?.state).toBe("Rejected");
  });

  it("a submission of the same second comes before a send that did not arrive", () => {
    const notArrived = { version: "2.0.0", attemptedAt: "2026-03-02T10:00:00.900Z" };
    expect(marketplaceSection(answer([second]), facts({ notArrived }))).toStrictEqual(declined);
  });

  it("two submissions of the same second cannot be ordered", () => {
    const twin = row({ version: "3.0.0", submitted_at: second.submitted_at });
    expect(marketplaceSection(answer([second, twin]), facts())).toStrictEqual(UNREADABLE);
  });

  it("the package name is compared without regard to letter case", () => {
    expect(marketplaceSection(answer([second]), facts({ packageName: "@acme/Foo" }))).toStrictEqual(declined);
  });
});

describe("marketplaceSection: the status cannot be read", () => {
  const without = (key: string, from: Record<string, unknown> = row()) =>
    Object.fromEntries(Object.entries(from).filter(([name]) => name !== key));

  it.each([
    ["no answer", null],
    ["a text", "submissions"],
    ["no submissions", { attempts: [] }],
    ["no attempts", { submissions: [] }],
    ["attempts that are no list", { submissions: [], attempts: null }],
    ["a row that is no object", answer([null])],
    ["a row without namespace", answer([without("namespace")])],
    ["a row without name", answer([without("extension_name")])],
    ["a row without version", answer([without("version")])],
    ["a row without status", answer([without("status")])],
    ["a row without submission time", answer([without("submitted_at")])],
    ["a time in another form", answer([row({ submitted_at: "2026-03-01T10:00:00" })])],
    ["a day that does not exist", answer([row({ submitted_at: "2026-02-31 10:00:00" })])],
    ["no state", answer([without("state")])],
    ["a state that cannot be told", answer([row({ state: null })])],
    ["an unknown state", answer([row({ state: "archived" })])],
    ["a state named like an object member", answer([row({ state: "constructor" })])],
    ["no since", answer([without("since")])],
    ["a since that is no time", answer([row({ since: "yesterday" })])],
    ["online without its date", answer([row({ state: "online", since: null })])],
    ["no url", answer([without("url")])],
    ["an http address", answer([row({ url: "http://market.example/product/foo/" })])],
    ["another host", answer([row({ url: "https://market.example.evil.test/product/foo/" })])],
    ["an address with a user", answer([row({ url: "https://user@market.example/product/foo/" })])],
    ["a text that is no address", answer([row({ url: "/product/foo/" })])],
    ["an empty address", answer([row({ url: "" })])],
    ["an attempt with another status", answer([], [attempt({ status: "pending" })])],
    ["an attempt with a wrong address beside it", answer([row({ url: "https://evil.test/" })], [attempt()])],
    ["superseded submissions alone", answer([row({ status: "superseded", state: null })])],
  ])("%s", (_name, given) => {
    expect(marketplaceSection(given, facts())).toStrictEqual(UNREADABLE);
  });

  it.each([
    ["submitted", "Submitted", null],
    ["declined", "Declined", "publish"],
  ] as const)("%s without an address: the start page", (state, word, button) => {
    expect(marketplaceSection(answer([row({ state, url: null, since: null })]), facts())).toStrictEqual(
      section({ status: shown(word), button, link: START }),
    );
  });

  it("an unknown vendor state", () => {
    expect(marketplaceSection(answer([row()]), facts({ vendor: "unknown" }))).toStrictEqual(UNREADABLE);
  });

  it("an incomplete list that does not name the extension", () => {
    expect(marketplaceSection(answer([], [attempt()]), facts({ listIsComplete: false }))).toStrictEqual(UNREADABLE);
  });

  it("an incomplete list that names it is enough", () => {
    expect(marketplaceSection(answer([row()]), facts({ listIsComplete: false })).status?.state).toBe("Submitted");
  });

  it("an attempt time of this instance that is no time", () => {
    const notArrived = { version: "1.0.0", attemptedAt: "soon" };
    expect(marketplaceSection(answer(), facts({ notArrived }))).toStrictEqual(UNREADABLE);
  });

  it("no link when the configured marketplace is not an https address", () => {
    const insecure = facts({ marketplaceUrl: "http://localhost:8080" });
    expect(marketplaceSection(null, insecure)).toStrictEqual(section({}));
  });

  it.each([null, "https://evil.test/account/"])("vendor account address %s: the start page", (vendorAccountUrl) => {
    const waiting = facts({ vendor: "waiting", vendorAccountUrl });
    expect(marketplaceSection(null, waiting)).toStrictEqual(section({ button: "muted", link: START }));
  });
});
