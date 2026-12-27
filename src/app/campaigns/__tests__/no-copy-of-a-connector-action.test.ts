// Core's half of the connector access guard tests (cinatra#7621): core's own
// action module holds no copy of an action that a connector owns and guards.
// That no test here reads a connector's own source is the rule of
// scripts/audit/core-pack-tree-gate.mjs, however the path is put together.
// These cases already hold on main, so each is pinned:
// red-first-pin: exports the campaign actions and none that a connector owns
// red-first-pin: does not name the retired provider action
import { existsSync, readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

vi.mock("server-only", () => ({}));

const connectorActions = [
  "saveOpenAISkillsSettingsAction",
  "refreshGmailSendAsAddressesAction",
  "addGoogleCalendarAppointmentScheduleAction",
  "addAppointmentScheduleAction",
  "clearGmailConnectionAction",
  "deleteWordPressInstanceAction",
];

it("exports the campaign actions and none that a connector owns", async () => {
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

it("the image workflow runs exactly the guard tests that are still here", () => {
  const folder = "src/app/campaigns/__tests__/";
  const isGuardTest = (name: string) => name.endsWith("-extension-gate.test.ts");
  const workflow = parseYaml(readFileSync(".github/workflows/build-image.yml", "utf8")) as {
    jobs: Record<string, { steps?: { run?: string }[] }>;
  };
  const words = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .flatMap((step) => (step.run ?? "").split("\n"))
    .filter((line) => !line.trim().startsWith("#"))
    .flatMap((line) => line.split(/\s+/));
  const run = words.filter((word) => word.startsWith(folder) && isGuardTest(word));
  expect(run.map((word) => word.slice(folder.length)).sort()).toEqual(readdirSync(folder).filter(isGuardTest).sort());
});
