// red-first-pin: the whole graph of the flow is the one stated here
// red-first-pin: only the two model steps declare tools, and no retired primitive is named
// red-first-pin: a changed step or connection is told apart
/**
 * email-recipient-selection-agent: list-only scope.
 *
 * Keep only the list branch; the list IS contacts (memberType="contact").
 * UI labels should say "contacts list", not "account scope".
 *
 * This test pins the SKILL.md / system-prompt contract: the prompt of the
 * `generate` step instructs the LLM to ONLY support type='list', to fail/block
 * on excess recipients without silently truncating.
 *
 * At the agent's 0.1.8 pin the person's two decisions are DECLARED CHOICES that
 * the application draws (cinatra#3828): the list step (`scope_gate`) and the
 * recipients review (`approval_gate`) carry `metadata.cinatra.choice`, the
 * `fetch_lists` step reads the CRM's lists before the list step, and the package
 * declares the CRM connector the read needs. The second block below pins those
 * declarations as strictly as the prompt contract is pinned.
 */
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { describe, it, expect } from "vitest";
import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { createAgentBuilderPrimitiveHandlers } from "../mcp/handlers";
import { AGENT_BUILDER_TOOL_META } from "../mcp/schemas";

const oasPath = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/email-recipient-selection-agent/cinatra/oas.json",
);
const pkgPath = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/email-recipient-selection-agent/package.json",
);

const oas = JSON.parse(fs.readFileSync(oasPath, "utf8")) as Record<string, unknown>;
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
  name: string;
  version: string;
  cinatra: {
    dependencies: Array<Record<string, unknown>>;
    consumes: Array<Record<string, unknown>>;
    fieldRenderers?: unknown[];
  };
};

// The recipient fetch is the ApiNode `generate`. It is read by its id, not by a
// word in its prompt: the flow also holds the list-fetch step, whose prompt names
// the recipient selection too.
function findApiNodeSystemPrompt(): string {
  const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
  const node = refs.generate;
  expect(node, "the flow carries the generate step").toBeTruthy();
  expect(node.component_type).toBe("ApiNode");
  const system = (node.data as Record<string, unknown> | undefined)?.system;
  return typeof system === "string" ? system : "";
}

describe("email-recipient-selection-agent - list-only scope", () => {
  it("system prompt explicitly rejects all-contacts and segment branches", () => {
    const system = findApiNodeSystemPrompt();
    expect(system).toContain("list-only recipient scope");
    expect(system).toContain("legacy 'all-contacts' and 'segment' branches were retired with the lists_* MCP primitives");
    // The step refuses any other scope before it calls a tool (its own wording at the 0.1.8 pin).
    expect(system).toContain("Only the list-only recipient scope is supported");
    expect(system).toContain('"error":"unsupported_account_scope"');
    expect(system).toContain("Only list-sourced recipient selection is supported; pick a saved CRM list.");
    expect(system).toContain("and call no tool");
  });

  it("system prompt enforces maxRecipients cap with fail/block (not truncate)", () => {
    const system = findApiNodeSystemPrompt();
    expect(system).toContain("MUST NOT exceed");
    expect(system).toContain("maxRecipients");
    expect(system).toContain("Do NOT silently truncate");
    expect(system).toContain("default 200");
  });

  it("system prompt instructs crm_list_get + crm_list_members_get + crm_contact_get pipeline only", () => {
    const system = findApiNodeSystemPrompt();
    expect(system).toContain("crm_list_get");
    expect(system).toContain("crm_list_members_get");
    expect(system).toContain("crm_contact_get");
    expect(system).not.toContain("contacts_list");
    // Legacy lists_get retired alongside the rest of the lists_* family.
    expect(system).not.toContain("lists_get");
  });

  it("the recipient fetch is the one step that reads a list's members and its contacts", () => {
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    const readers = Object.keys(refs).filter((id) => {
      const system = (refs[id].data as { system?: unknown } | undefined)?.system;
      return typeof system === "string" && system.includes("crm_list_members_get");
    });
    expect(readers).toEqual(["generate"]);
  });

  it("package.json carries a published semver", () => {
    // Pinned by COMMIT (cinatra-dev-extensions.lock.json), not by range, so the
    // exact patch moves whenever the pack ships — cinatra#2090's fold and
    // cinatra#1796's reviewer-coupling retirement both landed on 0.1.2, and the
    // next pin bump moves it again. Assert the SHAPE, not a frozen literal, so a
    // routine pin bump is never a core-test break.
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

// ---------------------------------------------------------------------------
// The two decisions are declared choices; the lists are read before the first.
// ---------------------------------------------------------------------------

type FlowRef = { $component_ref: string };
type ControlEdge = { from_node: FlowRef; from_branch?: string | null; to_node: FlowRef };
type DataEdge = {
  source_node: FlowRef;
  source_output: string;
  destination_node: FlowRef;
  destination_input: string;
};
const refsOf = () => oas.$referenced_components as Record<string, Record<string, unknown>>;
const choiceOf = (id: string) =>
  ((refsOf()[id].metadata as Record<string, unknown>).cinatra as Record<string, unknown>).choice as Record<
    string,
    unknown
  >;
const controlEdges = () =>
  (oas.control_flow_connections as ControlEdge[]).map(
    (e) =>
      `${e.from_node.$component_ref}${e.from_branch ? `[${e.from_branch}]` : ""}->${e.to_node.$component_ref}`,
  );
const dataEdgesInto = (id: string) =>
  (oas.data_flow_connections as DataEdge[])
    .filter((e) => e.destination_node.$component_ref === id)
    .map((e) => `${e.source_node.$component_ref}.${e.source_output}->${e.destination_input}`)
    .sort();

describe("email-recipient-selection-agent - the list step and the recipients review are declared choices", () => {
  it("the list step declares several lists, at least one, with its question and its empty and error texts", () => {
    const choice = choiceOf("scope_gate");
    expect(Object.keys(choice).sort()).toEqual([
      "emptyText",
      "errorText",
      "minSelected",
      "question",
      "rowsFrom",
      "selection",
      "submitLabel",
    ]);
    expect(choice.rowsFrom).toBe("lists");
    expect(choice.selection).toBe("several");
    expect(choice.minSelected).toBe(1);
    for (const key of ["question", "submitLabel", "emptyText", "errorText"]) {
      expect(typeof choice[key], key).toBe("string");
      expect((choice[key] as string).trim().length, key).toBeGreaterThan(0);
    }
    // The gate's rows are an input the fetch step feeds, and it answers the text the recipient fetch reads.
    const gate = refsOf().scope_gate;
    expect(gate.component_type).toBe("InputMessageNode");
    expect((gate.inputs as Array<{ title: string }>).map((i) => i.title)).toEqual(["lists"]);
    expect((gate.outputs as Array<{ title: string }>).map((o) => o.title)).toEqual(["accountScope"]);
    expect(dataEdgesInto("scope_gate")).toEqual(["fetch_lists.lists->lists"]);
    expect(dataEdgesInto("generate")).toContain("scope_gate.accountScope->accountScope");
  });

  it("the recipients review declares several recipients to leave out, none required, over the rows the flow read", () => {
    const choice = choiceOf("approval_gate");
    expect(Object.keys(choice).sort()).toEqual([
      "emptyText",
      "errorText",
      "minSelected",
      "question",
      "rowsFrom",
      "selection",
      "submitLabel",
    ]);
    expect(choice.rowsFrom).toBe("rows");
    expect(choice.selection).toBe("several");
    expect(choice.minSelected).toBe(0);
    for (const key of ["question", "submitLabel", "emptyText", "errorText"]) {
      expect(typeof choice[key], key).toBe("string");
      expect((choice[key] as string).trim().length, key).toBeGreaterThan(0);
    }
    const gate = refsOf().approval_gate;
    expect(gate.component_type).toBe("InputMessageNode");
    expect((gate.inputs as Array<{ title: string }>).map((i) => i.title)).toEqual(["rows"]);
    expect(dataEdgesInto("approval_gate")).toEqual(["review_rows.rows->rows"]);
  });

  it("neither gate names a screen of its own: no renderer, no list picker, no review component", () => {
    for (const id of ["scope_gate", "approval_gate"]) {
      const cinatra = (refsOf()[id].metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
      expect(cinatra.renderer, id).toBeUndefined();
    }
    const text = JSON.stringify(oas);
    expect(text).not.toContain("list-picker");
    expect(pkg.cinatra.fieldRenderers ?? []).toEqual([]);
  });

  it("the CRM's lists are read before the list step, and only a read that is ok reaches it", () => {
    const control = controlEdges();
    expect(control).toContain("start->fetch_lists");
    expect(control).toContain("fetch_lists->read_branch");
    expect(control).toContain("read_branch[ok]->scope_gate");
    expect(control).toContain("scope_gate->generate");
    // Nothing else leads into the list step, so no run reaches it without the read.
    expect(control.filter((e) => e.endsWith("->scope_gate"))).toEqual(["read_branch[ok]->scope_gate"]);
    // A failed read ends the run with its own refusal and never reaches the list step.
    expect(control).toContain("read_branch[default]->lists_refuse");
    expect(control).toContain("lists_refused->end");
    const fetch = refsOf().fetch_lists;
    expect(fetch.component_type).toBe("ApiNode");
    expect(((fetch.metadata as Record<string, unknown>).cinatra as Record<string, unknown>).tools).toEqual([
      "crm_list_search",
    ]);
    expect(dataEdgesInto("read_branch")).toEqual(["fetch_lists.listsRead->listsRead"]);
  });

  it("the recipient fetch (generate) declares its own tool list: the four CRM reads it makes and the save of its result, nothing more", () => {
    // The step-tools no-list record no longer holds this step (cinatra#6431): the step names the tools it may use
    // itself, so the run offers it these and no other. An absent list or an empty one fails here.
    const cinatra = (refsOf().generate.metadata as Record<string, unknown>).cinatra as Record<string, unknown>;
    expect(Array.isArray(cinatra.tools)).toBe(true);
    expect(cinatra.tools).toEqual([
      "crm_list_get",
      "crm_list_members_get",
      "crm_contact_get",
      "crm_account_get",
      "objects_save",
    ]);
  });

  it("the package declares the CRM connector its reads need and consumes the CRM reads of its steps", () => {
    // (The connector is matched by its role, not named: a core test does not name a
    // pinned pack, cinatra#4531.)
    expect(pkg.cinatra.dependencies).toEqual([
      {
        packageName: expect.stringMatching(/^@[a-z0-9-]+\/crm-connector$/),
        edgeType: "runtime",
        versionConstraint: { kind: "semver-range", range: "^0.1.5" },
        requirement: "required",
        kind: "connector",
      },
    ]);
    expect(pkg.cinatra.consumes).toEqual(
      ["crm_list_search", "crm_list_get", "crm_list_members_get", "crm_contact_get", "crm_account_get"].map((primitive) => ({
        primitive,
        requirement: "required",
      })),
    );
  });
});

// ---------------------------------------------------------------------------
// email-outreach-agent embedded recipients-generate subflow parity.
//
// The standalone agent above ships one prompt; the email-outreach orchestrator
// inlines an equivalent prompt under `$referenced_components.recipients-generate`
// (a duplicate of the standalone prompt shaped for the orchestrator's
// list-picker gate). The lists_* primitives are retired — this test pins
// the EMBEDDED prompt to the same CRM-facade pipeline so the email-outreach
// flow cannot regress to a retired primitive at runtime.
// ---------------------------------------------------------------------------

const outreachOasPath = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/email-outreach-agent/cinatra/oas.json",
);
const outreachOas = JSON.parse(fs.readFileSync(outreachOasPath, "utf8")) as Record<string, unknown>;

function findOutreachRecipientsGenerateSystem(): string {
  // The email-outreach OAS nests subflows under nested `$referenced_components`
  // maps; `recipients-generate` lives inside the recipients subflow's nested
  // map (not the top-level one). Walk recursively until we find an ApiNode
  // whose key is `recipients-generate`.
  function search(obj: unknown): string {
    if (!obj || typeof obj !== "object") return "";
    if (Array.isArray(obj)) {
      for (const item of obj) {
        const found = search(item);
        if (found) return found;
      }
      return "";
    }
    const map = obj as Record<string, unknown>;
    const refs = map.$referenced_components;
    if (refs && typeof refs === "object" && !Array.isArray(refs)) {
      const node = (refs as Record<string, Record<string, unknown>>)["recipients-generate"];
      if (node && node.component_type === "ApiNode") {
        const data = node.data as Record<string, unknown> | undefined;
        const system = data?.system;
        if (typeof system === "string") return system;
      }
    }
    for (const v of Object.values(map)) {
      const found = search(v);
      if (found) return found;
    }
    return "";
  }
  return search(outreachOas);
}

describe("email-outreach-agent - embedded recipients-generate subflow", () => {
  it("embedded system prompt uses the CRM list pipeline (parity with the standalone agent)", () => {
    const system = findOutreachRecipientsGenerateSystem();
    expect(system).toContain("crm_list_get");
    expect(system).toContain("crm_list_members_get");
    expect(system).toContain("crm_contact_get");
    expect(system).toContain("crm_account_get");
  });

  it("embedded system prompt rejects the retired all-contacts and segment scopes", () => {
    const system = findOutreachRecipientsGenerateSystem();
    // Worded as the outreach agent's own list step at its pin (4840232a): the
    // answer is the ticked lists, and any other scope is refused.
    expect(system).toContain("Only the list-only recipient scope is supported");
    expect(system).toContain("retired with the lists_* MCP primitives");
    expect(system).toContain('"error":"unsupported_account_scope"');
    // The refusal comes before any tool call.
    expect(system).toContain("and call no tool");
  });

  it("embedded system prompt no longer references retired primitives or entity typeHints", () => {
    const system = findOutreachRecipientsGenerateSystem();
    // Retired wire primitives.
    expect(system).not.toContain("lists_get");
    expect(system).not.toContain("lists_list");
    // Legacy entity typeHints (entity-accounts / entity-contacts are retired).
    expect(system).not.toContain("@cinatra-ai/entity-contacts:contact");
    expect(system).not.toContain("@cinatra-ai/entity-accounts:account");
    // The legacy heavy-field expansion path (objects_list-by-type → objects_get)
    // for non-list recipient scopes is gone.
    expect(system).not.toContain("objects_list");
    expect(system).not.toContain("objects_get");
  });

  it("embedded system prompt still persists the bundle via objects_save (canonical bundle persistence)", () => {
    const system = findOutreachRecipientsGenerateSystem();
    expect(system).toContain("objects_save");
    expect(system).toContain("@cinatra-ai/campaigns:recipients");
    expect(system).toContain("sourceListId");
    expect(system).toContain("sourceListName");
    expect(system).toContain("sourceListMemberType");
    expect(system).toContain("sourceListSnapshotAt");
  });
});

// A skill a person assigns to an agent is looked up by the `agent_id` each model
// step sends (cinatra#6799). The lookup knows an installed agent by its package
// name and the slug of that name only, so any other id gets no assigned skill.
describe("email-recipient-selection-agent - its steps name the agent by its package slug", () => {
  it("every model step sends the package slug as agent_id, so an assigned skill reaches it", () => {
    const slug = pkg.name.slice(pkg.name.indexOf("/") + 1);
    const steps = Object.entries(refsOf()).filter(
      ([, node]) => node.component_type === "ApiNode" && String(node.url).endsWith("/api/llm-bridge"),
    );
    expect(steps.map(([id]) => id).sort()).toEqual(["fetch_lists", "generate"]);
    for (const [id, node] of steps) {
      const agentId = (node.data as Record<string, unknown>).agent_id;
      expect(agentId, `${id} names an id that is not the package slug`).toBe(slug);
    }
  });
});

describe("the pinned flow compiles both gates as choices", () => {
  it("keeps the selection rules and uses the generic screen", async () => {
    __resetRegistryCacheForTests();
    const tempDir = fs.mkdtempSync(path.join(tmpdir(), "choice-gates-"));
    try {
      const registryPath = path.join(tempDir, "components.json");
      fs.writeFileSync(registryPath, JSON.stringify({ components: {} }));
      const res = await compileOasAgentJson({
        packageName: pkg.name,
        oasSourcePath: oasPath,
        registryPath,
        executionProvider: "wayflow",
      });
      if (!res.ok) throw new Error(res.error);
      const gates = res.value.approvalPolicy.steps.filter((s) => s.nodeType === "input_message");
      const byNode = new Map(gates.map((g) => [g.choiceGateNode, g]));
      expect(gates.map((g) => g.choiceGateNode).sort()).toEqual(["approval_gate", "scope_gate"]);

      for (const [node, expected] of [
        ["scope_gate", { rowsFrom: "lists", selection: "several", minSelected: 1 }],
        ["approval_gate", { rowsFrom: "rows", selection: "several", minSelected: 0 }],
      ] as const) {
        const gate = byNode.get(node)!;
        expect(gate.choice, node).toMatchObject(expected);
        // Each step keeps its own declared texts.
        expect(gate.choice, node).toMatchObject(choiceOf(node));
        expect(gate.xRenderer, node).toBe(SCHEMA_FIELD_FALLBACK_RENDERER_ID);
        expect(gate.a2uiSurfaceId, node).toBeUndefined();
        for (const key of ["question", "submitLabel", "emptyText", "errorText"]) {
          const text = (gate.choice as unknown as Record<string, unknown>)[key];
          expect(typeof text, `${node} ${key}`).toBe("string");
          expect((text as string).trim().length, `${node} ${key}`).toBeGreaterThan(0);
        }
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
      __resetRegistryCacheForTests();
    }
  });
});

describe("the recipient selection agent writes its exclusions through objects_update, read from its pinned flow", () => {
  const pinnedFlow = oas as {
    start_node: FlowRef;
    nodes: FlowRef[];
    $referenced_components: Record<string, Record<string, unknown> & {
      data?: Record<string, unknown>;
      metadata?: { cinatra?: { tools?: unknown } };
    }>;
    control_flow_connections: ControlEdge[];
    data_flow_connections: DataEdge[];
  };

  function graphOf(flow: typeof pinnedFlow) {
    const refs = flow.$referenced_components;
    const ids = flow.nodes.map((node) => node.$component_ref).sort();
    expect(ids).toStrictEqual(Object.keys(refs).sort());

    const omitted = [
      "id", "name", "metadata", "inputs", "outputs", "branches", "message", "llm_config",
      "retry", "output_values", "component_plugin_name", "component_plugin_version",
    ];
    const steps = Object.fromEntries(Object.entries(refs).map(([id, node]) => {
      const fields = Object.fromEntries(Object.entries(node).filter(([key, value]) => {
        if (omitted.includes(key)) return false;
        return !((key === "input_mapping" || key === "output_mapping") && JSON.stringify(value) === "{}");
      }));
      if (id === "fetch_lists" || id === "generate") {
        fields.data = Object.fromEntries(Object.entries(node.data ?? {}).filter(
          ([key]) => !["system", "user", "cinatra_llm"].includes(key),
        ));
      }
      const next = flow.control_flow_connections
        .filter((edge) => edge.from_node.$component_ref === id)
        .map(({ from_branch, to_node }) => from_branch ? `${from_branch} -> ${to_node.$component_ref}` : to_node.$component_ref)
        .sort();
      const reads = flow.data_flow_connections
        .filter((edge) => edge.destination_node.$component_ref === id)
        .map((edge) => `${edge.destination_input} <- ${edge.source_node.$component_ref}.${edge.source_output}`)
        .sort();
      return [id, { ...fields, next, reads }];
    }));
    return { start: flow.start_node.$component_ref, steps };
  }

  const passthrough = { component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST" };
  const bridge = { component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST" };
  const runId = { agent_run_id: "{{ agent_run_id }}" };

  // Compare the start, every step, its calls and templates, and all control and data connections.
  // Leave out prompt and message texts, jq programs, declared inputs and outputs, and provider choice.
  // When a new pin changes the flow, update this statement of the graph deliberately.
  const statedGraph = {
    start: "start",
    steps: {
      start: { component_type: "StartNode", next: ["fetch_lists"], reads: [] },
      fetch_lists: { ...bridge, data: { agent_id: "email-recipient-selection-agent", ...runId },
        next: ["read_branch"], reads: ["agent_run_id <- start.agent_run_id"] },
      read_branch: { component_type: "BranchingNode", mapping: { ok: "ok" },
        next: ["default -> lists_refuse", "ok -> scope_gate"], reads: ["listsRead <- fetch_lists.listsRead"] },
      lists_refuse: { ...passthrough, data: { tool: "run_refuse", input: { sentence: "The lists in your CRM could not be read, so no recipients were selected and nothing was added to the campaign." }, ...runId },
        next: ["lists_refused"], reads: ["agent_run_id <- start.agent_run_id"] },
      lists_refused: { component_type: "OutputMessageNode", next: ["end"], reads: [] },
      scope_gate: { component_type: "InputMessageNode", next: ["generate"], reads: ["lists <- fetch_lists.lists"] },
      generate: { ...bridge, data: { agent_id: "email-recipient-selection-agent", ...runId },
        next: ["review_ref_wrap"], reads: ["accountScope <- scope_gate.accountScope", "agent_run_id <- start.agent_run_id"] },
      review_ref_wrap: { component_type: "PluginTemplateNode", template: "{\"recipientsRef\": {{ confirmedRecipientsRef | tojson | replace('`', '\\\\u0060') }}}",
        next: ["review_ref"], reads: ["confirmedRecipientsRef <- generate.confirmedRecipientsRef"] },
      review_ref: { component_type: "PluginExtractNode",
        next: ["review_ref_branch"], reads: ["text <- review_ref_wrap.output"] },
      review_ref_branch: { component_type: "BranchingNode", mapping: { ok: "ok" },
        next: ["default -> selection_summary", "ok -> read_recipients"], reads: ["verdict <- review_ref.verdict"] },
      read_recipients: { ...passthrough, data: { tool: "objects_read", input: { objectId: "{{ listRef }}" }, ...runId },
        next: ["review_rows_wrap"], reads: ["agent_run_id <- start.agent_run_id", "listRef <- review_ref.listRef"] },
      review_rows_wrap: { component_type: "PluginTemplateNode", template: "{\"type\": {{ type | tojson | replace('`', '\\\\u0060') }}, \"data\": {{ data | tojson | replace('`', '\\\\u0060') }}, \"cap\": 200}",
        next: ["review_rows"], reads: ["data <- read_recipients.data", "type <- read_recipients.type"] },
      review_rows: { component_type: "PluginExtractNode",
        next: ["review_rows_branch"], reads: ["text <- review_rows_wrap.output"] },
      review_rows_branch: { component_type: "BranchingNode", mapping: { none: "none", ok: "ok", over: "over" },
        next: ["default -> review_refuse", "none -> apply_wrap", "ok -> approval_gate", "over -> apply_wrap"], reads: ["verdict <- review_rows.verdict"] },
      review_refuse: { ...passthrough, data: { tool: "run_refuse", input: { sentence: "{{ sentence }}" }, ...runId },
        next: ["review_refused"], reads: ["agent_run_id <- start.agent_run_id", "sentence <- review_rows.sentence"] },
      review_refused: { component_type: "OutputMessageNode", next: ["end"], reads: ["sentence <- review_rows.sentence"] },
      approval_gate: { component_type: "InputMessageNode", next: ["apply_wrap"], reads: ["rows <- review_rows.rows"] },
      apply_wrap: { component_type: "PluginTemplateNode", template: "{\"data\": {{ data | tojson | replace('`', '\\\\u0060') }}, \"review\": {{ review | tojson | replace('`', '\\\\u0060') }}, \"answer\": {{ userResponse | tojson | replace('`', '\\\\u0060') }}}",
        next: ["apply_pick"], reads: ["data <- read_recipients.data", "review <- review_rows.verdict", "userResponse <- approval_gate.userResponse"] },
      apply_pick: { component_type: "PluginExtractNode", next: ["apply_branch"], reads: ["text <- apply_wrap.output"] },
      apply_branch: { component_type: "BranchingNode", mapping: { ok: "ok", unchanged: "unchanged" },
        next: ["default -> apply_refuse", "ok -> apply", "unchanged -> selection_summary"], reads: ["verdict <- apply_pick.verdict"] },
      apply_refuse: { ...passthrough, data: { tool: "run_refuse", input: { sentence: "{{ sentence }}" }, ...runId },
        next: ["apply_refused"], reads: ["agent_run_id <- start.agent_run_id", "sentence <- apply_pick.sentence"] },
      apply_refused: { component_type: "OutputMessageNode", next: ["end"], reads: ["sentence <- apply_pick.sentence"] },
      apply: { ...passthrough, data: { tool: "objects_update", input: { objectId: "{{ listRef }}", data: "{{ patch }}" }, ...runId },
        next: ["selection_summary"], reads: ["agent_run_id <- start.agent_run_id", "listRef <- review_ref.listRef", "patch <- apply_pick.patch"] },
      selection_summary: { component_type: "OutputMessageNode",
        next: ["end"], reads: ["overCount <- review_rows.overCount", "proposedCount <- generate.recipientCount", "recipientCount <- apply_pick.keptCount", "reviewCap <- review_rows.cap"] },
      end: { component_type: "EndNode",
        next: [], reads: ["campaignId <- start.campaignId", "confirmedRecipients <- apply_pick.kept", "confirmedRecipientsRef <- generate.confirmedRecipientsRef", "recipientCount <- apply_pick.keptCount", "userResponse <- approval_gate.userResponse"] },
    },
  };

  it("the whole graph of the flow is the one stated here", () => {
    expect(graphOf(pinnedFlow)).toEqual(statedGraph);
  });

  it("only the two model steps declare tools, and no retired primitive is named", () => {
    const refs = pinnedFlow.$referenced_components;
    const toolSteps = Object.keys(refs).filter((id) => refs[id].metadata?.cinatra?.tools !== undefined);
    expect(toolSteps.sort()).toEqual(["fetch_lists", "generate"]);
    expect(JSON.stringify(pinnedFlow)).not.toContain("email_outreach_recipients_update");
  });

  it("a changed step or connection is told apart", () => {
    const missingRunId = structuredClone(pinnedFlow);
    delete missingRunId.$referenced_components.apply.data!.agent_run_id;
    expect(graphOf(missingRunId)).not.toEqual(statedGraph);

    const redirected = structuredClone(pinnedFlow);
    const edge = redirected.control_flow_connections.find((e) => e.from_node.$component_ref === "review_refused")!;
    edge.to_node.$component_ref = "selection_summary";
    expect(graphOf(redirected)).not.toEqual(statedGraph);

    const changedTool = structuredClone(pinnedFlow);
    changedTool.$referenced_components.apply_refuse.data!.tool = "objects_read";
    expect(graphOf(changedTool)).not.toEqual(statedGraph);
  });
});

describe("the recipients write has no second road (cinatra#4513)", () => {
  it("no recipients update tool is registered beside the generic objects_update write", () => {
    const second = Object.keys(AGENT_BUILDER_TOOL_META).filter((name) => name.endsWith("recipients_update"));
    expect(second, "a second recipients write is registered").toEqual([]);
    expect(Object.keys(AGENT_BUILDER_TOOL_META).filter((name) => /recipient/i.test(name))).toEqual([]);
    const handlers = Object.keys(createAgentBuilderPrimitiveHandlers());
    expect(handlers).toContain("agent_list");
    expect(handlers.filter((name) => name.endsWith("recipients_update"))).toEqual([]);
    expect(handlers.filter((name) => /recipient/i.test(name))).toEqual([]);
  });
});
