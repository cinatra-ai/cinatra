// cinatra#6362 — the integrity the admission check read is the integrity the
// fetch enforces. The direct agent installer checks a package of the instance's
// own registry against the sha512 this instance recorded, then fetches it by
// registry extract; the extract is handed that checked sha512, so bytes that
// differ from the checked ones fail before anything is written. This runs the
// real extract (pacote) against a registry served in this process.
// red-first-expect: instead of rejecting
// red-first-pin: bytes that match the checked integrity are extracted
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { extractAgentPackage, cleanupExtractedAgentPackage } from "@cinatra-ai/registries";
import { buildNpmLayoutTarball } from "@/lib/supplied-package-tarball";

const NAME = "@acme-instance/helper-agent";
const VERSION = "1.0.0";

const sri = (bytes: Uint8Array) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const pack = (description: string) =>
  buildNpmLayoutTarball([
    ["package.json", Buffer.from(JSON.stringify({ name: NAME, version: VERSION, description }))],
  ]);

// What the registry serves now (possibly replaced after the check), and what was checked.
const SERVED = pack("bytes the registry serves");
const CHECKED = pack("bytes the instance published and the check read");

let server: Server;
let registryUrl = "";

beforeAll(async () => {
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
});
