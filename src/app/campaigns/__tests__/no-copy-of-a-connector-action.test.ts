// Core's half of the connector access guard tests (cinatra#7621): core's own
// action module holds none of six old actions that connectors own and guard now.
// That no test here reads a connector's own source is the rule of
// scripts/audit/core-pack-tree-gate.mjs, however the path is put together.
// These cases already hold on main, so each is pinned:
// red-first-pin: exports none of the six old actions that connectors own now
// red-first-pin: does not name the retired provider action
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const connectorActions = [
  "saveOpenAISkillsSettingsAction",
  "refreshGmailSendAsAddressesAction",
  "addGoogleCalendarAppointmentScheduleAction",
  "addAppointmentScheduleAction",
  "clearGmailConnectionAction",
  "deleteWordPressInstanceAction",
];

it("exports none of the six old actions that connectors own now", async () => {
  const campaigns = await import("@/app/campaigns/actions");
  const names = Object.keys(campaigns);
  expect(names).toContain("deleteCampaignAction");
  expect(names.filter((name) => connectorActions.includes(name))).toEqual([]);
  // The second action module that held such copies is gone.
  expect(existsSync("packages/connectors/src/actions.ts")).toBe(false);
}, 60_000);

it("does not name the retired provider action", () => {
  const source = readFileSync("src/app/campaigns/actions.ts", "utf8");
  const file = ts.createSourceFile("actions.ts", source, ts.ScriptTarget.Latest);
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) names.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  expect(names).toContain("deleteCampaignAction");
  expect(names).not.toContain("saveSkillsSettings");
});
