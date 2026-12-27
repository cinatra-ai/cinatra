import { beforeEach, expect, it, vi } from "vitest";
import { agentHitlScreenStateForRun as screen } from "../agent-hitl-screen-core";
import { resolveAgentHitlSubmitGate } from "../agent-hitl-screen-submit";
import { deriveRunHitlContext } from "../hitl-context";
import type { AgentRunRecord } from "../store";

const { interrupt, durable, template } = vi.hoisted(() => ({
  interrupt: vi.fn(),
  durable: vi.fn(),
  template: vi.fn(),
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", () => ({
  readLatestAgUiInterrupt: interrupt,
}));
vi.mock("../store", () => ({
  readLatestDurableHitlGateArtifact: durable,
  readAgentTemplateById: template,
}));
vi.mock("../review-task-actions", () => ({ approveReviewTaskInternal: vi.fn() }));

const setup = {
  id: "run", templateId: "template", status: "pending_approval", a2aTaskId: null,
} as AgentRunRecord;
const wayflow = { ...setup, a2aTaskId: "task" };
const schema = { type: "object", properties: { name: { type: "string" } } };
const logError = new Error("interrupt unavailable");
const rowError = new Error("gate unavailable");

beforeEach(() => {
  interrupt.mockReset().mockResolvedValue(null);
  durable.mockReset().mockResolvedValue(null);
  template.mockReset().mockResolvedValue({ inputSchema: schema });
});

// Before the fix the failed read is answered as no screen.
// red-first-expect: promise resolved
it("reports the first failure for WayFlow while ordinary polling keeps its fallback", async () => {
  interrupt.mockRejectedValue(logError);
  durable.mockRejectedValue(rowError);
  await expect(deriveRunHitlContext(wayflow)).resolves.toMatchObject({
    reviewTaskId: "wayflow-task", xRenderer: "",
  });
  await expect(screen(wayflow)).rejects.toBe(logError);
});

it("recovers from a failed interrupt only with a usable durable gate", async () => {
  interrupt.mockRejectedValue(logError);
  const gate = { reviewTaskId: "saved", xRenderer: "form", inputSchema: schema };
  durable.mockResolvedValueOnce({ ...gate, values: {} });
  await expect(screen(wayflow)).resolves.toMatchObject({ state: "asking", gate });
  await expect(screen(wayflow)).rejects.toBe(logError);
  durable.mockResolvedValueOnce({ ...gate, xRenderer: "" });
  await expect(screen(wayflow)).rejects.toBe(logError);
});

it("returns none for WayFlow only when both reads find nothing", async () => {
  await expect(screen(wayflow)).resolves.toEqual({ state: "none" });
  durable.mockRejectedValueOnce(rowError);
  await expect(screen(wayflow)).rejects.toBe(rowError);
});

it("uses the setup fallback after two misses and propagates an interrupt failure", async () => {
  await expect(screen(setup)).resolves.toMatchObject({
    state: "asking", gate: { reviewTaskId: "setup-run", inputSchema: schema },
  });
  interrupt.mockRejectedValueOnce(logError);
  await expect(screen(setup)).rejects.toBe(logError);
});

it("accepts only the grouped setup gate when the interrupt read fails", async () => {
  interrupt.mockRejectedValue(logError);
  const id = `setup-${setup.id}`;
  await expect(resolveAgentHitlSubmitGate(setup, id)).resolves.toStrictEqual({
    reviewTaskId: id, fieldName: undefined,
  });
  await expect(resolveAgentHitlSubmitGate(setup, "setup-other")).resolves.toBeNull();
  await expect(resolveAgentHitlSubmitGate(setup, id, "name")).resolves.toBeNull();
  await expect(screen(setup)).rejects.toBe(logError);
});

it("reports a failed setup schema read with or without a thin interrupt", async () => {
  const error = new Error("template unavailable");
  template.mockRejectedValue(error);
  await expect(screen(setup)).rejects.toBe(error);
  interrupt.mockResolvedValueOnce({ schema: {} });
  await expect(screen(setup)).rejects.toBe(error);
});
