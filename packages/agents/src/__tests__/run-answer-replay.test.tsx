// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgenticRunPanel, type SerializedAgentRunMessage } from "../agentic-run-panel";
import { OrchestratorStepperPanel } from "../orchestrator-stepper-panel";
import { useAgUiRunStream } from "../use-ag-ui-run-stream";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
const readMessages = vi.hoisted(() => vi.fn());
const readRun = vi.hoisted(() => vi.fn());
vi.mock("../store", () => ({
  readAgentRunById: readRun,
  readAgentRunMessages: readMessages,
}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({
    user: { id: "reader" }, session: { activeOrganizationId: "org" },
  }),
  requireActorContext: async () => ({ principalId: "reader" }),
  isPlatformAdmin: () => false,
  resolveActorGrantsForUserInOrg: async () => ({ teamIds: [], projectGrants: [] }),
}));
vi.mock("@/lib/objects-store", () => ({ listObjectsByFilter: () => [] }));
vi.mock("@/lib/artifacts/artifact-service", () => ({ readArtifactForDetail: vi.fn() }));
vi.mock("@/lib/db/pooled", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/db/pooled")>(),
  getPooledDb: () => ({ query: async () => ({ rows: [] }) }),
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));

class Source {
  static current: Source;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  constructor() { Source.current = this; }
  addEventListener() {}
  close() {}
  emit(type: string, delta?: string, fields?: Record<string, unknown>) {
    act(() => {
      this.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type, delta, ...fields }) }));
    });
  }
}

beforeEach(() => {
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("fetch", async () => Response.json({ reviewGate: { ref: null, awaiting: false } }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  readRun.mockReset();
  readMessages.mockReset();
});

const stored = { text: "Answer", blank: " ", none: null };
type Status = "completed" | "running";
type Host = "page" | "chat";

function mount(status: Status, value: keyof typeof stored, host: Host, messages: SerializedAgentRunMessage[] = []) {
  readMessages.mockResolvedValue(messages);
  const streamedText = stored[value];
  readRun.mockResolvedValue({ id: "run", orgId: "org", status, streamedText, stepResults: [] });
  render(
    <AgenticRunPanel
      runId="run"
      initialStatus={status}
      initialMessages={messages}
      initialError={null}
      agUiEnabled
      {...(host === "chat" ? { surface: "chat" as const } : { initialStreamedText: streamedText ?? undefined })}
    />,
  );
  return Source.current;
}

function stream(source: Source, text: string) {
  source.emit("RUN_STARTED");
  source.emit("TEXT_MESSAGE_START");
  source.emit("TEXT_MESSAGE_CONTENT", text);
  source.emit("TEXT_MESSAGE_END");
}

/** With no messages, the card supplies the completed run's answer. */
async function check(status: Status, answer: string) {
  if (status === "completed") {
    await waitFor(() => expect(document.querySelector("[data-run-completion-evidence]")
      ?.getAttribute("data-run-completion-evidence")).toBe(answer ? "transcript" : "none"));
  }
  expect(document.querySelectorAll('[data-run-review-slot="working"]')).toHaveLength(status === "running" ? 1 : 0);
  const occurrences = document.body.textContent?.match(/Answer/g) ?? [];
  expect(occurrences).toHaveLength(answer ? 1 : 0);
  expect(screen.queryByText("Agent output")).toBeNull();
  const rows = document.querySelectorAll('[data-run-transcript-row="final"]');
  expect(rows).toHaveLength(answer ? 1 : 0);
  if (answer) {
    expect(document.querySelector("[data-run-completion]")?.nextElementSibling).toBe(rows[0]);
    expect(rows[0].querySelector("[data-run-transcript-body]")?.textContent).toBe(answer);
  }
}

it("keeps the stored answer once throughout a full replay", async () => {
  const source = mount("completed", "text", "page");
  await screen.findByText("Answer");
  stream(source, "Answer");
  const duringReplay = document.body.textContent;
  source.emit("RUN_FINISHED");
  await check("completed", "Answer");
  expect(duringReplay).not.toContain("Agent output");
  expect(duringReplay?.match(/Answer/g)).toHaveLength(1);
});

const cases = (["completed", "running"] as const).flatMap(status =>
  (["text", "blank", "none"] as const).flatMap(value =>
    [true, false].flatMap(replay =>
      (["page", "chat"] as const).map(host => ({ status, value, replay, host })),
    ),
  ),
);

it.each(cases)("$host $status stored=$value replay=$replay", async ({ status, value, replay, host }) => {
  const source = mount(status, value, host);
  if (replay) {
    stream(source, "Answer");
    if (status === "completed") source.emit("RUN_FINISHED");
  }
  await check(status, status === "completed" ? stored[value]?.trim() ?? "" : "");
});

it("shows the stored answer once when the run completes while the page is open", async () => {
  const source = mount("running", "none", "page");
  stream(source, "Draft");
  await check("running", "");
  expect(document.body.textContent).not.toContain("Draft");
  readRun.mockResolvedValue({ id: "run", orgId: "org", status: "completed", streamedText: "Answer" });
  source.emit("RUN_FINISHED");
  await check("completed", "Answer");
  expect(document.body.textContent).not.toContain("Draft");
});

type Body = SerializedAgentRunMessage["body"];
function row(body: Body, index: number): SerializedAgentRunMessage {
  return {
    id: String(index), runId: "run", sequence: index + 1, body,
    role: body.role, messageType: body.messageType,
    toolCallId: "toolCallId" in body ? body.toolCallId : null,
    toolName: "toolName" in body ? body.toolName : null,
    createdAt: "2026-01-01T00:00:00Z",
  };
}

const final: Body = { messageType: "final", role: "assistant", text: "Answer" };
const assistant: Body = { messageType: "text", role: "assistant", text: "Answer" };
const user: Body = { messageType: "text", role: "user", text: "Question" };
const tool: Body = { messageType: "tool_result", role: "tool", toolCallId: "call", toolName: "read", result: "Result" };

const note: Body = { ...assistant, text: "Note" };
const transcripts: { name: string; bodies: Body[]; fails?: boolean }[] = [
  { name: "equal finals", bodies: [final, user, final, tool, note] },
  { name: "last final", bodies: [{ ...final, text: "Earlier" }, user, final, tool, note] },
  { name: "matching assistant", bodies: [{ ...assistant, text: " Answer " }, user, final, tool, note] },
  { name: "assistant alone", bodies: [assistant] },
  { name: "failed read", bodies: [user, final, tool, note], fails: true },
];

for (const host of ["page", "chat"] as const) {
  it.each(transcripts)(host + " $name", async ({ bodies, fails }) => {
    if (fails) readMessages.mockRejectedValueOnce(new Error("unavailable"));
    mount("completed", "none", host, bodies.map(row));
    await waitFor(() => expect(readMessages).toHaveBeenCalledWith("run"));
    const card = document.querySelector("[data-run-completion]")!;
    expect(card.getAttribute("data-run-completion-evidence")).toBe("transcript");
    expect(document.querySelector('[data-run-review-slot="working"]')).toBeNull();
    expect(card.textContent).toContain("Its output is in the run transcript below.");
    expect(card.nextElementSibling).toBe(screen.getByText("Answer").closest("[data-run-transcript-row]")?.parentElement);
    expect(document.body.textContent?.match(/Answer/g)).toHaveLength(1);
    expect(screen.queryByText("Agent output")).toBeNull();
    const alone = bodies.length === 1;
    expect(Array.from(document.querySelectorAll("[data-run-transcript-label]"), el => el.textContent))
      .toEqual(alone ? ["Assistant"] : ["Input", "Final response", "Tool result: read", "Assistant"]);
    expect(Array.from(document.querySelectorAll("[data-run-transcript-body]"), el => el.textContent))
      .toEqual(alone ? ["Answer"] : ["Question", "Answer", "Result", "Note"]);
  });

  it(host + " draws a newer answer once below the card", async () => {
    readMessages.mockResolvedValueOnce([user, final].map(row));
    mount("completed", "none", host, [user, { ...assistant, text: "Draft" }].map(row));
    await screen.findByText("Answer");
    await check("completed", "Answer");
    expect(screen.getByText("Draft")).toBeTruthy();
  });
}

function interrupt(source: Source) {
  source.emit("INTERRUPT", undefined, {
    schema: { type: "object", title: "Approve draft" },
    xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID, values: {}, reviewTaskId: "review",
  });
}

for (const host of ["page", "chat", "stepper"] as const) {
  it.each([false, true])(host + " replay interrupt=%s", async withInterrupt => {
    if (host === "stepper") {
      readRun.mockResolvedValue({ id: "run", orgId: "org", status: "completed", streamedText: "Answer" });
      readMessages.mockResolvedValue([]);
      render(<OrchestratorStepperPanel
        runId="run" initialStatus="completed" initialError={null} agUiEnabled
        agentId="test/agent" templateId="template" lgThreadId={null}
        stepperSteps={[{ index: 1, stepNumber: 0, label: "Confirm", xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID }]}
      />);
    } else {
      mount("completed", "text", host);
    }
    await screen.findByText("Answer");
    Source.current.emit("RUN_STARTED");
    if (withInterrupt) interrupt(Source.current);
    await check("completed", "Answer");
    expect(document.querySelector('[data-action="submit-hitl-screen"], [data-conformance-id="hitl-screen-fields"], [data-rail-status="pending"]')).toBeNull();
    expect(screen.queryByText("Approve draft")).toBeNull();
  });
}

it("honors completion on rerender", () => {
  const { result, rerender } = renderHook(
    (initialStatus: string) => useAgUiRunStream("run", { enabled: true, initialStatus }),
    { initialProps: "running" },
  );
  interrupt(Source.current);
  expect(result.current.status).toBe("pending_approval");
  rerender("completed");
  expect(result.current).toMatchObject({ status: "completed", isLive: false, interruptContext: null });
  const surfaces = result.current.a2uiSurfaces;
  stream(Source.current, "Replay");
  interrupt(Source.current);
  Source.current.emit("DATA_PART", undefined, { data: { value: 1 } });
  Source.current.emit("RUN_ERROR", undefined, { message: "old error" });
  expect(result.current).toMatchObject({
    status: "completed", isLive: false, error: null, interruptContext: null,
    lifecycleInterrupt: null, streamedText: "Replay", dataPartFrames: [{ value: 1 }],
  });
  expect(result.current.a2uiSurfaces).toBe(surfaces);
  expect(surfaces).toEqual({});
});
