// The chat runtime's two tool-name tables (the hidden set and the action
// labels in ../runtime.ts) carry no name that nothing can deliver to them.
//
// Both tables are module-private, so this reads the source, as
// chat-catalog-seeds-from-plan.test.ts does.
//
// - The three hidden email outreach names: no MCP registration exists for
//   them in core or in any pinned extension. The one literal elsewhere in core
//   (packages/agents/src/email-outreach-stage-actions.ts) is answered by an
//   in-process transport, which never reaches the chat stream.
// - The three campaign labels: each name carries a whole verb token
//   (create, update, delete) that the delegated-chat perimeter refuses
//   unconditionally, and none is on the widget perimeter, so a chat turn can
//   never complete a call of that name, whoever registers it.
//
// A stored chat message is not affected: the thread store keeps the label
// string that was drawn when the call completed, and a replay reads that
// string instead of deriving it again.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const runtimeSource = readFileSync(new URL("../runtime.ts", import.meta.url), "utf8");

function tableBody(startMarker: string, endMarker: string): string {
  const start = runtimeSource.indexOf(startMarker);
  expect(start, `${startMarker} is present in runtime.ts`).toBeGreaterThanOrEqual(0);
  const end = runtimeSource.indexOf(endMarker, start);
  expect(end, `${startMarker} is closed in runtime.ts`).toBeGreaterThan(start);
  return runtimeSource.slice(start, end);
}

function quotedNames(body: string): string[] {
  return [...body.matchAll(/"([A-Za-z0-9_.-]+)"/g)].map((m) => m[1]);
}

const hiddenNames = quotedNames(tableBody("const HIDDEN_TOOL_NAMES = new Set([", "]);"));
const labelNames = quotedNames(
  tableBody("const TOOL_ACTION_LABELS: Record<string, string> = {", "};"),
);

const DEAD_HIDDEN_NAMES = [
  "email_outreach_campaign_get_workflow_state",
  "email_outreach_async_operation_status",
  "email_outreach_campaign_async_operation_status",
];

const DEAD_LABEL_NAMES = [
  "campaigns_create",
  "campaigns_update",
  "campaigns_delete",
  // The Drupal connector keeps this name off registerTool, and no production
  // caller or function-tool offer delivers it to the chat stream (cinatra#5102).
  "drupal_content_editor_run",
  // The WordPress connector keeps this name off registerTool too (its relay is called
  // in-process), so the label that was drawn for it was dead as well (cinatra#5102).
  "wordpress_content_editor_run",
];

describe("runtime tool-name tables carry no dead name", () => {
  it("reads both tables", () => {
    expect(hiddenNames.length).toBeGreaterThan(0);
    expect(labelNames.length).toBeGreaterThan(0);
  });

  it.each(DEAD_HIDDEN_NAMES)("the hidden set does not hold %s", (name) => {
    expect(hiddenNames).not.toContain(name);
  });

  it.each(DEAD_LABEL_NAMES)("the action labels do not hold %s", (name) => {
    expect(labelNames).not.toContain(name);
  });
});
