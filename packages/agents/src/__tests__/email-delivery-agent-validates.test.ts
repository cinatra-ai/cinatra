/**
 * email-delivery-agent OAS — what core holds of the pinned delivery flow.
 *
 * Since the pin of cinatra#5849 (the pack's main) the send waits on core's
 * publish card instead of a confirmation screen of its own: the flow files the
 * recipient records and reads what the send mails with generic flow steps, and
 * its one publishing step is a model bridge step that sends each approved
 * email through the email connector. The flow's own shape is tested in the
 * pack's repository; this file holds what core relies on: the flow passes
 * core's flow check, the send is the one publishing step and names its agent
 * to the bridge, and the flow declares no screen of its own.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { describe, it, expect } from "vitest";

import { validateOasAgentJson } from "../validate-agent-json";

const oasPath = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/email-delivery-agent/cinatra/oas.json",
);
const pkgPath = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/email-delivery-agent/package.json",
);

type Component = {
  component_type?: string;
  url?: string;
  data?: Record<string, unknown>;
  metadata?: { cinatra?: Record<string, unknown> };
};

const oas = JSON.parse(fs.readFileSync(oasPath, "utf8")) as Record<string, unknown>;
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
  cinatra?: { hasApprovalGates?: boolean };
};
const refs = oas.$referenced_components as Record<string, Component>;

describe("email-delivery-agent OAS — the send waits on core's publish card", () => {
  it("validateOasAgentJson returns zero errors (full hermetic gate)", () => {
    const errors = validateOasAgentJson(oas);
    expect(errors).toEqual([]);
  });

  it("the send is the flow's one publishing step: a model bridge step that names its agent", () => {
    const publishing = Object.entries(refs).filter(([, c]) => c.metadata?.cinatra?.publishes === true);
    expect(publishing.map(([id]) => id)).toEqual(["send"]);
    const send = refs.send;
    expect(send.component_type).toBe("ApiNode");
    expect(send.url).toBe("{{CINATRA_BASE_URL}}/api/llm-bridge");
    expect(send.data?.agent_id).toBe("email-delivery-agent");
    expect(send.metadata?.cinatra?.requiresApproval).toBe(false);
  });

  it("the flow declares no screen and no approval step of its own", () => {
    const meta = (oas.metadata as { cinatra?: { hitlScreens?: unknown } } | undefined)?.cinatra;
    expect(meta?.hitlScreens).toBeUndefined();
    const approvals = Object.values(refs).filter((c) => c.metadata?.cinatra?.requiresApproval === true);
    expect(approvals).toEqual([]);
    expect(pkg.cinatra?.hasApprovalGates).toBe(false);
  });

  it("no FlowNode / TriggerWaitNode components remain", () => {
    const types = new Set(Object.values(refs).map((c) => c.component_type));
    expect(types.has("FlowNode")).toBe(false);
    expect(types.has("TriggerWaitNode")).toBe(false);
  });
});
