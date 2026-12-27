// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgenticRunPanel } from "../agentic-run-panel";

const readRun = vi.hoisted(() => vi.fn());
vi.mock("../store", () => ({
  readAgentRunById: readRun,
  readAgentRunMessages: async () => [],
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
  emit(type: string, delta?: string) {
    act(() => {
      this.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type, delta }) }));
    });
  }
}

beforeEach(() => {
  vi.stubGlobal("EventSource", Source);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  readRun.mockReset();
});

const stored = { text: "Answer", blank: " ", none: null };
type Status = "completed" | "running";
type Host = "page" | "chat";

function mount(status: Status, value: keyof typeof stored, host: Host) {
  const streamedText = stored[value];
  readRun.mockResolvedValue({ id: "run", orgId: "org", status, streamedText, stepResults: [] });
  render(
    <AgenticRunPanel
      runId="run"
      initialStatus={status}
      initialMessages={[]}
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

/** A completed run shows `answer` once under its card; a running run shows the working box and no answer. */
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
