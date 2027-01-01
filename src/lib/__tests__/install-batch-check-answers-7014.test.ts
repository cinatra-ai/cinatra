// cinatra#7014: the three real steps of an install batch (install, update, install beside another
// version) hand on what the extension check found.
import { expect, it, vi } from "vitest";

const found = vi.hoisted(() => (total: number) => ({
  state: "checked",
  total,
  warnings: Array.from({ length: total }, (_, i) => ({ rule: `skill.rule-${i}`, sentence: `What to do about ${i} of ${total}.` })),
  note: "a note",
}));
vi.mock("@cinatra-ai/extensions", () => ({ extensionRegistry: { install: async () => found(1), update: async () => found(2) } }));
vi.mock("@/lib/extension-side-by-side-install", () => ({ installExtensionVersionSideBySide: async () => ({ rowId: "row-1", checkWarnings: found(3) }) }));

import { makeDefaultInstallBatchSagaDeps } from "@/lib/extension-install-batch";

it("hands on the answer of each step", async () => {
  const deps = await makeDefaultInstallBatchSagaDeps();
  const member = { packageName: "@acme/thing-skill", version: "1.0.0", typeId: "skill", scopeOrgId: "org-1" };
  const actor = { actorType: "human", source: "ui", userId: "u1", orgId: "org-1" } as const;
  expect(await deps.installMember(member, actor)).toEqual(found(1));
  expect(await deps.updateMemberPackage(member, actor)).toEqual(found(2));
  expect(await deps.installMemberSideBySide(member, actor)).toEqual(found(3));
});
