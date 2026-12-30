// red-first-expect: verifyContextRecord) is not a function
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import fixture from "../../../../docker/wayflow/tests/fixtures/context_slot_records.json";
import {
  computeContextAttestation,
  computeContextAttestationV2,
  evaluateContextAttestation,
  parseInjectedContextNodeId,
} from "../context-attestation";
import { verifyContextRecord } from "../context-route-support";

const { key, contextId, expiry, rows } = fixture;
const nowMs = expiry * 1000;

describe("loader context records", () => {
  for (const row of rows) {
    for (const { record, nodeId, encoded, attestation } of row.steps) {
      if (!record) continue;
      it(`${row.name} / ${nodeId}`, () => {
        expect(verifyContextRecord({
          key, contextId, nowMs,
          nodeIdHeader: nodeId,
          record: encoded,
          attestationHeader: attestation,
          packageName: record.packageName,
          slotId: record.slotId,
          expectedKind: nodeId.endsWith("-resolve_context") ? "resolve" : "finalize",
        })).toEqual({ ok: true, slots: record.slots });
      });
    }
  }
});

const step = rows[1].steps[0];
const record = step.record!;
const [first, second] = record.slots;
const node = step.nodeId;
function sign(value: unknown) {
  const record = Buffer.from(JSON.stringify(value)).toString("base64url");
  const sig = createHmac("sha256", key)
    .update(`v3\n${contextId}\n${node}\n${expiry}\n${record}`)
    .digest("hex");
  return { record, attestationHeader: `v3:${expiry}:${sig}` };
}

const valid = {
  key, contextId, nowMs,
  nodeIdHeader: node,
  packageName: record.packageName,
  slotId: record.slotId,
  expectedKind: "resolve" as const,
  ...sign(record),
};

it("accepts the starting proof only on the record path", () => {
  expect(verifyContextRecord(valid)).toEqual({ ok: true, slots: record.slots });
  expect(evaluateContextAttestation({ ...valid, runOas: null })).toMatchObject({
    ok: false, code: "attestation_missing",
  });
});

const changes: [string, Partial<Parameters<typeof verifyContextRecord>[0]>][] = [
  ["missing context", { contextId: null }],
  ["missing key", { key: null }],
  ["missing node", { nodeIdHeader: null }],
  ["missing proof", { attestationHeader: null }],
  ["other run", { contextId: "another" }],
  ["other node", { nodeIdHeader: "ctx-second-resolve_context" }],
  ["resolve on finalize", { expectedKind: "finalize" }],
  ["expired", { nowMs: nowMs + 60_001 }],
  ["far future", { nowMs: nowMs - 600_001 }],
  ["altered record", { record: sign({ ...record, slots: [first] }).record }],
  ["altered signature", { attestationHeader: valid.attestationHeader.replace(/.$/, c => c === "0" ? "1" : "0") }],
  ["other body package", { packageName: "@example-org/other" }],
  ["other body slot", { slotId: second.slotId }],
  ["missing record", { record: null }],
  ["v2", { attestationHeader: `v2:${expiry}:${computeContextAttestationV2(key, contextId, node, expiry)}` }],
  ["v1", { attestationHeader: `v1:${computeContextAttestation(key, contextId, node)}` }],
];

it.each(changes)("refuses %s", (_, change) => {
  expect(verifyContextRecord({ ...valid, ...change }).ok).toBe(false);
});

it.each([
  ["zero maximum", { slots: [{ ...first, maxItems: 0 }] }],
  ["fractional maximum", { slots: [{ ...first, maxItems: 1.5 }] }],
  ["minimum above maximum", { slots: [{ ...first, minItems: 4, maxItems: 3 }] }],
  ["unknown sibling key", { slots: [first, { ...second, extra: true }] }],
  ["unknown record key", { extra: true }],
  ["duplicate slot", { slots: [first, first] }],
  ["absent requested slot", { slots: [second] }],
  ["non-list slots", { slots: first }],
  ["different signed slot", { slotId: second.slotId }],
] as const)("refuses a correctly signed record with %s", (_, change) => {
  expect(verifyContextRecord({ ...valid, ...sign({ ...record, ...change }) }).ok).toBe(false);
});

it("refuses a correctly signed record on a node outside the step grammar", () => {
  const other = "made-up-node";
  const signature = createHmac("sha256", key)
    .update(`v3\n${contextId}\n${other}\n${expiry}\n${valid.record}`)
    .digest("hex");
  expect(verifyContextRecord({ ...valid, nodeIdHeader: other, attestationHeader: `v3:${expiry}:${signature}` }))
    .toMatchObject({ ok: false, code: "attestation_node_unrecognized" });
});

it("refuses a correctly signed record on the step of another slot", () => {
  const other = "ctx-second-resolve_context";
  const signature = createHmac("sha256", key)
    .update(`v3\n${contextId}\n${other}\n${expiry}\n${valid.record}`)
    .digest("hex");
  expect(verifyContextRecord({ ...valid, nodeIdHeader: other, attestationHeader: `v3:${expiry}:${signature}` }))
    .toMatchObject({ ok: false, code: "attestation_slot_mismatch" });
});

describe("parseInjectedContextNodeId", () => {
  it("parses the three injected ApiNode kinds", () => {
    expect(parseInjectedContextNodeId("ctx-ideaContext-resolve_context")).toEqual(
      { slotId: "ideaContext", kind: "resolve" },
    );
    expect(
      parseInjectedContextNodeId("ctx-ideaContext-finalize_interactive"),
    ).toEqual({ slotId: "ideaContext", kind: "finalize" });
    expect(
      parseInjectedContextNodeId("ctx-ideaContext-finalize_autonomous"),
    ).toEqual({ slotId: "ideaContext", kind: "finalize" });
  });

  it("keeps hyphenated slot ids intact (suffix match)", () => {
    expect(
      parseInjectedContextNodeId("ctx-a-b-c-resolve_context"),
    ).toEqual({ slotId: "a-b-c", kind: "resolve" });
  });

  it("rejects non-context node kinds and malformed ids", () => {
    for (const bad of [
      "ctx-slot-start",
      "ctx-slot-select_mode",
      "ctx-slot-emit_context_payload",
      "ctx-slot-context_select_gate",
      "ctx-slot-end",
      "ctx--resolve_context",
      "context_slot",
      "resolve_context",
      "",
    ]) {
      expect(parseInjectedContextNodeId(bad)).toBeNull();
    }
  });
});
