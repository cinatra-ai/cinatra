// @vitest-environment jsdom
/**
 * cinatra#7093: the Run button tells a refusal by the agent's access in the refusal's own sentence.
 * Any other failure keeps the message it had.
 */
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { trigger, told, push } = vi.hoisted(() => ({ trigger: vi.fn(), told: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/lib/cinatra-toast", () => ({ toast: { error: told } }));
vi.mock("../run-actions", () => ({ triggerAgentRun: trigger }));

import { RunAgentButton } from "../run-dialog";

async function pressRun(answer: object): Promise<unknown> {
  trigger.mockResolvedValueOnce(answer);
  render(<RunAgentButton runId="run" templateSlug="agent" agentName="Agent" allStepsComplete runStatus="pending_input" redirectTo="/there" />);
  fireEvent.click(screen.getByRole("button", { name: "Run agent" }));
  const confirm = (await screen.findAllByRole("button")).at(-1)!;
  fireEvent.click(confirm);
  await waitFor(() => expect(told).toHaveBeenCalledTimes(1));
  expect(push).not.toHaveBeenCalled();
  return told.mock.calls[0]![0];
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the Run button and a start that is refused (cinatra#7093)", () => {
  it("shows the sentence of a refusal by the agent's access", async () => {
    expect(await pressRun({ ok: false, error: "The refusal's own sentence.", code: "AGENT_TEMPLATE_SCOPE_DENIED" })).toBe("The refusal's own sentence.");
  });

  // red-first-pin: keeps its message for any other failure
  it("keeps its message for any other failure", async () => {
    expect(await pressRun({ ok: false, error: "run is not in pending_input state" })).toBe("Couldn't start the agent. Try again.");
  });
});
