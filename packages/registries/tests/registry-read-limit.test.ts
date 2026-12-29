// cinatra#7404: every read of the registry client ends after a total limit. The
// real pacote stack runs against a local server that keeps a response open.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  extractAgentPackage,
  extractExtensionPackage,
  fetchExtensionTarballBytes,
  getAgentPackage,
  getPublishedExtensionKind,
  getPublishedExtensionSummary,
  resolveExtensionDistIntegrity,
  resolveMaxSatisfyingVersion,
} from "../src/verdaccio/client";
import type { VerdaccioConfig } from "../src/types";

const SLOW = "@cinatra-test/slow-data";
const SLOW_ARCHIVE = "@cinatra-test/slow-archive";
const SENTENCE = /^The registry took too long: reading (.+) did not finish within 5 minutes\.$/;

let server: Server;
let config: VerdaccioConfig;

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = decodeURIComponent(req.url ?? "");
    res.setHeader("cache-control", "no-store");
    if (url === `/${SLOW_ARCHIVE}`) {
      const version = { name: SLOW_ARCHIVE, version: "1.0.0", dist: { tarball: `${config.registryUrl}slow.tgz` } };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ name: SLOW_ARCHIVE, "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": version } }));
      return;
    }
    // A trickle: bytes keep coming, so no idle limit ends the read.
    res.write(" ");
    const trickle = setInterval(() => res.write(" "), 20);
    res.on("close", () => clearInterval(trickle));
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  config = { registryUrl: `http://localhost:${(server.address() as AddressInfo).port}/`, packageScope: "@cinatra-test", token: null, uiUrl: null };
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

afterEach(() => vi.restoreAllMocks());

/** The product's limit in 300 ms instead of 5 minutes. Returns the limits asked for. */
function shortLimit(): number[] {
  const asked: number[] = [];
  const real = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    asked.push(ms);
    return real(300);
  });
  return asked;
}

describe("the total limit of a registry read", () => {
  // red-first-expect: expected 'still reading' to match
  it.each([
    ["the dist integrity", SLOW, () => resolveExtensionDistIntegrity({ packageName: SLOW, packageVersion: "1.0.0" }, config)],
    ["the summary", SLOW, () => getPublishedExtensionSummary({ packageName: SLOW }, config)],
    ["the kind", SLOW, () => getPublishedExtensionKind({ packageName: SLOW }, config)],
    ["an agent's details", SLOW, () => getAgentPackage({ packageName: SLOW }, config)],
    ["the versions of a range", SLOW, () => resolveMaxSatisfyingVersion({ packageName: SLOW, range: "^1.0.0" }, config)],
    ["the archive bytes", `${SLOW_ARCHIVE}@1.0.0`, () => fetchExtensionTarballBytes({ packageName: SLOW_ARCHIVE, packageVersion: "1.0.0" }, config)],
    ["an agent archive", `${SLOW_ARCHIVE}@1.0.0`, () => extractAgentPackage({ packageName: SLOW_ARCHIVE, packageVersion: "1.0.0" }, config)],
    ["an extension archive", `${SLOW_ARCHIVE}@1.0.0`, () => extractExtensionPackage({ packageName: SLOW_ARCHIVE, packageVersion: "1.0.0" }, config)],
  ])("ends the read of %s from a registry that only trickles, and says so", async (_what, spec, read) => {
    const asked = shortLimit();
    const err = await Promise.race([
      read().then(
        () => null,
        (e: unknown) => e as Error & { code?: string },
      ),
      new Promise<Error & { code?: string }>((resolve) => setTimeout(() => resolve(new Error("still reading")), 2_000)),
    ]);
    expect(err?.message).toMatch(SENTENCE);
    expect(SENTENCE.exec(err!.message)![1]).toBe(spec);
    expect(err?.code).toBe("ETIMEDOUT");
    expect(asked).toEqual([5 * 60_000]);
  });

  // red-first-pin: leaves a caller's own signal alone
  it("leaves a caller's own signal alone", async () => {
    const limit = vi.spyOn(AbortSignal, "timeout");
    const own = new AbortController();
    setTimeout(() => own.abort(), 100);
    await expect(getPublishedExtensionSummary({ packageName: SLOW, signal: own.signal }, config)).rejects.not.toThrow(/took too long/);
    expect(limit).not.toHaveBeenCalled();
  });

  // red-first-pin: does not change the answer to a read that fails before the limit
  it("does not change the answer to a read that fails before the limit", async () => {
    await expect(
      getPublishedExtensionSummary({ packageName: SLOW_ARCHIVE, packageVersion: "9.0.0" }, config),
    ).rejects.toThrow(/version 9\.0\.0 of @cinatra-test\/slow-archive not found in the registry/);
  });
});
