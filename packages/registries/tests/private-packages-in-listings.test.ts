// A private package is listed only for the vendor whose scope the registry's
// own name of the package shows. What the publisher writes (the name inside the
// tarball, the declared scope) can hide a package, never open it.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pacote", () => ({ packument: vi.fn(), extract: vi.fn() }));

import * as pacote from "pacote";
import type { VerdaccioConfig } from "../src/types";
import { listAgentPackages, listExtensionPackages } from "../src/verdaccio/client";

const configFor = (packageScope: string): VerdaccioConfig => ({
  registryUrl: "https://registry.example.test",
  packageScope,
  token: null,
  uiUrl: null,
});

/** The registry's name of each package, and the manifest its publisher wrote. */
const PACKAGES: Record<string, { name: string; origin?: Record<string, string> }> = {
  "@acme/own": { name: "@acme/own", origin: { visibility: "private", scope: "@acme" } },
  "@acme/own-without-scope": { name: "@acme/own-without-scope", origin: { visibility: "private" } },
  "@other/posing": { name: "@acme/posing", origin: { visibility: "private", scope: "@acme" } },
  "@other/posing-without-scope": { name: "@acme/posing-without-scope", origin: { visibility: "private" } },
  "@other/open": { name: "@other/open", origin: { visibility: "public" } },
  "unowned-private": { name: "unowned-private", origin: { visibility: "private" } },
  "unowned-posing": { name: "@acme/unowned-posing", origin: { visibility: "private", scope: "@acme" } },
  "unowned-open": { name: "unowned-open", origin: { visibility: "public" } },
  "unowned-legacy": { name: "unowned-legacy" },
};
const manifestOf = (registered: string) => {
  const { name, origin } = PACKAGES[registered];
  return { name, version: "1.0.0", cinatra: { kind: "agent", ...(origin ? { origin } : {}) } };
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(Object.fromEntries(Object.keys(PACKAGES).map((name) => [name, {}])))));
  vi.mocked(pacote.packument).mockImplementation((async (registered: string) => ({
    name: registered,
    "dist-tags": { latest: "1.0.0" },
    versions: { "1.0.0": manifestOf(registered) },
  })) as never);
  vi.mocked(pacote.extract).mockImplementation((async (spec: string, dest: string) => {
    const registered = spec.slice(0, spec.lastIndexOf("@"));
    await mkdir(join(dest, "cinatra"), { recursive: true });
    await writeFile(join(dest, "package.json"), JSON.stringify(manifestOf(registered)), "utf8");
    await writeFile(join(dest, "cinatra", "oas.json"), JSON.stringify({ component_type: "Flow", name: "example" }), "utf8");
    return {};
  }) as never);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const agentsOf = async (packageScope: string, viewerScope?: string) =>
  (await listAgentPackages({ limit: 100, viewerScope }, configFor(packageScope))).map((p) => p.packageName);
const extensionsFor = async (viewerScope?: string) =>
  (await listExtensionPackages({ limit: 100, viewerScope }, configFor("@acme"))).map((p) => p.packageName).sort();

describe("private packages in the registry listings", () => {
  // red-first-expect: to deeply equal
  it("the extension listing shows a private package to the vendor of its registry name only, and an unowned one to nobody", async () => {
    const open = ["@other/open", "unowned-legacy", "unowned-open"];
    expect(await extensionsFor()).toEqual(open);
    expect(await extensionsFor("@acme")).toEqual(["@acme/own", "@acme/own-without-scope", ...open]);
  });

  // red-first-expect: to deeply equal
  it("the agent listing asks the registry's name of a package, not the name inside its tarball", async () => {
    expect(await agentsOf("@acme")).toEqual([]);
    expect(await agentsOf("@acme", "@acme")).toEqual(["@acme/own", "@acme/own-without-scope"]);
    expect(await agentsOf("@other", "@acme")).toEqual(["@other/open"]);
    // The posing packages are served: their registry vendor sees the one that names no other scope.
    expect(await agentsOf("@other", "@other")).toEqual(["@other/open", "@other/posing-without-scope"]);
  });
});
