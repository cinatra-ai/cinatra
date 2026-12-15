// The chat runtime's two tool-name tables (the hidden set and the action
// labels in ../runtime.ts) hold core's own tools only (cinatra#4514).
//
// Whether an extension's tool is hidden in the chat, and the text shown for its
// completed call, belong to that tool's own declaration. So every name in the
// two tables must be a tool core itself registers. This is an allow-list, not a
// check against a list of extension names: any name that is not core's own
// fails, whoever registers it and whatever it is called.
//
// Both tables are module-private, so this reads the source, as
// runtime-dead-tool-names.test.ts does.
//
// Where core's own names come from:
// - The agents tools are DERIVED: they must be keys of the agents package's
//   registered tool metadata (the same object its registration reads).
// - The skills tools are WRITTEN in this test (SKILLS_TOOLS below), and each one
//   is checked against the keys of the skills handler map read from its source,
//   so a renamed skills tool turns this test red.
// - The expected tables are WRITTEN out below as well, so a name added to either
//   table fails even when it is a registered core tool.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AGENT_BUILDER_TOOL_META,
  AGENTS_TOOL_META,
} from "../../../../packages/agents/src/mcp/schemas";

const runtimeSource = readFileSync(new URL("../runtime.ts", import.meta.url), "utf8");
const skillsHandlersSource = readFileSync(
  new URL("../../../../packages/skills/src/mcp/handlers.ts", import.meta.url),
  "utf8",
);

// Core's own skills tools that the tables name (written here, on purpose).
const SKILLS_TOOLS = [
  "skills_catalog_list",
  "skills_installed_list",
  "skills_installed_get",
  "skills_installed_resolve_for_agent",
];

// The exact content of each table, all of it core's own tools.
const EXPECTED_HIDDEN = [
  ...SKILLS_TOOLS,
  "agent_run_list",
  "agent_run_messages_list",
];

const EXPECTED_LABELS = [
  "agent_source_list",
  "agent_source_read",
  "agent_source_write",
  "agent_source_write_files",
  "agent_source_validate",
  "agent_source_compile",
  "agent_source_publish",
];

const HIDDEN_START = "const HIDDEN_TOOL_NAMES = new Set([";
const LABELS_START = "const TOOL_ACTION_LABELS: Record<string, string> = {";

function tableBody(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  expect(start, `${startMarker} is present in runtime.ts`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(endMarker, start);
  expect(end, `${startMarker} is closed in runtime.ts`).toBeGreaterThan(start);
  return source.slice(start + startMarker.length, end);
}

function hiddenNames(source: string): string[] {
  const body = tableBody(source, HIDDEN_START, "]);");
  return [...body.matchAll(/"([A-Za-z0-9_.-]+)"/g)].map((m) => m[1]);
}

function labelNames(source: string): string[] {
  const body = tableBody(source, LABELS_START, "};");
  return [...body.matchAll(/^\s*"([A-Za-z0-9_.-]+)"\s*:/gm)].map((m) => m[1]);
}

const agentToolNames = new Set([
  ...Object.keys(AGENT_BUILDER_TOOL_META),
  ...Object.keys(AGENTS_TOOL_META),
]);

const skillsHandlerKeys = new Set(
  (() => {
    const start = skillsHandlersSource.indexOf("export function createSkillsPrimitiveHandlers()");
    expect(start, "createSkillsPrimitiveHandlers is present").toBeGreaterThanOrEqual(0);
    return [...skillsHandlersSource.slice(start).matchAll(/^ {4}"([a-z0-9_]+)": async /gm)].map(
      (m) => m[1],
    );
  })(),
);

const CORE_OWN_TOOLS = new Set([...agentToolNames, ...SKILLS_TOOLS]);

/** Throws unless both tables in `source` hold exactly core's own tools. */
function assertTablesHoldCoreToolsOnly(source: string): void {
  const hidden = hiddenNames(source);
  const labels = labelNames(source);

  expect(hidden.length, "the hidden set was read").toBeGreaterThan(0);
  expect(labels.length, "the label table was read").toBeGreaterThan(0);

  const notCore = [...hidden, ...labels].filter((name) => !CORE_OWN_TOOLS.has(name));
  expect(notCore, "names in the tables that are not a tool core registers").toEqual([]);

  expect([...hidden].sort(), "the hidden set").toEqual([...EXPECTED_HIDDEN].sort());
  expect([...labels].sort(), "the label table").toEqual([...EXPECTED_LABELS].sort());
}

describe("runtime tool-name tables hold core's own tools only", () => {
  it("the hidden set and the label table are exactly core's own tools", () => {
    expect(() => assertTablesHoldCoreToolsOnly(runtimeSource)).not.toThrow();
  });

  it.each(EXPECTED_HIDDEN.filter((name) => name.startsWith("agent_")))(
    "%s is registered by the agents package",
    (name) => {
      expect(agentToolNames.has(name)).toBe(true);
    },
  );

  it.each(EXPECTED_LABELS)("%s is registered by the agents package", (name) => {
    expect(agentToolNames.has(name)).toBe(true);
  });

  it("the skills handler keys were read from the skills package source", () => {
    expect(skillsHandlerKeys.size).toBeGreaterThan(0);
  });

  it.each(SKILLS_TOOLS)("%s is a handler key of the skills package", (name) => {
    expect(skillsHandlerKeys.has(name)).toBe(true);
  });

  it("refuses a made-up extension-style name in the hidden set", () => {
    const withExtraHidden = runtimeSource.replace(
      HIDDEN_START,
      `${HIDDEN_START}\n  "acme_widget_publish",`,
    );
    expect(withExtraHidden).not.toBe(runtimeSource);
    expect(() => assertTablesHoldCoreToolsOnly(withExtraHidden)).toThrow();
  });

  it("refuses a made-up extension-style key in the label table", () => {
    const withExtraLabel = runtimeSource.replace(
      LABELS_START,
      `${LABELS_START}\n  "acme_widget_publish": "Widget published",`,
    );
    expect(withExtraLabel).not.toBe(runtimeSource);
    expect(() => assertTablesHoldCoreToolsOnly(withExtraLabel)).toThrow();
  });

  it("refuses a registered core tool that is not one of the written names", () => {
    const withOtherCoreTool = runtimeSource.replace(
      HIDDEN_START,
      `${HIDDEN_START}\n  "agents_list",`,
    );
    expect(() => assertTablesHoldCoreToolsOnly(withOtherCoreTool)).toThrow();
  });
});
