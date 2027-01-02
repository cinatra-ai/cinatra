// Check the card and start against the same installs and accounts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  rows: new Map<string, unknown[]>(),
  archived: new Set<string>(),
  connected: new Set<string>(),
  askers: [] as unknown[],
  down: false,
}));
vi.mock("@cinatra-ai/extensions/canonical-store", async (original) => ({
  ...(await original<object>()),
  readInstalledExtensionsByPackageName: async (name: string) => {
    if (store.down) throw new Error("store down");
    return store.rows.get(name) ?? [];
  },
  // Only explicitly archived packages fail the install gate.
  readEffectiveStatusByPackageNames: async (names: string[]) =>
    new Map(names.map((name) => [name, store.archived.has(name) ? "archived" : "active"])),
}));
vi.mock("@/lib/authz/audit", () => ({ logAuditEvent: async () => undefined }));
vi.mock("@/lib/connector-access-resolver", () => ({
  resolveConnectorCanonicalAccessSync: () => ({ status: "found", access: { resourceId: "r", owner: { ownerLevel: "workspace", ownerId: null, organizationId: null }, policy: null, coOwnerUserIds: [], installedByUserId: null, accessDeclaration: null } }),
}));
vi.mock("@/lib/connection-use-gate", () => ({
  hasRequiredConnectorConnectionForUse: async ({ packageId }: { packageId: string }) => store.connected.has(packageId),
}));

import { listConnectorDescriptors } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { ExtensionDependency } from "@cinatra-ai/extensions/canonical-types";
import { resolveAgentRunAvailabilityMap } from "../../../packages/agents/src/runtime-install-gate";
import { asActionablePreflightError } from "../../../packages/agents/src/actionable-preflight-error";
import { ConnectorNotConfiguredError, runConnectorPreflight } from "@/lib/agent-run-enqueue";
import { projectCanonicalEdgesOntoRuntimeDeps } from "@/lib/agent-runtime-dep-projection-backfill";
import { resolveAgentConfigurationNeeds } from "@/lib/configuration-needs.server";
import { registerConnectorReadinessProbe } from "@/lib/connectors-registry.server";
import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";

const catalog = listConnectorDescriptors();
const listed = new Set(catalog.map((d) => d.packageId));
// Both account readers answer from one set: whether they agree in the product is
// outside this file.
for (const d of catalog) {
  registerConnectorReadinessProbe(d.packageId, async (asker) => {
    store.askers.push(asker);
    return { connected: store.connected.has(d.packageId) };
  });
}

const person: ActorContext = { principalType: "HumanUser", principalId: "u", organizationId: "o", orgRole: "member", platformRole: "member", authSource: "ui", policyVersion: "1" };
const row = (more: object = {}) => ({ id: "i", status: "active", organizationId: null, ownerId: null, ownerLevel: "platform", isDefault: true, ...more });
const edge = (packageName: string, more: Partial<ExtensionDependency> = {}): ExtensionDependency => ({
  packageName,
  kind: "connector",
  edgeType: "runtime",
  requirement: "required",
  versionConstraint: { kind: "semver-range", range: "*" },
  ...more,
});

async function card(dependencies: readonly ExtensionDependency[], actor: ActorContext | null = person, agent = "@acme/letters-agent") {
  const summary = await resolveAgentConfigurationNeeds({ kind: "agent", packageName: agent, dependencies }, { userId: "u", organizationId: "o", actor: actor ?? undefined });
  return summary.needs;
}
const cardNames = async (...args: Parameters<typeof card>) => (await card(...args)).map((need) => need.packageName);

/** The connectors the start refuses: the install gate first, then the start check on
 *  the list the install builds from the edges. */
async function startNames(dependencies: readonly ExtensionDependency[], agent = "@acme/letters-agent") {
  const availability = (await resolveAgentRunAvailabilityMap([{ packageName: agent }])).get(agent);
  if (availability?.state === "missing-required-dependency") return availability.missing.map((m) => m.packageName);
  try {
    await runConnectorPreflight(projectCanonicalEdgesOntoRuntimeDeps(dependencies, {}).next.connectorDependencies, person, "use");
    return [];
  } catch (error) {
    if (!(error instanceof ConnectorNotConfiguredError)) throw error;
    return [error.packageId];
  }
}

beforeEach(() => {
  store.rows.clear();
  store.archived.clear();
  store.connected.clear();
  store.down = false;
});

describe("a connector of another vendor with the same last part of the name", () => {
  const ours = catalog[0]!.packageId;
  const foreign = `@acme/${ours.slice(ours.indexOf("/") + 1)}`;

  it("is not taken for ours: our account does not make it ready, on the card and at the start", async () => {
    store.connected.add(ours);
    expect(await cardNames([edge(foreign)])).toEqual([foreign]);
    expect(await startNames([edge(foreign)])).toEqual([foreign]);
  });

  it("needs no account of ours when it is installed, on the card and at the start", async () => {
    store.rows.set(foreign, [row()]);
    expect(await cardNames([edge(foreign)])).toEqual([]);
    expect(await startNames([edge(foreign)])).toEqual([]);
  });

  it("is not judged by our account where no person's organization is known", async () => {
    expect(await cardNames([edge(foreign)], null)).toEqual([]);
  });
});

it("the card asks for an account of the person in the person's organization", async () => {
  store.askers.length = 0;
  await card([edge(catalog[0]!.packageId)]);
  expect(store.askers).toEqual([{ userId: "u", organizationId: "o" }]);
});

describe("a needed connector that is not in the catalog", () => {
  const PKG = "@acme/letters-connector";

  it("is named on the card, with a link to the page of all connectors", async () => {
    expect(await card([edge(PKG)])).toEqual([{ packageName: PKG, displayName: PKG, slug: "letters-connector", settingsHref: "/connectors" }]);
  });

  it.each([
    ["archived", [row({ status: "archived" })]],
    ["installed for another organization", [row({ ownerLevel: "organization", organizationId: "other", ownerId: "other" })]],
  ])("is named when %s", async (_name, rows) => {
    store.rows.set(PKG, rows);
    expect(await cardNames([edge(PKG)])).toEqual([PKG]);
    expect(await startNames([edge(PKG)])).toEqual([PKG]);
  });

  it("is named when the install cannot be read, as the start refuses it then", async () => {
    store.rows.set(PKG, [row()]);
    store.down = true;
    expect(await cardNames([edge(PKG)])).toEqual([PKG]);
    expect(await startNames([edge(PKG)])).toEqual([PKG]);
  });

  it.each([
    ["optional", edge(PKG, { requirement: "optional" })],
    ["a peer", edge(PKG, { edgeType: "peer" })],
    ["not a connector", edge(PKG, { kind: "skill" })],
  ])("is left out when the edge is %s, on the card and at the start", async (_name, dependency) => {
    expect(await cardNames([dependency])).toEqual([]);
    expect(await startNames([dependency])).toEqual([]);
  });

  it("is refused and keeps its name when the package has no vendor", async () => {
    const bare = "letters-connector";
    expect(await card([edge(bare)])).toEqual([{ packageName: bare, displayName: bare, slug: bare, settingsHref: "/connectors" }]);
    const error = await runConnectorPreflight({ [bare]: "*" }, person, "use").catch((caught: unknown) => caught);
    expect(asActionablePreflightError(error)).toMatchObject({ code: "CONNECTOR_NOT_CONFIGURED", packageId: bare, settingsHref: "/connectors" });
  });

  it("is refused with a link to a page that exists, and the refusal keeps its name", async () => {
    const error = await runConnectorPreflight({ [PKG]: "*" }, person, "use").catch((caught: unknown) => caught);
    expect(asActionablePreflightError(error)).toMatchObject({ code: "CONNECTOR_NOT_CONFIGURED", packageId: PKG, settingsHref: "/connectors" });
  });
});

describe("a refused connector of the catalog", () => {
  it("still links to its own setup page", async () => {
    const ours = catalog[0]!.packageId;
    const error = await runConnectorPreflight({ [ours]: "*" }, person, "use").catch((caught: unknown) => caught);
    expect(asActionablePreflightError(error)).toMatchObject({ packageId: ours, settingsHref: `/connectors/${ours.slice(1)}/setup` });
  });
});

// The pinned agents, by the two pin files, with what the generated manifest says.
const pinned = ["required", "dev"].flatMap((lock) => {
  const file = path.resolve(__dirname, `../../../cinatra-${lock}-extensions.lock.json`);
  return (JSON.parse(readFileSync(file, "utf8")) as { packages: { packageName: string }[] }).packages.map((p) => p.packageName);
});
const present = pinned.filter((name) => Object.hasOwn(STATIC_EXTENSION_MANIFEST, name));
const needed = (name: string) =>
  (STATIC_EXTENSION_MANIFEST[name]!.dependencies ?? []).filter((d) => d.kind === "connector" && d.requirement === "required" && d.edgeType !== "peer") as ExtensionDependency[];
const agents = present.filter((name) => STATIC_EXTENSION_MANIFEST[name]!.kind === "agent" && needed(name).length > 0);

describe("card and start give the same answer for each pinned agent", () => {
  const install = (name: string) => {
    if (!listed.has(name)) store.rows.set(name, [row()]);
    store.connected.add(name);
  };

  // Skipped, not passed, where the manifest was generated for the required packs only.
  it.skipIf(present.length < pinned.length)("covers agents with a connector in the catalog and agents with one outside it", () => {
    expect(agents.some((name) => needed(name).some((d) => listed.has(d.packageName)))).toBe(true);
    expect(agents.some((name) => needed(name).some((d) => !listed.has(d.packageName)))).toBe(true);
  });

  it.each(agents)("%s: every connector there, then each one missing", async (name) => {
    const dependencies = needed(name);
    for (const d of dependencies) install(d.packageName);
    expect(await cardNames(dependencies, person, name)).toEqual([]);
    expect(await startNames(dependencies, name)).toEqual([]);
    for (const d of dependencies) {
      // Missing: not installed outside the catalog, no account inside it.
      store.rows.delete(d.packageName);
      store.connected.delete(d.packageName);
      expect(await cardNames(dependencies, person, name)).toEqual([d.packageName]);
      expect(await startNames(dependencies, name)).toEqual([d.packageName]);
      install(d.packageName);
    }
  });

  it.each(agents.filter((name) => needed(name).some((d) => listed.has(d.packageName))))(
    "%s: a catalog connector that is archived is named although its account is there",
    async (name) => {
      const dependencies = needed(name);
      for (const d of dependencies) install(d.packageName);
      const gone = dependencies.find((d) => listed.has(d.packageName))!.packageName;
      store.archived.add(gone);
      expect(await cardNames(dependencies, person, name)).toEqual([gone]);
      expect(await startNames(dependencies, name)).toEqual([gone]);
      // An agent the manifest does not list: no install gate, the start check alone.
      expect(await startNames(dependencies)).toEqual([gone]);
    },
  );
});
