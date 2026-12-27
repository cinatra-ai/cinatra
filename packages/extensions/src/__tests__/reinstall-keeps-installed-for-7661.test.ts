// cinatra#7661 — the place an agent is installed for: "Reinstall latest" carries it
// over, and an install whose access cannot be saved leaves the previous place.
// red-first-expect: to deeply equal { level: 'team', id: 'team-a' }
// red-first-expect: to deeply equal { level: 'project', id: 'project-1' }
import { beforeEach, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";

type Place = { level: string; id: string | null } | null;
const NAME = "@acme/helper-agent";
const state = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  template: null as Record<string, unknown> | null,
}));
const newRow = (id: string, installedFor: Place) => ({
  id, packageName: NAME, kind: "agent", status: "active", isDefault: true,
  organizationId: "org-1", ownerLevel: "organization", ownerId: "org-1", installedFor,
});
const newTemplate = (id: string, owner = { ownerLevel: "organization", ownerId: "org-1" }) =>
  ({ id, packageName: NAME, orgId: "org-1", ...owner });

vi.mock("server-only", () => ({}));
vi.mock("../handler-bootstrap", () => ({}));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(async () => ({ user: { id: "admin-1" }, session: {} })),
}));
vi.mock("../utils", () => ({
  deriveTypeId: () => "agent",
  resolveExtensionTypeId: async () => "agent",
  resolveExtensionPackageForLifecycle: async () => ({ resolvedVersion: "2.0.0", typeId: "agent" }),
}));
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => (state.row ? [{ ...state.row }] : []),
}));
vi.mock("../lifecycle-primitive", () => ({
  recordExtensionInstalledFor: async (_id: string, place: Place) => Object.assign(state.row!, { installedFor: place }),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentTemplateById: async (id: string) => (state.template?.id === id ? state.template : null),
  readAgentTemplateByPackageName: async () => state.template,
}));
vi.mock("../permissions-store", () => ({
  writeExtensionInstallAccessAtomic: async () => { throw new Error("access not saved"); },
}));
// An agent without runs: the uninstall deletes the record and the template, the install writes new ones.
vi.mock("../index", () => ({
  extensionRegistry: {
    uninstall: async () => { state.row = null; state.template = null; },
    install: async () => { state.row = newRow("iext-2", null); state.template = newTemplate("template-2"); },
  },
}));

import { reinstallLatestExtensionPackage } from "../actions";
import { setExtensionInstallAccess } from "../install-access-contract";

const actor = { actorType: "human", userId: "admin-1", source: "ui", orgId: "org-1", platformRole: "platform_admin" } as Actor;

beforeEach(() => {
  state.row = newRow("iext-1", { level: "team", id: "team-a" });
  state.template = newTemplate("template-1");
});

it("Reinstall latest keeps the place on the install record", async () => {
  expect(await reinstallLatestExtensionPackage(NAME, actor)).toEqual({ success: true });
  expect(state.row).toMatchObject({ id: "iext-2" });
  expect(state.row!.installedFor).toEqual({ level: "team", id: "team-a" });
});

it("Reinstall latest keeps the place an install wrote on the template only", async () => {
  state.row = newRow("iext-1", null);
  state.template = newTemplate("template-1", { ownerLevel: "project", ownerId: "project-1" });
  expect(await reinstallLatestExtensionPackage(NAME, actor)).toEqual({ success: true });
  expect(state.row!.installedFor).toEqual({ level: "project", id: "project-1" });
});

it("an install whose access is not saved leaves the previous place", async () => {
  await expect(setExtensionInstallAccess({
    kind: "agent_template", resourceId: "template-1", installedByUserId: "admin-1",
    installedFor: { level: "project", id: "project-1" },
  })).rejects.toThrow("access not saved");
  expect(state.row!.installedFor).toEqual({ level: "team", id: "team-a" });
});
