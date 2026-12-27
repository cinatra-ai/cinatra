// Core's half of the connector access guard tests (cinatra#7621): core's own
// action modules hold no copy of an action that a connector owns and guards.
// These cases already hold on main, so each is pinned:
// red-first-pin: reads public export names and ignores comments and private declarations
// red-first-pin: finds exports in the campaigns module
// red-first-pin: keeps connector actions out of both core modules
// red-first-pin: keeps campaigns from reaching the removed provider action, even via a local alias
import { existsSync, readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

const connectorActions = [
  "saveOpenAISkillsSettingsAction",
  "refreshGmailSendAsAddressesAction",
  "addGoogleCalendarAppointmentScheduleAction",
  "addAppointmentScheduleAction",
  "clearGmailConnectionAction",
  "deleteWordPressInstanceAction",
];

function parse(source: string) {
  return ts.createSourceFile("actions.ts", source, ts.ScriptTarget.Latest);
}

function exportNames(file: ts.SourceFile) {
  const names: string[] = [];
  function addBinding(name: ts.BindingName) {
    if (ts.isIdentifier(name)) {
      names.push(name.text);
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) addBinding(element.name);
    }
  }

  for (const statement of file.statements) {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        for (const item of clause.elements) names.push(item.name.text);
      }
    } else if (ts.isFunctionDeclaration(statement) || ts.isVariableStatement(statement)) {
      if (!statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      if (ts.isFunctionDeclaration(statement)) {
        if (statement.name) addBinding(statement.name);
      } else {
        for (const declaration of statement.declarationList.declarations) {
          addBinding(declaration.name);
        }
      }
    }
  }
  return names;
}

it("reads public export names and ignores comments and private declarations", () => {
  const file = parse(`
    // export async function commented() {}
    export async function run() {}
    export const first = 1, second = 2;
    const local = 3;
    export { local as publicName };
    export { other } from "./other";
  `);
  expect(exportNames(file)).toEqual(["run", "first", "second", "publicName", "other"]);
});

const campaigns = parse(readFileSync("src/app/campaigns/actions.ts", "utf8"));
const hub = "packages/connectors/src/actions.ts";

it("finds exports in the campaigns module", () => {
  expect(exportNames(campaigns)).toContain("deleteCampaignAction");
});

it("keeps connector actions out of both core modules", () => {
  const names = exportNames(campaigns);
  if (existsSync(hub)) names.push(...exportNames(parse(readFileSync(hub, "utf8"))));
  expect(names.filter((name) => connectorActions.includes(name))).toEqual([]);
});

it("keeps campaigns from reaching the removed provider action, even via a local alias", () => {
  function visit(node: ts.Node) {
    if (ts.isPropertyAccessExpression(node)) expect(node.name.text).not.toBe("saveSkillsSettings");
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      expect(node.argumentExpression.text).not.toBe("saveSkillsSettings");
    }
    ts.forEachChild(node, visit);
  }
  visit(campaigns);
});

it("leaves a connector's own source to the connector's own test", () => {
  const folder = "src/app/campaigns/__tests__";
  const readers = readdirSync(folder).filter((name) =>
    /["'`]extensions\/[\w-]+\/[\w-]+-connector\//.test(readFileSync(`${folder}/${name}`, "utf8")),
  );
  // This one goes when the pinned connector holds its own guard test (cinatra#7621).
  expect(readers).toEqual(["github-actions-extension-gate.test.ts"]);
  // The image workflow runs exactly the guard tests that are still here.
  const workflow = readFileSync(".github/workflows/build-image.yml", "utf8");
  const named = [...workflow.matchAll(/src\/app\/campaigns\/__tests__\/([\w-]+-extension-gate\.test\.ts)/g)];
  expect(named.map((match) => match[1])).toEqual(readers);
});
