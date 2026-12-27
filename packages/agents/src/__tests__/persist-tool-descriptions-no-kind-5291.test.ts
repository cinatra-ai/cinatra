// The agents tool table holds none of the email tools that left core with their
// passthrough admissions (cinatra#4513).
import { describe, expect, it } from "vitest";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

describe("persist tools that left core (cinatra#4513)", () => {
  it("the tool table holds no tool that no pinned flow calls any more (cinatra#4513)", () => {
    const names = Object.keys(AGENT_BUILDER_TOOL_META);
    for (const gone of ["email_outreach_recipients_update", "email_outreach_initial_drafts_update", "email_test_delivery_run_send", "email_test_delivery_parse_action", "campaign_test_send_plan"]) {
      // red-first-expect: to not include 'email_outreach_recipients_update'
      expect(names).not.toContain(gone);
    }
  });
});
