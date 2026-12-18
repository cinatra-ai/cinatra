// The two run-scoped persist tool descriptions a model reads describe the
// mid-run review gate in plain words and hold no renderer kind word (#5291).
import { describe, expect, it } from "vitest";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

const KIND_WORDS = ["wayflow-setup-form", "cta", "campaign-recipients-review", "email-drafts-review"];
const hasWord = (text: string, word: string) =>
  new RegExp(`(?<![A-Za-z0-9_@/-])${word}(?![A-Za-z0-9_-])`).test(text);

describe("persist tool descriptions name no renderer kind", () => {
  it("email_outreach_initial_drafts_update says a mid-run drafts review gate", () => {
    const description = AGENT_BUILDER_TOOL_META["email_outreach_initial_drafts_update"].description;
    // red-first-expect: AssertionError: expected 'Run-scoped persist of the operator\'s…' to contain 'packages that serve a mid-run drafts …'
    expect(description).toContain("packages that serve a mid-run drafts review gate, resolved from the manifest");
    for (const word of KIND_WORDS) expect(hasWord(description, word)).toBe(false);
  });

  it("email_outreach_recipients_update says a mid-run recipients review gate", () => {
    const description = AGENT_BUILDER_TOOL_META["email_outreach_recipients_update"].description;
    // red-first-expect: AssertionError: expected 'Run-scoped persist of the operator\'s…' to contain 'packages that serve a mid-run recipie…'
    expect(description).toContain("packages that serve a mid-run recipients review gate, resolved from the manifest");
    for (const word of KIND_WORDS) expect(hasWord(description, word)).toBe(false);
  });
});
