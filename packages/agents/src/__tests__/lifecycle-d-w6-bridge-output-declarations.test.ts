/**
 * Lifecycle D W6 — every bridge output declares the members it reaches.
 *
 * cinatra#2959. The runtime asks the model for exactly the shape an agent
 * declares: an object level with NO declared members is sent CLOSED and EMPTY
 * (the strict structured-output contract has no open map), so an undeclared
 * list comes back as empty objects on the credential-free path.
 *
 * This file is the host's durable arm for that rule. It reads the real service
 * descriptions at the pins this repository commits, never a stub, through the
 * shared reader of the pinned flows, and reddens when a bridge node output
 * reaches an object level that declares no members.
 *
 * The border is unchanged: a declaration lives in the agent's own repository
 * and is changed by a pull request there. Nothing here edits an extension.
 * This is the host's read of the pinned result, so a pin that LOSES a
 * declaration — or a new agent that never carried one — reddens here instead
 * of shipping quietly.
 *
 * The classification mirrors the runtime's own derivation
 * (`_derive_bridge_output_schemas` and its helpers in
 * `docker/wayflow/agent_loader.py`): only ApiNodes addressing `/api/llm-bridge`
 * are bridge nodes; an authored `data.output_schema` is an override the pass
 * never touches; a node whose outputs are not ALL usable derives nothing; and
 * both agentspec spellings of a declaration (a top-level `properties`/`items`
 * and the nested `json_schema` one) are the same declaration.
 *
 * An output may stay open ONLY where its own description records why. The four
 * that do are named below, so the exemption is stated rather than allowed by a
 * silent list: each is a caller-shaped payload whose members are chosen per run.
 *
 * Run `node scripts/ci/sync-dev-extensions.mjs --pinned` before this suite or
 * its first case fails by design.
 */
import * as path from "node:path";

import { describe, it, expect } from "vitest";

import { forEachPinnedAgentFlow } from "../../../../scripts/audit/outward-tool-publishing-step-gate.mjs";
// The same five steps in the same order; the bridge's suite answers each of them.
import OPEN_STEPS from "../../../../docker/wayflow/tests/fixtures/open_output_steps.json";

type VisitFlow = (packageName: string, flow: unknown) => void;

/** The flow of every agent a reader visits, by its full package name: two vendors may use one short name. */
function flowsByPackage(read: (visit: VisitFlow) => { notRead: string[] }): { flows: Map<string, unknown>; notRead: string[] } {
  const flows = new Map<string, unknown>();
  const { notRead } = read((packageName, flow) => {
    flows.set(packageName, flow);
  });
  return { flows, notRead };
}

/** Every pinned agent, read at its pinned commit by the shared reader. */
const { flows, notRead } = flowsByPackage(
  (visit) => forEachPinnedAgentFlow(path.resolve(__dirname, "../../../.."), visit) as { notRead: string[] },
);

/** Only an ApiNode on this host route addresses the model bridge. */
const LLM_BRIDGE_PATH = "/api/llm-bridge";

/** The vendor of the packages exempted below; another vendor's package of the same short name is not exempt. */
const VENDOR = "@cinatra-ai";

/**
 * The outputs that stay open ON PURPOSE. `because` is the fragment that output's
 * OWN description has to carry — asserted below, so the reason is read from the
 * pinned declaration rather than restated here and never checked.
 */
const INTENTIONALLY_FREE_FORM = [
  {
    packageName: `${VENDOR}/list-curator-agent`,
    node: "propose",
    path: "outputSchema",
    because: "the schema_gate review shows as text",
  },
  {
    packageName: `${VENDOR}/list-curator-agent`,
    node: "collect",
    path: "candidateMembers[]",
    because: "dictated by the outputSchema the person approved for this run",
  },
  {
    packageName: `${VENDOR}/web-research-agent`,
    node: "research",
    path: "enrichedRows[]",
    because: "The per-row shape is the caller's own",
  },
  {
    packageName: `${VENDOR}/web-scrape-agent`,
    node: "extract",
    path: "items[]",
    because: "each item conforms to the caller-supplied",
  },
  {
    // The pipeline embeds a copy of the web reading agent's steps; the copy's
    // output stays open for the same reason as its source.
    packageName: `${VENDOR}/blog-pipeline-agent`,
    node: "web-scrape-agent__extract",
    path: "items[]",
    because: "each item conforms to the caller-supplied",
  },
] as const;

/** The phrase every one of the five carries in its own OAS description. */
const RECORDED_REASON = /intentionally free-form/i;

type Finding = {
  packageName: string;
  node: string;
  path: string;
  reasonRecorded: boolean;
  /** The output's own description, as pinned — "" when it declares none. */
  description: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The member map a declaration carries, in EITHER spelling; empty is none. */
function declaredMembers(node: unknown): Record<string, unknown> | null {
  if (!isPlainObject(node)) return null;
  let members = node.properties;
  if (!isPlainObject(members)) {
    const nested = node.json_schema;
    members = isPlainObject(nested) ? nested.properties : undefined;
  }
  if (!isPlainObject(members)) return null;
  return Object.keys(members).length > 0 ? members : null;
}

/** The item declaration a declaration carries, in EITHER spelling. */
function declaredItems(node: unknown): unknown {
  if (!isPlainObject(node)) return undefined;
  // The runtime's `_declared_items` falls back to the nested spelling when the
  // top-level key is ABSENT OR NULL (`if items is None`), so an explicit
  // `"items": null` beside a `json_schema.items` declaration reads as the
  // nested declaration here too, never as "no items declared".
  if (node.items !== undefined && node.items !== null) return node.items;
  const nested = node.json_schema;
  const nestedItems = isPlainObject(nested) ? nested.items : undefined;
  return nestedItems === null ? undefined : nestedItems;
}

/** Every type a declaration names — the nullable list spelling included. */
function declaredTypes(node: unknown): string[] {
  if (!isPlainObject(node)) return [];
  const declared = node.type;
  if (typeof declared === "string") return [declared];
  if (Array.isArray(declared)) return declared.filter((e): e is string => typeof e === "string");
  return [];
}

/** Object levels reached through these are validated exactly the same way. */
const BRANCH_KEYWORDS = ["anyOf", "oneOf", "allOf"] as const;

/** Walk one declared subschema, collecting every level that declares nothing. */
function walkSubschema(node: unknown, at: string, freeForm: string[]): void {
  if (!isPlainObject(node)) return;
  const members = declaredMembers(node);
  if (members !== null) {
    for (const [name, member] of Object.entries(members)) {
      walkSubschema(member, `${at}.${name}`, freeForm);
    }
  } else if (declaredTypes(node).includes("object")) {
    freeForm.push(at);
  }
  for (const keyword of BRANCH_KEYWORDS) {
    const branches = node[keyword];
    if (Array.isArray(branches)) {
      branches.forEach((branch, index) =>
        walkSubschema(branch, `${at}|${keyword}[${index}]`, freeForm),
      );
    }
  }
  const items = declaredItems(node);
  if (Array.isArray(items)) {
    items.forEach((item, index) => walkSubschema(item, `${at}[${index}]`, freeForm));
  } else if (items !== undefined && items !== null) {
    walkSubschema(items, `${at}[]`, freeForm);
  } else if (declaredTypes(node).includes("array")) {
    freeForm.push(`${at}[]`);
  }
}

/**
 * One declared output -> the levels it leaves open, or `null` when the output
 * is unusable (no plain `title`/`type`), which makes the runtime derive NO
 * schema for the whole node rather than a partial one.
 */
function outputFreeForm(prop: unknown): string[] | null {
  if (!isPlainObject(prop)) return null;
  const title = prop.title;
  const type = prop.type;
  if (typeof title !== "string" || !title) return null;
  if (typeof type !== "string" || !type) return null;

  const freeForm: string[] = [];
  const members = declaredMembers(prop);
  if (members !== null) {
    for (const [name, member] of Object.entries(members)) {
      walkSubschema(member, `${title}.${name}`, freeForm);
    }
  } else if (type === "object") {
    freeForm.push(title);
  }
  const items = declaredItems(prop);
  if (Array.isArray(items)) {
    items.forEach((item, index) => walkSubschema(item, `${title}[${index}]`, freeForm));
  } else if (items !== undefined && items !== null) {
    walkSubschema(items, `${title}[]`, freeForm);
  } else if (type === "array") {
    freeForm.push(`${title}[]`);
  }
  return freeForm;
}

/** Every bridge-node output level left open in one agent's OAS. */
function findingsFor(packageName: string, oas: unknown): Finding[] {
  const findings: Finding[] = [];

  const visit = (node: Record<string, unknown>): void => {
    const data = node.data;
    if (!isPlainObject(data)) return;
    // An authored shape is an override the derivation never overwrites.
    if (data.output_schema !== undefined && data.output_schema !== null) return;
    const outputs = node.outputs;
    if (!Array.isArray(outputs) || outputs.length === 0) return;

    // Mirrors the runtime's `node.get("id") or node.get("name")`: an EMPTY or
    // non-string id falls through to the name rather than reporting "".
    const declaredId = typeof node.id === "string" && node.id ? node.id : undefined;
    const declaredName = typeof node.name === "string" && node.name ? node.name : undefined;
    const nodeId = declaredId ?? declaredName ?? "";
    const collected: Finding[] = [];
    for (const prop of outputs) {
      const open = outputFreeForm(prop);
      // One unusable output and the runtime derives nothing for the node.
      if (open === null) return;
      const descriptionValue = isPlainObject(prop) ? prop.description : undefined;
      const reasonRecorded =
        typeof descriptionValue === "string" && RECORDED_REASON.test(descriptionValue);
      const description = typeof descriptionValue === "string" ? descriptionValue : "";
      for (const at of open) {
        collected.push({ packageName, node: nodeId, path: at, reasonRecorded, description });
      }
    }
    // The runtime reports each free-form path ONCE per node (`sorted(set(...))`),
    // so two outputs of one node that reach the same path are one finding here.
    const seen = new Set<string>();
    findings.push(
      ...collected.filter((f) => {
        if (seen.has(f.path)) return false;
        seen.add(f.path);
        return true;
      }),
    );
  };

  // The loader's own walk (`_walk` of `_derive_bridge_output_schemas`): the
  // whole document, not only the steps `forEachRunStep` reads, because the
  // loader gives EVERY such node an output schema, wherever it is written.
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (!isPlainObject(node)) return;
    const url = node.url;
    if (
      node.component_type === "ApiNode" &&
      typeof url === "string" &&
      url.endsWith(LLM_BRIDGE_PATH)
    ) {
      visit(node);
    }
    for (const value of Object.values(node)) walk(value);
  };

  walk(oas);
  return findings;
}

/** The findings of every flow, in the order of the package names. */
function allFindings(byPackage: Map<string, unknown>): Finding[] {
  return [...byPackage.keys()].sort().flatMap((packageName) => findingsFor(packageName, byPackage.get(packageName)));
}

/** The outputs one step of a flow declares, wherever the step is written. */
function outputsOfStep(node: unknown, id: string): unknown {
  if (typeof node !== "object" || node === null) return undefined;
  if (isPlainObject(node) && node.component_type === "ApiNode" && node.id === id) return node.outputs;
  for (const child of Object.values(node)) {
    const found = outputsOfStep(child, id);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A declaration as the fixture holds it: the title of each output stays, every other title and description goes. */
function shapeOnly(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(shapeOnly);
  if (!isPlainObject(node)) return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key, value]) => !(["title", "description"].includes(key) && typeof value === "string"))
      .map(([key, value]) => [key, shapeOnly(value)]),
  );
}

describe("cinatra#2959 — the pinned tree is the ground this suite reads", () => {
  it("the extension tree is materialized (run the dev-extension sync first)", () => {
    expect(flows.size).toBeGreaterThan(0);
    // A PARTIAL sync would shrink this suite's input set in silence, so every
    // pack the locks pin must be on disk before anything below reads a
    // declaration. The reader itself refuses a missing required pack, a folder
    // without its pinned commit and a flow that is no JSON.
    expect(notRead).toEqual([]);
    // Every package named by the exemptions below must really be on the pin,
    // or an exemption could pass by being absent rather than by being read.
    const named = [...new Set(INTENTIONALLY_FREE_FORM.map((e) => e.packageName))].sort();
    expect(named.filter((packageName) => !flows.has(packageName))).toEqual([]);
  });
});

describe("cinatra#2959 — every bridge output declares the members it reaches", () => {
  it("two vendors' agents of one short name are both read, and each finding names its vendor", () => {
    const flowWith = (output: Record<string, unknown>) => ({
      $referenced_components: {
        ask: { component_type: "ApiNode", id: "ask", url: `{{CINATRA_BASE_URL}}${LLM_BRIDGE_PATH}`, data: {}, outputs: [output] },
      },
    });
    const open = flowWith({ title: "result", type: "object" });
    const closed = flowWith({ title: "result", type: "object", properties: { text: { type: "string" } } });
    const { flows: read } = flowsByPackage((visit) => {
      visit("@example-org/made-up-agent", open);
      visit("@other-org/made-up-agent", closed);
      return { notRead: [] };
    });
    expect(allFindings(read).map((f) => `${f.packageName} ${f.node}/${f.path}`)).toEqual(["@example-org/made-up-agent ask/result"]);
  });

  it("an output in a parallel node's inline subflow is read; a text that names the route is no step", () => {
    const flowWithInline = (output: Record<string, unknown>) => ({
      $referenced_components: {
        both: {
          component_type: "ParallelFlowNode",
          id: "both",
          description: LLM_BRIDGE_PATH,
          subflows: [
            {
              $referenced_components: {
                ask: { component_type: "ApiNode", id: "ask", url: `{{CINATRA_BASE_URL}}${LLM_BRIDGE_PATH}`, data: {}, outputs: [output] },
              },
            },
          ],
        },
      },
    });
    const pathsOf = (output: Record<string, unknown>) =>
      findingsFor("@example-org/made-up-agent", flowWithInline(output)).map((f) => `${f.node}/${f.path}`);
    expect(pathsOf({ title: "result", type: "object" })).toEqual(["ask/result"]);
    expect(pathsOf({ title: "result", type: "object", properties: { text: { type: "string" } } })).toEqual([]);
  });

  it("no bridge output reaches an object level with no declared members", () => {
    const undeclared = allFindings(flows)
      .filter((f) => !f.reasonRecorded)
      .map((f) => `${f.packageName} ${f.node}/${f.path}`)
      .sort();
    expect(undeclared).toEqual([]);
  });

  it("the outputs that stay open are exactly the five whose description says why", () => {
    const exempt = allFindings(flows)
      .filter((f) => f.reasonRecorded)
      .map((f) => `${f.packageName} ${f.node}/${f.path}`)
      .sort();
    const named = INTENTIONALLY_FREE_FORM.map((e) => `${e.packageName} ${e.node}/${e.path}`).sort();
    expect(exempt).toEqual(named);
  });

  it("each open output's OWN description carries the reason named for it here", () => {
    const described = new Map<string, string>(
      allFindings(flows).map((f) => [`${f.packageName} ${f.node}/${f.path}`, f.description]),
    );
    for (const exemption of INTENTIONALLY_FREE_FORM) {
      const key = `${exemption.packageName} ${exemption.node}/${exemption.path}`;
      const description = described.get(key);
      expect(description, key).toBeTypeOf("string");
      expect(description, key).toMatch(RECORDED_REASON);
      // The phrase alone is not the reason: the declaration has to say WHY.
      expect(description, key).toContain(exemption.because);
    }
  });

  // A pin that changes one of these steps changes the fixture in the same pull request (cinatra#7092).
  it("the bridge's suite answers the five steps as the pinned agents declare them", () => {
    const pinned = INTENTIONALLY_FREE_FORM.map(({ packageName, node }) => {
      const outputs = outputsOfStep(flows.get(packageName), node) as Record<string, unknown>[];
      return { step: `${packageName} ${node}`, declared: outputs.map((output) => ({ title: output.title, ...(shapeOnly(output) as object) })) };
    });
    expect(OPEN_STEPS.map(({ declared }, index) => ({ step: pinned[index]?.step, declared }))).toEqual(pinned);
  });
});
