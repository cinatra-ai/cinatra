// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";

// cinatra#2020 S5 PR-4 — the confirmation card: renders from the persisted-row
// data shape, one-click decide with the PER-ACTION token, indeterminate
// rendering for interrupted executions, and nothing at all when quiet.

const listPendingToolConfirmations = vi.fn(async () => ({ rows: [] as unknown[] }));
const decidePendingToolCall = vi.fn(
  async (_id: never, _action: never, _token: never) => ({ outcome: "refused" }) as const,
);
vi.mock("../pending-call-actions", () => ({
  listPendingToolConfirmations: () => listPendingToolConfirmations(),
  decidePendingToolCall: (id: string, action: string, token: string) =>
    decidePendingToolCall(id as never, action as never, token as never),
}));

import {
  PendingToolConfirmationCards as RawPendingToolConfirmationCards,
  pendingConfirmationSignalOf,
} from "../pending-tool-confirmation-card";
import { LifecycleCardSurfaceProvider } from "@cinatra-ai/agents/lifecycle-card-runtime";

/**
 * The card, mounted in the context it really has (cinatra#2683, epic #2564 S8f).
 *
 * These cards ask the server with whichever credential the host declared, so
 * they must be mounted under a declaration. Every case below is the COOKIE case
 * — the server-action path `/chat` has always used — so the declaration is
 * folded into one wrapper here. The BROKER case (the route, with the host's
 * headers and no cookie) and the refused case (no request at all) are the matrix
 * in `cookie-bound-affordances-fail-closed.test.tsx`.
 */
function PendingToolConfirmationCards(
  props: React.ComponentProps<typeof RawPendingToolConfirmationCards>,
) {
  return (
    <LifecycleCardSurfaceProvider host="chat_thread">
      <RawPendingToolConfirmationCards {...props} />
    </LifecycleCardSurfaceProvider>
  );
}

function pendingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "cipc_1",
    connectorKey: "wordpress",
    toolName: "core/delete-post",
    serverId: "wps_1",
    instanceId: "inst-1",
    instanceLabel: "My Site",
    argsPreview: '{\n  "id": 7\n}',
    status: "pending",
    failureCode: null,
    resultSummary: null,
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    confirmToken: "tok-confirm",
    rejectToken: "tok-reject",
    ...overrides,
  };
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("PendingToolConfirmationCards", () => {
  it("renders nothing when the viewer has no cards", async () => {
    const { container } = render(<PendingToolConfirmationCards />);
    await waitFor(() => expect(listPendingToolConfirmations).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  // red-first-expect: Unable to find an element with the text
  it.each([
    ["saved_not_published", "Saved, but not published. Do not send it again."],
    ["review_blocked", "Not executed — a check found problems that must be corrected first. Ask in the chat what they are."],
    ["tool_changed", "Not executed — the tool changed after this confirmation was asked for. Ask for it again in the chat."],
    ["target_changed", "Not executed — the tool changed after this confirmation was asked for. Ask for it again in the chat."],
    ["tool_not_found", "Not executed — the tool is no longer available."],
    ["args_missing", "Not executed — this call can no longer be run. Ask for it again in the chat."],
    ["surface_not_resumable", "Not executed — this call can no longer be run. Ask for it again in the chat."],
    ["tool_executor_unavailable", "Not executed — this call can no longer be run. Ask for it again in the chat."],
    ["error", "The tool failed. Check the result before you send it again."],
    ["tool_refused", "Not executed — the tool refused this call."],
    ["agent_creation_limit_reached", "Not executed — the tool refused this call."],
  ])("says in a plain sentence how a plain tool call failed: %s", async (failureCode, sentence) => {
    listPendingToolConfirmations.mockResolvedValue({
      rows: [pendingRow({ serverId: "tool:host", status: "failed", failureCode, confirmToken: null, rejectToken: null })],
    });
    const { container } = render(<PendingToolConfirmationCards />);
    await screen.findByText(sentence);
    expect(container.textContent).not.toContain(failureCode === "error" ? "— error" : failureCode);
  });

  it("keeps the line of a failed connector call and of an interrupted tool call", async () => {
    const decided = { status: "failed", confirmToken: null, rejectToken: null };
    listPendingToolConfirmations.mockResolvedValue({
      rows: [
        pendingRow({ ...decided, id: "a", failureCode: "tool_changed" }),
        pendingRow({ ...decided, id: "b", serverId: "tool:host", failureCode: "execution_interrupted" }),
      ],
    });
    render(<PendingToolConfirmationCards />);
    await screen.findByText("Not executed — tool_changed.");
    expect(screen.getByText(/^Outcome unknown/)).toBeDefined();
  });

  it("renders a pending card with tool/server/label, the redacted preview, and the three actions", async () => {
    listPendingToolConfirmations.mockResolvedValue({ rows: [pendingRow()] });
    render(<PendingToolConfirmationCards />);
    await screen.findByText(/Destructive action needs your confirmation/);
    expect(screen.getByText(/core\/delete-post · wps_1 · My Site/)).toBeDefined();
    expect(screen.getByText(/"id": 7/)).toBeDefined();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDefined();
  });

  it("Confirm sends the CONFIRM token; Deny sends the REJECT-family token", async () => {
    listPendingToolConfirmations
      .mockResolvedValueOnce({ rows: [pendingRow()] })
      // Post-decide refresh returns the server's decided state.
      .mockResolvedValue({
        rows: [
          pendingRow({
            status: "executed",
            resultSummary: { ok: true },
            confirmToken: null,
            rejectToken: null,
          }),
        ],
      });
    decidePendingToolCall.mockResolvedValue({
      outcome: "decided",
      id: "cipc_1",
      status: "executed",
      alreadyDecided: false,
      failureCode: null,
      resultSummary: { ok: true },
    } as never);
    render(<PendingToolConfirmationCards />);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(decidePendingToolCall).toHaveBeenCalledWith("cipc_1", "confirm", "tok-confirm"),
    );
    await screen.findByText(/Executed\./);

    cleanup();
    vi.clearAllMocks();
    listPendingToolConfirmations.mockResolvedValue({ rows: [pendingRow()] });
    decidePendingToolCall.mockResolvedValue({
      outcome: "decided",
      id: "cipc_1",
      status: "denied",
      alreadyDecided: false,
      failureCode: null,
      resultSummary: null,
    } as never);
    render(<PendingToolConfirmationCards />);
    fireEvent.click(await screen.findByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(decidePendingToolCall).toHaveBeenCalledWith("cipc_1", "deny", "tok-reject"),
    );
  });

  it("renders an INTERRUPTED execution as outcome-unknown, never an ordinary failure", async () => {
    listPendingToolConfirmations.mockResolvedValue({
      rows: [
        pendingRow({
          status: "failed",
          failureCode: "execution_interrupted",
          confirmToken: null,
          rejectToken: null,
        }),
      ],
    });
    render(<PendingToolConfirmationCards />);
    await screen.findByText(/Outcome unknown/);
    expect(screen.getByText(/Verify on the site before retrying/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
  });

  it("disables every row's buttons while ANY row's decision is in flight (no silent no-op)", async () => {
    let releaseDecide: (value: unknown) => void = () => {};
    decidePendingToolCall.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseDecide = resolve;
        }),
    );
    listPendingToolConfirmations.mockResolvedValue({
      rows: [
        pendingRow({ id: "cipc_1" }),
        pendingRow({ id: "cipc_2", toolName: "core/delete-page" }),
      ],
    });
    render(<PendingToolConfirmationCards />);
    const confirmButtons = await screen.findAllByRole("button", { name: /^(Confirm|Working…)$/ });
    expect(confirmButtons).toHaveLength(2);

    fireEvent.click(confirmButtons[0]);
    await waitFor(() => expect(decidePendingToolCall).toHaveBeenCalledTimes(1));

    const [, secondRowConfirm] = screen.getAllByRole("button", { name: /^(Confirm|Working…)$/ });
    expect((secondRowConfirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(secondRowConfirm);
    // The disabled attribute alone would already block the click, but this
    // also pins decide()'s own busyId early-return: still exactly one call.
    expect(decidePendingToolCall).toHaveBeenCalledTimes(1);

    releaseDecide({ outcome: "refused" });
  });

  it("a pollSignal bump triggers a refresh", async () => {
    listPendingToolConfirmations.mockResolvedValue({ rows: [] });
    const { rerender } = render(<PendingToolConfirmationCards pollSignal={0} />);
    await waitFor(() => expect(listPendingToolConfirmations).toHaveBeenCalledTimes(1));
    rerender(<PendingToolConfirmationCards pollSignal={1} />);
    await waitFor(() => expect(listPendingToolConfirmations).toHaveBeenCalledTimes(2));
  });
});

// cinatra#6324 review finding 2: a turn whose run ended on a confirmation
// interrupt (a held tool call) moves the cards' signal, so the cards reload at
// once in a focused tab; the live wire carries neither the held text nor the
// result label.
// Before the change the function does not exist:
// red-first-expect: is not a function
describe("pendingConfirmationSignalOf", () => {
  it("counts a turn that ended on a confirmation interrupt", () => {
    const held = { id: "a1", role: "assistant" as const, content: "Please confirm.", pendingConfirmationIds: ["cipc_1"] };
    const quiet = { id: "a2", role: "assistant" as const, content: "Done." };
    expect(pendingConfirmationSignalOf([quiet])).toBe(0);
    expect(pendingConfirmationSignalOf([quiet, held])).toBe(1);
    expect(pendingConfirmationSignalOf([held, { ...held, id: "a3", pendingConfirmationIds: ["cipc_2", "cipc_3"] }])).toBe(3);
  });

  // Such an end carries no confirmation ids, and a call may have stopped before it broke off.
  it("counts a turn that ended in an error", () => {
    const failed = { id: "a1", role: "assistant" as const, content: "", error: "The answer broke off." };
    expect(pendingConfirmationSignalOf([failed])).toBe(1);
  });

  it("still counts the held text and a held result label", () => {
    expect(pendingConfirmationSignalOf([{ id: "a1", role: "assistant", content: "pending_confirmation: parked" }])).toBe(1);
    expect(
      pendingConfirmationSignalOf([
        {
          id: "a1",
          role: "assistant",
          content: "",
          parts: [{ kind: "tool_call", id: "c1", name: "x", status: "completed", resultLabel: "pending_confirmation: parked" }],
        } as never,
      ]),
    ).toBe(1);
  });

  it("reloads the cards when the signal moves, without a focus change", async () => {
    listPendingToolConfirmations.mockResolvedValue({ rows: [] });
    const { rerender } = render(<PendingToolConfirmationCards pollSignal={0} />);
    await waitFor(() => expect(listPendingToolConfirmations).toHaveBeenCalledTimes(1));
    listPendingToolConfirmations.mockResolvedValue({ rows: [pendingRow()] });
    rerender(
      <PendingToolConfirmationCards
        pollSignal={pendingConfirmationSignalOf([{ id: "a1", role: "assistant", content: "", pendingConfirmationIds: ["cipc_1"] }])}
      />,
    );
    await screen.findByRole("button", { name: "Confirm" });
    expect(listPendingToolConfirmations).toHaveBeenCalledTimes(2);
  });
});
