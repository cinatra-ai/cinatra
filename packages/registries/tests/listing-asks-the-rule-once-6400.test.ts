// cinatra#6400 — the host's version rule reads its configuration (the instance
// identity and its registry setting) every time the registry client asks for
// it. A listing used to ask once PER PACKAGE; it now asks once per LISTING and
// every package of that listing takes the same answer. The rule still decides
// each VERSION, so what is listed does not change.
//
// The catalog listing reads packuments in chunks (16 packages, then twice as
// many each time, while fewer rows than asked for are visible). The test below
// makes it run several chunks (it counts them) and asserts one ask in total, and
// gives each package three versions of which only some are admitted.
//
// Before the change a listing of 200 packages asked 200 times.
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

const VERSIONS = ["1.0.0", "2.0.0", "3.0.0"] as const;
const integrityOf = (name: string, version: string) => `sha512-${name}-${version} sha256-${version}`;
const nameAt = (i: number) => `@acme/pkg-${String(i).padStart(4, "0")}`;

/**
 * Which versions the rule admits, by package index: 0 -> all three (latest 3.0.0
 * is taken), 1 -> 1.0.0 and 2.0.0 (latest is refused, the highest admitted 2.0.0
 * is taken), 2 -> 1.0.0 only, every other package -> none (not listed).
 */
function admitted(i: number, version: string): boolean {
  const kind = i % 25;
  if (kind === 0) return true;
  if (kind === 1) return version !== "3.0.0";
  if (kind === 2) return version === "1.0.0";
  return false;
}
const indexOf = (name: string) => Number.parseInt(name.slice(-4), 10);

/** Serve `size` packages with three versions each; count the chunks the listing reads. */
function serveRegistry(size: number) {
  const names = Array.from({ length: size }, (_, i) => nameAt(i));
  const served = { chunks: 0, readsInChunk: [] as number[] };
  let ruleJudgedSinceLastRead = true;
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
  vi.mocked(pacote.packument).mockImplementation(((spec: string) => {
    // A chunk reads its packuments together; the next chunk reads only after the
    // rule judged versions of the one before, so a read that follows a judgement starts a chunk.
    if (ruleJudgedSinceLastRead) {
      served.chunks += 1;
      served.readsInChunk.push(0);
      ruleJudgedSinceLastRead = false;
    }
    served.readsInChunk[served.readsInChunk.length - 1] += 1;
    return Promise.resolve({
      "dist-tags": { latest: "3.0.0" },
      versions: Object.fromEntries(
        VERSIONS.map((v) => [
          v,
          { name: spec, version: v, description: "desc", dist: { integrity: integrityOf(spec, v) }, cinatra: { kind: "skill" } },
        ]),
      ),
    });
  }) as never);
  return { served, judged: () => (ruleJudgedSinceLastRead = true) };
}

beforeEach(() => {
  vi.mocked(pacote.packument).mockReset();
});
afterEach(() => {
  setRegistryVersionAdmission(null);
  vi.unstubAllGlobals();
});

describe("a listing asks the host's version rule once (cinatra#6400)", () => {
  it("listExtensionPackages: several chunks of 200 packages, one ask in total, every version of every package judged", async () => {
    const registry = serveRegistry(200);
    const asked: string[] = [];
    const judged: string[] = [];
    const integrities = new Map<string, string | null>();
    setRegistryVersionAdmission(async (registryUrl) => {
      asked.push(registryUrl);
      return async ({ packageName, version, integrity }) => {
        registry.judged();
        judged.push(`${packageName}@${version}`);
        integrities.set(`${packageName}@${version}`, integrity);
        return admitted(indexOf(packageName), version);
      };
    });

    const out = await listExtensionPackages({ limit: 16, viewerScope: "@acme" }, CONFIG);

    // The listing really ran in several chunks (16, 32, 64, then the rest).
    expect(registry.served.chunks).toBeGreaterThanOrEqual(3);
    expect(registry.served.readsInChunk.slice(0, 3)).toEqual([16, 32, 64]);
    // ...and the rule was read exactly once for all of them.
    expect(asked).toEqual([CONFIG.registryUrl]);
    // Each version of each package was judged, with the integrity that version lists.
    expect(judged).toHaveLength(200 * VERSIONS.length);
    expect(new Set(judged).size).toBe(200 * VERSIONS.length);
    for (const [key, integrity] of integrities) {
      const at = key.lastIndexOf("@");
      expect(integrity).toBe(integrityOf(key.slice(0, at), key.slice(at + 1)));
    }
    // And only what the rule admits is listed, each package at its admitted default version.
    const listed = new Map(out.map((p) => [p.packageName, p.packageVersion]));
    expect(listed.get(nameAt(0))).toBe("3.0.0"); // latest admitted
    expect(listed.get(nameAt(1))).toBe("2.0.0"); // latest refused: the highest admitted
    expect(listed.get(nameAt(2))).toBe("1.0.0"); // only 1.0.0 admitted
    expect(listed.has(nameAt(3))).toBe(false); // nothing admitted: not listed
    expect(out.map((p) => indexOf(p.packageName)).every((i) => i % 25 <= 2)).toBe(true);
  });

  it("listAgentPackages: one ask for all packages, every version of every package judged", async () => {
    const registry = serveRegistry(30);
    const asked: string[] = [];
    const judged = new Set<string>();
    setRegistryVersionAdmission(async (registryUrl) => {
      asked.push(registryUrl);
      return async ({ packageName, version }) => {
        registry.judged();
        judged.add(`${packageName}@${version}`);
        return true;
      };
    });
    // The per-package detail read needs a tarball; only the asks and the judgements are counted here.
    vi.mocked(pacote.extract).mockRejectedValue(new Error("no tarball in this test"));
    await listAgentPackages({ limit: 100, viewerScope: "@acme" }, CONFIG);
    expect(asked).toEqual([CONFIG.registryUrl]);
    expect(judged.size).toBe(30 * VERSIONS.length);
  });

  it("a rule that cannot be read fails every package of the listing, as it failed each one before", async () => {
    serveRegistry(30);
    setRegistryVersionAdmission(async () => {
      throw new Error("rule unreadable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = await listExtensionPackages({ limit: 100, viewerScope: "@acme" }, CONFIG);
    warn.mockRestore();
    expect(out).toEqual([]);
  });

  it("two listings each ask once (the answer is not kept between listings)", async () => {
    serveRegistry(30);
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
