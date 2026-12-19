// cinatra#6400 — the host's version rule reads its configuration (the instance
// identity and its registry setting) every time the registry client asks for
// it. A listing used to ask once PER PACKAGE; it now asks once per LISTING and
// every package of that listing takes the same answer. The rule still decides
// each version, so what is listed does not change.
//
// Before the change a listing of 30 packages asked 30 times.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pacote", () => ({ packument: vi.fn(), extract: vi.fn() }));

import * as pacote from "pacote";
import { listAgentPackages, listExtensionPackages, setRegistryVersionAdmission } from "../src/verdaccio/client";
import type { VerdaccioConfig } from "../src/types";

const CONFIG: VerdaccioConfig = {
  registryUrl: "https://registry.example.test",
  packageScope: "@acme",
  token: "tok",
  uiUrl: null,
};

const SIZE = 30;
const nameAt = (i: number) => `@acme/pkg-${String(i).padStart(4, "0")}`;

function serveRegistry(): void {
  const names = Array.from({ length: SIZE }, (_, i) => nameAt(i));
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify(Object.fromEntries(names.map((n) => [n, {}]))), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
  vi.mocked(pacote.packument).mockImplementation(((spec: string) =>
    Promise.resolve({
      "dist-tags": { latest: "1.0.0" },
      versions: {
        "1.0.0": {
          name: spec,
          description: "desc",
          dist: { integrity: "sha512-AAAA sha256-BBBB" },
          cinatra: { kind: "skill" },
        },
      },
    })) as never);
}

beforeEach(() => {
  vi.mocked(pacote.packument).mockReset();
  serveRegistry();
});
afterEach(() => {
  setRegistryVersionAdmission(null);
  vi.unstubAllGlobals();
});

describe("a listing asks the host's version rule once (cinatra#6400)", () => {
  it("listExtensionPackages: one ask for all packages, across every chunk", async () => {
    const asked: string[] = [];
    setRegistryVersionAdmission(async (registryUrl) => {
      asked.push(registryUrl);
      return async () => true;
    });
    const out = await listExtensionPackages({ limit: 100, viewerScope: "@acme" }, CONFIG);
    expect(out).toHaveLength(SIZE);
    expect(asked).toEqual([CONFIG.registryUrl]);
  });

  it("listExtensionPackages: the rule still decides each version, and each package gets the integrity as listed", async () => {
    const seen: Array<{ packageName: string; integrity: string | null }> = [];
    setRegistryVersionAdmission(async () => async ({ packageName, integrity }) => {
      seen.push({ packageName, integrity });
      return packageName !== nameAt(3);
    });
    const out = await listExtensionPackages({ limit: 100, viewerScope: "@acme" }, CONFIG);
    expect(out.map((p) => p.packageName)).not.toContain(nameAt(3));
    expect(out).toHaveLength(SIZE - 1);
    expect(seen).toHaveLength(SIZE);
    expect(new Set(seen.map((s) => s.integrity))).toEqual(new Set(["sha512-AAAA sha256-BBBB"]));
  });

  it("listAgentPackages: one ask for all packages", async () => {
    const asked: string[] = [];
    setRegistryVersionAdmission(async (registryUrl) => {
      asked.push(registryUrl);
      return async () => true;
    });
    // The per-package detail read needs a tarball; only the asks are counted here.
    vi.mocked(pacote.extract).mockRejectedValue(new Error("no tarball in this test"));
    await listAgentPackages({ limit: 100, viewerScope: "@acme" }, CONFIG);
    expect(asked).toEqual([CONFIG.registryUrl]);
  });

  it("a rule that cannot be read fails every package of the listing, as it failed each one before", async () => {
    setRegistryVersionAdmission(async () => {
      throw new Error("rule unreadable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = await listExtensionPackages({ limit: 100, viewerScope: "@acme" }, CONFIG);
    warn.mockRestore();
    expect(out).toEqual([]);
  });

  it("two listings each ask once (the answer is not kept between listings)", async () => {
    let asked = 0;
    setRegistryVersionAdmission(async () => {
      asked += 1;
      return async () => true;
    });
    await listExtensionPackages({ limit: 100, viewerScope: "@acme" }, CONFIG);
    await listExtensionPackages({ limit: 100, viewerScope: "@acme" }, CONFIG);
    expect(asked).toBe(2);
  });
});
