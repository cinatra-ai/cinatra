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

  it("the pinned flow has no gate of its own: the send waits on the publish card", () => {
    const refs = oas.$referenced_components as Record<string, { component_type?: string }>;
    const gates = Object.keys(refs).filter((id) => refs[id].component_type === "InputMessageNode");
    expect(gates).toEqual([]);
    expect(refs.send?.component_type).toBe("ApiNode");
  });
});
