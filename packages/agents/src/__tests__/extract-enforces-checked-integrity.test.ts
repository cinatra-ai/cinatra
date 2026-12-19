// cinatra#6362 — the integrity the admission check read is the integrity the
// fetch enforces. The direct agent installer checks a package of the instance's
// own registry against the sha512 this instance recorded, then fetches it by
// registry extract; the extract is handed that checked sha512, so bytes that
// differ from the checked ones fail before anything is written. This runs the
// real extract (pacote) against a registry served in this process.
// red-first-expect: instead of rejecting
// red-first-pin: bytes that match the checked integrity are extracted
// red-first-pin: tarball bytes that differ from the integrity they are served under fail the extract
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { extractAgentPackage, cleanupExtractedAgentPackage } from "@cinatra-ai/registries";
import { buildNpmLayoutTarball } from "@/lib/supplied-package-tarball";

const NAME = "@acme-instance/helper-agent";
// Served under the integrity of the checked bytes, but with other bytes in the tarball.
const SWAPPED = "@acme-instance/swapped-agent";
const VERSION = "1.0.0";

const sri = (bytes: Uint8Array) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const pack = (description: string) =>
  buildNpmLayoutTarball([
    ["package.json", Buffer.from(JSON.stringify({ name: NAME, version: VERSION, description }))],
  ]);

// What the registry serves now (possibly replaced after the check), and what was checked.
let SERVED: Uint8Array;
let CHECKED: Uint8Array;

let server: Server;
let registryUrl = "";

beforeAll(async () => {
  SERVED = pack("bytes the registry serves");
  CHECKED = pack("bytes the instance published and the check read");
  server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname.slice(1));
    if (path === NAME) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: NAME,
          "dist-tags": { latest: VERSION },
          versions: {
            [VERSION]: { name: NAME, version: VERSION, dist: { tarball: `${registryUrl}/tarball.tgz`, integrity: sri(SERVED) } },
          },
        }),
      );
      return;
    }
    if (path === SWAPPED) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: SWAPPED,
          "dist-tags": { latest: VERSION },
          versions: {
            [VERSION]: { name: SWAPPED, version: VERSION, dist: { tarball: `${registryUrl}/tarball.tgz`, integrity: sri(CHECKED) } },
          },
        }),
      );
      return;
    }
    if (path === "tarball.tgz") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.from(SERVED));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  registryUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const config = () => ({ registryUrl, packageScope: "@acme-instance", token: "t", uiUrl: null });

describe("the registry extract enforces the checked integrity (cinatra#6362)", () => {
  it("bytes that differ from the checked integrity fail the extract", async () => {
    await expect(
      extractAgentPackage({ packageName: NAME, packageVersion: VERSION, expectedIntegrity: sri(CHECKED) }, config()),
    ).rejects.toMatchObject({ code: "EINTEGRITY" });
  });

  it("bytes that match the checked integrity are extracted", async () => {
    const extracted = await extractAgentPackage(
      { packageName: NAME, packageVersion: VERSION, expectedIntegrity: sri(SERVED) },
      config(),
    );
    try {
      expect(extracted.packageName).toBe(NAME);
      expect(extracted.packageVersion).toBe(VERSION);
    } finally {
      await cleanupExtractedAgentPackage(extracted.tempDir);
    }
  });

  it("a failed extract leaves no temporary folder behind", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "extract-scratch-"));
    const before = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    try {
      await expect(
        extractAgentPackage({ packageName: NAME, packageVersion: VERSION, expectedIntegrity: sri(CHECKED) }, config()),
      ).rejects.toMatchObject({ code: "EINTEGRITY" });
      expect((await readdir(scratch)).filter((entry) => entry.startsWith("cinatra-agent-extract-"))).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("tarball bytes that differ from the integrity they are served under fail the extract", async () => {
    await expect(
      extractAgentPackage({ packageName: SWAPPED, packageVersion: VERSION, expectedIntegrity: sri(CHECKED) }, config()),
    ).rejects.toMatchObject({ code: "EINTEGRITY" });
  });
});
