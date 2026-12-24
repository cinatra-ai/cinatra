// The run-scoped persist tool description a model reads describes the
// mid-run review gate in plain words and holds no renderer kind word (#5291).
import { describe, expect, it } from "vitest";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

const KIND_WORDS = ["wayflow-setup-form", "cta", "campaign-recipients-review", "email-drafts-review"];
const hasWord = (text: string, word: string) =>
  new RegExp(`(?<![A-Za-z0-9_@/-])${word}(?![A-Za-z0-9_-])`).test(text);

describe("persist tool descriptions name no renderer kind", () => {
  it("the tool table holds no tool that no pinned flow calls any more (cinatra#4513)", () => {
    const names = Object.keys(AGENT_BUILDER_TOOL_META);
    for (const gone of ["email_outreach_initial_drafts_update", "email_test_delivery_run_send", "email_test_delivery_parse_action", "campaign_test_send_plan"]) {
      expect(names).not.toContain(gone);
    }
  });

  it("email_outreach_recipients_update says a mid-run recipients review gate", () => {
    const description = AGENT_BUILDER_TOOL_META["email_outreach_recipients_update"].description;
    // red-first-expect: AssertionError: expected 'Run-scoped persist of the operator\'s…' to contain 'packages that serve a mid-run recipie…'
    expect(description).toContain("packages that serve a mid-run recipients review gate, resolved from the manifest");
    for (const word of KIND_WORDS) expect(hasWord(description, word)).toBe(false);
  });
});
