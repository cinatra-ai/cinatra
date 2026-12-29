// @vitest-environment jsdom
/**
 * cinatra#5375: the help below an assistant's tag names no assistant. The field
 * above it already shows the tag of the assistant that the card is for.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/app/configuration/assistants/actions", () => ({ renameAssistantTagAction: vi.fn() }));

import { AssistantsTable } from "@/app/configuration/assistants/assistants-table";
import type { AssistantAdminRow } from "@/lib/assistant-admin-registry";

/** An assistant that a made-up extension installs. */
const EXAMPLE_ASSISTANT = {
  assistantUserId: "assistant-1",
  handle: "notes",
  origin: "extension",
  packageName: "@example-org/notes-agent",
  displayName: "Notes",
  isExtensionOwned: true,
  installStatus: "active",
  delivery: "inline",
  deliveryReady: true,
  preferredTag: null,
  preferredTagState: "none",
  aliases: [],
} as unknown as AssistantAdminRow;

afterEach(cleanup);

it("the help below the tag names no assistant, and the field has no example", () => {
  render(<AssistantsTable rows={[EXAMPLE_ASSISTANT]} />);
  const field = screen.getByLabelText<HTMLInputElement>("Assistant tag");
  const form = field.closest("form")!;
  expect(field.value).toBe("notes");
  // Every paragraph of the tag's form, whole.
  expect([...form.querySelectorAll("p")].map((help) => help.textContent)).toEqual([
    "The tag people type in chat to @-mention this assistant. Change it any time.",
  ]);
  // No other text of the form shows a tag, and nothing in it has an example or a tooltip.
  expect(form.textContent!.match(/@[a-z0-9][\w.-]*/g)).toBeNull();
  expect(form.querySelectorAll("[placeholder], [title]")).toHaveLength(0);
});
