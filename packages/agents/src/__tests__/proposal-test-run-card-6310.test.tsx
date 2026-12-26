import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// cinatra#6310 — the approval screen offers the test run of the private test
// install: a card (title, badge, the statement of who it is installed for and
// that outside writes wait for a release) whose button opens the ordinary run
// start of that install; without a test install an alert says so. Composed of
// specified components only (card, badge, button, alert).

// The module is imported inside each test, so before the fix the test fails
// with its load error.
// red-first-expect: Cannot find module
const card = () => import("../proposal-test-run-card");

const REQUEST = { id: "req-1", orgId: "org-lantern" };
const RECORD = {
  requestId: "req-1",
  orgId: "org-lantern",
  packageName: "@fixture-ns/lantern-notes-agent",
  packageVersion: "0.1.0",
};

describe("the test run card on the approval screen (cinatra#6310)", () => {
  it("opens the ordinary run start of the test install", async () => {
    const { ProposalTestRunPanel, proposalTestRunView } = await card();
    const view = proposalTestRunView(REQUEST, RECORD);
    expect(view).toEqual({
      kind: "installed",
      packageName: "@fixture-ns/lantern-notes-agent",
      packageVersion: "0.1.0",
      runHref: "/agents/fixture-ns/lantern-notes-agent/new",
    });
    const html = renderToStaticMarkup(<ProposalTestRunPanel view={view} />);
    expect(html).toContain('data-slot="card"');
    expect(html).toContain('data-slot="badge"');
    expect(html).toContain("Private test install");
    expect(html).toContain("Version 0.1.0 is installed for its creator and the administrators only.");
    expect(html).toContain("wait until a person releases them");
    expect(html).toMatch(/<a[^>]*href="\/agents\/fixture-ns\/lantern-notes-agent\/new"[^>]*>Start a test run<\/a>/);
  });

  it("says that there is no test install when none is in place for this request", async () => {
    const { ProposalTestRunPanel, proposalTestRunView } = await card();
    for (const record of [null, { ...RECORD, requestId: "req-other" }, { ...RECORD, orgId: "org-other" }]) {
      const view = proposalTestRunView(REQUEST, record);
      expect(view).toEqual({ kind: "none" });
      const html = renderToStaticMarkup(<ProposalTestRunPanel view={view} />);
      expect(html).toContain('data-slot="alert"');
      expect(html).toContain("No test install");
      expect(html).not.toContain("Start a test run");
    }
  });
});
