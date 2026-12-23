/**
 * email-delivery-agent OAS — the pinned flow passes the host's own validator.
 *
 * The flow's shape (the send waits on the publish card, then sends each
 * approved email through the email connector) is tested in the agent's own
 * repository, cinatra-ai/email-delivery-agent. The host keeps only its own
 * check: the pinned service description validates without errors.
 *
 * cinatra#6415 stage 5: the three agents that offer the sending addresses
 * (this one, the outreach agent and the test delivery agent) read them in a
 * step that may fail without stopping the run (`metadata.cinatra.optional`,
 * could_not_run, no list as the default). The compile accepts that around a
 * call to a connector's tool only when the host sees that tool's registration
 * declare `passthroughStep: "read"`. A bare process registers no connector and
 * refuses all three, so the checks here run with the connector's declaration
 * loaded: the host's reader is answered from the tool the flow names, as the
 * connector's registration does. The mount-side half, that the loader wraps each
 * of the three reads in a catch node, is pinned on the real packs in
 * docker/wayflow/tests/test_repo_agents_load.py.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { beforeEach, describe, it, expect, vi } from "vitest";

import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";
import { validateOasAgentJson } from "../validate-agent-json";
import { checkOptionalSteps, readOptionalStepToolReadingsFor } from "../validate-oas-runtime-invariants";

/** The tools the connector's registrations declare a flow step may call as a read; each case fills it. */
const connector = vi.hoisted(() => ({ declaredReads: new Set<string>() }));
vi.mock("@/lib/extension-self-mcp", () => ({
  readDeclaredStepOf: async (tool: string) => (connector.declaredReads.has(tool) ? "read" : null),
}));

const extensionsDir = path.resolve(__dirname, "../../../../extensions/cinatra-ai");
const oasPathOf = (dir: string) => path.join(extensionsDir, dir, "cinatra", "oas.json");
const oasOf = (dir: string) => JSON.parse(fs.readFileSync(oasPathOf(dir), "utf8")) as Record<string, unknown>;

type Node = {
  component_type?: string;
  data?: { tool?: string };
  metadata?: { cinatra?: { choice?: { rowsFrom?: string }; publishes?: boolean; optional?: Record<string, unknown> } };
};
const refsOf = (doc: Record<string, unknown>) => doc.$referenced_components as Record<string, Node>;

const oas = oasOf("email-delivery-agent");

beforeEach(() => {
  __resetRegistryCacheForTests();
  connector.declaredReads.clear();
});

describe("email-delivery-agent OAS — the pinned flow validates", () => {
  it("validateOasAgentJson returns zero errors (full hermetic gate)", async () => {
    connector.declaredReads.add(refsOf(oas).sender_list!.data!.tool!);
    const errors = validateOasAgentJson(oas, { toolReadings: await readOptionalStepToolReadingsFor(oas) });
    expect(errors).toEqual([]);
  });

  // cinatra#6461: the flow's one input step is its own choice of the sending
  // address, asked only when the calling agent hands in no sender; the send
  // still waits on the publish card, not on a gate of the flow.
  it("the pinned flow's one gate is the sender choice: the send waits on the publish card", () => {
    const refs = refsOf(oas);
    const gates = Object.keys(refs).filter((id) => refs[id].component_type === "InputMessageNode");
    expect(gates).toEqual(["sender_gate"]);
    expect(refs.sender_gate?.metadata?.cinatra?.choice?.rowsFrom).toBe("senders");
    expect(refs.send?.component_type).toBe("ApiNode");
    // The compiler gates only a node that declares it publishes: the send must.
    expect(refs.send?.metadata?.cinatra?.publishes).toBe(true);
  });

  // The guarantee the retired send-confirmation gate test carried (every campaign
  // send pauses at an explicit confirmation, cinatra#1961): the send step is the
  // declared publishing step, so the application holds the run in front of it on
  // its own publish card and nothing is sent before the person's decision.
  // red-first-pin: the send is the declared publishing step and shows what goes out on its publish card
  it("the send is the declared publishing step and shows what goes out on its publish card", () => {
    const refs = oas.$referenced_components as Record<string, { metadata?: { cinatra?: Record<string, unknown> } }>;
    const send = refs.send?.metadata?.cinatra ?? {};
    expect(send.publishes).toBe(true);
    const rows = send.publishRows as Array<{ label: string; input: string }>;
    expect(rows.map((r) => r.input)).toEqual(["senderEmail", "recipients", "emailBodies", "callToAction"]);
    const publishing = Object.keys(refs).filter((id) => refs[id].metadata?.cinatra?.publishes === true);
    expect(publishing).toEqual(["send"]);
  });
});

// Each agent's folder and the step that reads the sending addresses.
const SENDER_READS = [
  { dir: "email-delivery-agent", step: "sender_list" },
  { dir: "email-outreach-agent", step: "from_list" },
  { dir: "email-test-delivery-agent", step: "from_list" },
] as const;

describe.each(SENDER_READS)("$dir — the read of the sending addresses is optional (cinatra#6415)", ({ dir, step }) => {
  const toolOf = () => refsOf(oasOf(dir))[step]!.data!.tool!;

  it("declares only that read optional: could_not_run, and no list as the default", () => {
    const refs = refsOf(oasOf(dir));
    const declared = Object.keys(refs).filter((id) => "optional" in (refs[id]!.metadata?.cinatra ?? {}));
    expect(declared).toEqual([step]);
    expect(refs[step]!.component_type).toBe("ApiNode");
    const optional = refs[step]!.metadata!.cinatra!.optional!;
    expect(optional.tolerates).toEqual(["could_not_run"]);
    expect(optional.defaults).toEqual({ items: null });
  });

  it("passes the host's check when the connector's tool is declared a read", async () => {
    connector.declaredReads.add(toolOf());
    const doc = oasOf(dir);
    const res = checkOptionalSteps(doc, await readOptionalStepToolReadingsFor(doc));
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
  });

  it("compiles with the connector loaded, and keeps the declaration", async () => {
    connector.declaredReads.add(toolOf());
    const oasSourcePath = oasPathOf(dir);
    const res = await compileOasAgentJson({
      packageName: `@cinatra-ai/${dir}`,
      oasSourcePath,
      registryPath: path.join(path.dirname(oasSourcePath), "no-registry-6415.json"),
    });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) return;
    expect(res.value.optionalApiSteps).toEqual({
      [step]: expect.objectContaining({ tolerates: ["could_not_run"], defaults: { items: null } }),
    });
  });

  it("is refused when no connector registration declares the tool a read", async () => {
    const doc = oasOf(dir);
    const res = checkOptionalSteps(doc, await readOptionalStepToolReadingsFor(doc));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(
        res.error.startsWith(
          `OPTIONAL_NOT_READ_ONLY: node "${step}" is a passthrough step whose tool the passthrough route does not classify as a read`,
        ),
      ).toBe(true);
    }
  });
});
