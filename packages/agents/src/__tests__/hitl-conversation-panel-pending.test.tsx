// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HitlConversationPanel, RUN_WINDOW_SEND_LABEL } from "../hitl-conversation-panel";

vi.mock("@cinatra-ai/sdk-ui", () => import("../../../sdk-ui/src/prompt-field"));
afterEach(cleanup);

it("keeps the run send button disabled while answering", () => {
  const submit = vi.fn();
  const panel = (pending: boolean) => (
    <HitlConversationPanel
      surface="run-page"
      portalTarget={document.body}
      visible
      conversation={[]}
      promptPending={pending}
      storageKey="pending-run"
      onSubmit={submit}
    />
  );
  const { rerender } = render(panel(false));
  const send = screen.getByRole("button", { name: RUN_WINDOW_SEND_LABEL });
  expect(send.dataset.state).toBe("empty");
  expect(document.activeElement).not.toBe(screen.getByRole("textbox"));
  fireEvent.click(send);
  expect(submit).not.toHaveBeenCalled();

  rerender(panel(true));
  expect(screen.queryByRole("button", { name: /stop/i })).toBeNull();
  expect(screen.getByRole("button", { name: RUN_WINDOW_SEND_LABEL })).toBe(send);
  expect(send.hasAttribute("disabled")).toBe(true);
  expect(send.dataset.state).toBe("disabled");
  expect(send.querySelector(".lucide-arrow-up")).not.toBeNull();
  expect(document.activeElement).not.toBe(screen.getByRole("textbox"));
});
