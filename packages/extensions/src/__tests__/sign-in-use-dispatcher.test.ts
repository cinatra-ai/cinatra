import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";
import {
  extensionRegistry, setExtensionCapabilityTeardownHook, setExtensionDataTeardownHook,
} from "../index";
import { classifyRemovalFailure } from "../removal-failure";
import { SignInMethodInUseError, SignInUseCheckError } from "../sign-in-use";

const { events, change, count } = vi.hoisted(() => {
  const events: string[] = [];
  const change = (name: string) => async () => void events.push(name);
  const count = vi.fn<(pkg: string, id?: string) => Promise<number>>();
  return { events, change, count };
});

vi.mock("@/lib/sign-in-use-host", () => ({
  countPeopleWhoOnlySignInThrough(pkg: string, id?: string) {
    events.push("count " + pkg);
    return count(pkg, id);
  },
}));
vi.mock("@cinatra-ai/agents", async () => {
  const { withInstallLock } = await import("../../../agents/src/materialize-agent-package");
  return {
    withInstallLock: (pkg: string, run: () => Promise<unknown>) =>
      withInstallLock(pkg, async () => {
        events.push("enter " + pkg);
        try {
          return await run();
        } finally {
          events.push("leave " + pkg);
        }
      }),
    readAgentTemplateByPackageName: async () => null,
    readAgentTemplatesDependingOn: async () => [],
    removeReferencingRunRows: change("run rows"),
  };
});
vi.mock("../audit-log", () => ({
  computeDanglingReferences: async () => ({}),
  writeExtensionLifecycleAuditEntry: change("audit"),
  writeExtensionLifecycleTransitionAudit: change("transition audit"),
}));
vi.mock("../lifecycle-primitive", () => ({
  transitionExtensionLifecycle: change("row transition"),
}));
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: async (packageName: string) => [{
    packageName, id: "row-a", kind: "connector", status: "active", dependencies: [],
    ownerLevel: "organization", ownerId: "org-a", organizationId: "org-a",
    source: { type: "verdaccio", version: "1.0.0" },
    connectorConnectionDeclaration: { signInMethods: ["acme"] },
  }],
  listInstalledExtensions: async () => [],
  readEffectiveStatusByPackageNames: async () => new Map(),
  readInstalledExtensionById: async () => null,
}));

const pkg = "@acme/login";
const ref = { registryUrl: "", packageName: pkg, version: "1.0.0" };
const platform: Actor = {
  actorType: "human", source: "ui", userId: "admin", orgId: "org-a", platformRole: "platform_admin",
};
const org: Actor = { ...platform, platformRole: "member", orgRole: "org_admin" };
const member: Actor = { ...org, orgRole: "member" };

beforeEach(() => {
  events.length = 0;
  count.mockReset().mockResolvedValue(3);
  vi.spyOn(console, "error").mockImplementation(() => {});
  extensionRegistry._resetForTesting();
  extensionRegistry.register({
    typeId: "connector",
    install: change("install"), update: change("update"), restore: change("restore"),
    archive: change("archive"), uninstall: change("uninstall"),
  });
  setExtensionCapabilityTeardownHook(() => void events.push("teardown"));
  setExtensionDataTeardownHook(change("data teardown"));
});

afterEach(() => {
  vi.restoreAllMocks();
  setExtensionCapabilityTeardownHook(null);
  setExtensionDataTeardownHook(null);
});

const cases = [
  ["archive", org, "row-a"],
  ["archive", platform, undefined],
  ["uninstall", org, "row-a"],
  ["uninstall", platform, undefined],
  ["forceDelete", platform, undefined],
] as const;

it.each(cases)("%s with %j checks once under lock before any change", async (road, actor, id) => {
  const error = await extensionRegistry[road]("connector", ref, actor).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(SignInMethodInUseError);
  expect(error).toMatchObject({ code: "SIGN_IN_METHOD_IN_USE", people: 3 });
  expect(classifyRemovalFailure(error)).toEqual({ ok: false, reason: "sign-in", people: 3 });
  expect(count).toHaveBeenCalledWith(pkg, id);
  expect(events).toEqual(["enter " + pkg, "count " + pkg, "leave " + pkg]);
});

it.each(cases)("%s with %j logs a failed count once and stops", async (road, actor) => {
  const raw = new Error("private database detail");
  count.mockRejectedValue(raw);
  const op = road === "forceDelete" ? "force_delete" : road;
  const error = await extensionRegistry[road]("connector", ref, actor).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(SignInUseCheckError);
  expect(error).toMatchObject({
    code: "SIGN_IN_USE_CHECK_FAILED",
    message: `Cannot ${op} ${pkg}. We could not check whether anyone needs this extension to sign in. Nothing was changed. Please try again.`,
  });
  expect(error).not.toHaveProperty("cause");
  expect(classifyRemovalFailure(error)).toEqual({ ok: false, reason: "sign-in-check" });
  expect(console.error).toHaveBeenCalledTimes(1);
  expect(console.error).toHaveBeenCalledWith("[sign-in-use]", op, pkg, raw);
  expect(events).toEqual(["enter " + pkg, "count " + pkg, "leave " + pkg]);
});

it.each(["archive", "uninstall", "forceDelete"] as const)("%s checks standing first", async (road) => {
  const force = road === "forceDelete";
  await expect(extensionRegistry[road]("connector", ref, force ? org : member)).rejects.toMatchObject({
    name: force ? "PlatformAdminRequiredError" : "LifecycleStandingError",
  });
  expect(count).not.toHaveBeenCalled();
  expect(events).toEqual(force ? [] : ["enter " + pkg, "leave " + pkg]);
});

it("counts the second supplier only after the first archive finishes", async () => {
  const second = "@acme/second";
  let answer!: (people: number) => void;
  count.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  const archive = (packageName: string) =>
    extensionRegistry.archive("connector", { ...ref, packageName }, platform);

  const first = archive(pkg);
  await vi.waitFor(() => expect(count).toHaveBeenCalledTimes(1));
  const refused = expect(archive(second)).rejects.toMatchObject({ code: "SIGN_IN_METHOD_IN_USE" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(count).toHaveBeenCalledTimes(1);

  answer(0);
  await first;
  await refused;
  expect(events).toEqual([
    "enter " + pkg, "count " + pkg, "archive", "row transition", "transition audit",
    "teardown", "leave " + pkg, "enter " + second, "count " + second, "leave " + second,
  ]);
});
