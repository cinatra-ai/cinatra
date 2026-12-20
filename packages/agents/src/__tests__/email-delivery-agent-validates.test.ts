/**
 * email-delivery-agent OAS — the pinned flow passes the host's own validator.
 *
 * The flow's shape (the send waits on the publish card, then sends each
 * approved email through the email connector) is tested in the agent's own
 * repository, cinatra-ai/email-delivery-agent. The host keeps only its own
 * check: the pinned service description validates without errors.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { describe, it, expect } from "vitest";

import { validateOasAgentJson } from "../validate-agent-json";

const oasPath = path.resolve(
  __dirname,
  "../../../../extensions/cinatra-ai/email-delivery-agent/cinatra/oas.json",
);

const oas = JSON.parse(fs.readFileSync(oasPath, "utf8")) as Record<string, unknown>;

describe("email-delivery-agent OAS — the pinned flow validates", () => {
  it("validateOasAgentJson returns zero errors (full hermetic gate)", () => {
    const errors = validateOasAgentJson(oas);
    expect(errors).toEqual([]);
  });

  // cinatra#6461: the flow's one input step is its own choice of the sending
  // address, asked only when the calling agent hands in no sender; the send
  // still waits on the publish card, not on a gate of the flow.
  it("the pinned flow's one gate is the sender choice: the send waits on the publish card", () => {
    const refs = oas.$referenced_components as Record<string, { component_type?: string; metadata?: { cinatra?: { choice?: { rowsFrom?: string }; publishes?: boolean } } }>;
    const gates = Object.keys(refs).filter((id) => refs[id].component_type === "InputMessageNode");
    expect(gates).toEqual(["sender_gate"]);
    expect(refs.sender_gate?.metadata?.cinatra?.choice?.rowsFrom).toBe("senders");
    expect(refs.send?.component_type).toBe("ApiNode");
    // The compiler gates only a node that declares it publishes: the send must.
    expect(refs.send?.metadata?.cinatra?.publishes).toBe(true);
  });
});
