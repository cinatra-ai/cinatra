import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { x as extractTar } from "tar";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6986 — a package built from a stored template carries the license that
// its author states in the agent's source folder, with the license files, and is
// not sent without one. Real here: the publisher, the license check, the folder
// lookup. The registry is served in this process.

const state = vi.hoisted(() => ({ sourceRoot: "", reads: [] as string[] }));
vi.mock("@cinatra-ai/extensions/license-files", async (importOriginal) => {
  const real = await importOriginal<typeof import("@cinatra-ai/extensions/license-files")>();
  return { ...real, readLicenseFile: (dir: string, name: string) => (state.reads.push(name), real.readLicenseFile(dir, name)) };
});
vi.mock("../agent-runtime-mount", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-runtime-mount")>()),
  resolveDevExtensionSourceRoot: () => state.sourceRoot,
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: vi.fn(() => ({ instanceNamespace: "lantern-ns" })) }));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: vi.fn(() => null) }));

import { publishAgentPackage } from "../verdaccio/client";

const PKG = "@lantern-ns/lantern-courier-agent";
const NO_LICENSE = /^package\.json names no license\. Add a "license" entry/;

let server: Server;
let registryUrl = "";
let held: string[] = [];
let sent: Array<{ versions: Record<string, { license?: unknown }>; _attachments: Record<string, { data: string }> }> = [];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    res.setHeader("content-type", "application/json");
    if (req.method === "PUT") {
      sent.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.statusCode = 201;
      return res.end("{}");
    }
    res.statusCode = held.length > 0 ? 200 : 404;
    return res.end(JSON.stringify({ name: PKG, versions: Object.fromEntries(held.map((v) => [v, { name: PKG, version: v }])), "dist-tags": {} }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  registryUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

let work = "";
beforeEach(async () => {
  held = [];
  sent = [];
  state.reads = [];
  work = await mkdtemp(path.join(tmpdir(), "lantern-template-license-"));
  state.sourceRoot = path.join(work, "extensions");
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

async function writeSource(manifest: Record<string, unknown>, files: Record<string, string | Uint8Array> = {}) {
  const dir = path.join(state.sourceRoot, "lantern-ns", "lantern-courier-agent");
  await mkdir(path.join(dir, "cinatra"), { recursive: true });
  await writeFile(path.join(dir, "cinatra", "oas.json"), "{}");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: PKG, version: "0.9.0", ...manifest }));
  for (const [name, bytes] of Object.entries(files)) await writeFile(path.join(dir, name), bytes);
}

function publish(options: Parameters<typeof publishAgentPackage>[2] = {}) {
  const template = {
    id: "tpl-lantern", orgId: "org-lantern", name: "Lantern courier", description: "Carries lantern notes.",
    sourceNl: "n/a", taskSpec: "n/a", type: "leaf", status: "draft", packageName: PKG, packageVersion: null,
    inputSchema: {}, outputSchema: null, approvalPolicy: { steps: [] }, hitlScreens: [], compiledPlan: [],
    executionProvider: "wayflow", triggerMode: "manual", gatedSteps: [], ownerLevel: "organization",
    ownerId: "org-lantern", agentDependencies: null, origin: null, createdAt: new Date(), updatedAt: new Date(),
  };
  const version = { id: "v1", templateId: "tpl-lantern", versionNumber: 1, contentHash: "abcdef0123456789", snapshot: {}, createdAt: new Date() };
  return publishAgentPackage(
    {
      template: template as never, version: version as never, semver: "1.2.0", title: "Lantern courier", changelog: null,
      riskLevel: "low", toolAccess: [], hasApprovalGates: false,
    },
    { registryUrl, uiUrl: registryUrl, token: "fixture-token", packageScope: "@lantern-ns" } as never,
    options,
  );
}

/** Unpacks the one package the registry received. */
async function received(): Promise<{ dir: string; manifest: { license?: unknown }; listed: { license?: unknown }; tarball: Buffer }> {
  expect(sent).toHaveLength(1);
  const tarball = Buffer.from(Object.values(sent[0]._attachments)[0].data, "base64");
  const file = path.join(work, "received.tgz");
  await writeFile(file, tarball);
  await extractTar({ file, cwd: work });
  const dir = path.join(work, "package");
  return { dir, manifest: JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")), listed: sent[0].versions["1.2.0"], tarball };
}

describe("cinatra#6986: the license of a package built from a stored template", () => {
  it("carries the declared entry and the license files byte for byte", async () => {
    const text = Buffer.from([0xef, 0xbb, 0xbf, 0x4c, 0x69, 0x7a, 0xe9, 0x09, 0x0b, 0x0c, 0x0d, 0x0a, 0xff]);
    await writeSource({ license: "SEE LICENSE IN TERMS.txt" }, { "TERMS.txt": text, "LICENSE.md": "Lantern terms\n", "notes.txt": "not a license" });

    const result = await publish();

    expect(result).toMatchObject({ published: true, license: "SEE LICENSE IN TERMS.txt" });
    const { dir, manifest, listed, tarball } = await received();
    expect(manifest.license).toBe("SEE LICENSE IN TERMS.txt");
    expect(listed.license).toBe("SEE LICENSE IN TERMS.txt");
    expect(await readFile(path.join(dir, "TERMS.txt"))).toEqual(text);
    expect(await readFile(path.join(dir, "LICENSE.md"), "utf8")).toBe("Lantern terms\n");
    await expect(readFile(path.join(dir, "notes.txt"))).rejects.toThrow();
    expect(result.integrity).toBe(`sha512-${createHash("sha512").update(tarball).digest("base64")}`);
  });

  it("carries a name nobody knows as declared", async () => {
    await writeSource({ license: "Lantern Commercial License 2" });
    expect(await publish()).toMatchObject({ published: true, license: "Lantern Commercial License 2" });
    expect((await received()).manifest.license).toBe("Lantern Commercial License 2");
  });

  it("a README.md that the entry names as the license text replaces the built one", async () => {
    await writeSource({ license: "SEE LICENSE IN README.md" }, { "README.md": "The lantern terms." });
    await publish();
    expect(await readFile(path.join((await received()).dir, "README.md"), "utf8")).toBe("The lantern terms.");
  });

  it("does not count the generated README.md as license text", async () => {
    const license = "SEE LICENSE IN README.md";
    await writeSource({ license });
    const outcome = await publish().catch((error: unknown) => error);
    expect(outcome).toMatchObject({ reason: "no-text", message: expect.stringContaining("README.md") });
    expect(sent).toEqual([]);
  });

  it("does not count the generated README.md when the call names it without a source", async () => {
    const outcome = await publish({ license: "SEE LICENSE IN README.md" }).catch((error: unknown) => error);
    expect(outcome).toMatchObject({ reason: "no-text", message: expect.stringContaining("README.md") });
    expect(sent).toEqual([]);
  });

  it("sends nothing without a license", async () => {
    await expect(publish()).rejects.toMatchObject({ code: "LICENSE_DETECTION_REJECTED", reason: "missing", message: expect.stringMatching(NO_LICENSE) });
    await writeSource({});
    await expect(publish()).rejects.toMatchObject({ code: "LICENSE_DETECTION_REJECTED", reason: "missing" });
    expect(sent).toEqual([]);
  });

  it("sends nothing when the file that the entry names is not in the source", async () => {
    await writeSource({ license: "SEE LICENSE IN TERMS.txt" });
    await expect(publish()).rejects.toMatchObject({ reason: "no-text", message: expect.stringContaining("TERMS.txt") });
    expect(sent).toEqual([]);
  });

  it("does not read the folder of another package with the same last name part", async () => {
    await writeSource({ name: "@other-ns/lantern-courier-agent", license: "MIT" });
    await expect(publish()).rejects.toMatchObject({ reason: "missing" });
    expect(sent).toEqual([]);
  });

  it("the license of the call counts when no source names one", async () => {
    expect(await publish({ license: "Lantern Community License" })).toMatchObject({ published: true, license: "Lantern Community License" });
    expect((await received()).manifest.license).toBe("Lantern Community License");
  });

  it("the license of the call never replaces the one of the source, a refused one included", async () => {
    await writeSource({ license: "Lantern Commercial License" });
    expect(await publish({ license: "MIT" })).toMatchObject({ license: "Lantern Commercial License" });
    sent = [];
    await writeSource({ license: ["MIT"] });
    await expect(publish({ license: "MIT" })).rejects.toMatchObject({ reason: "no-name" });
    expect(sent).toEqual([]);
  });

  it("the SPDX header of a source license file counts without an entry, and the call does not replace it", async () => {
    await writeSource({}, { LICENSE: "SPDX-License-Identifier: MIT\n" });
    expect(await publish({ license: "Lantern Commercial License" })).toMatchObject({ published: true, license: "MIT" });
    const { dir, manifest } = await received();
    expect(manifest).not.toHaveProperty("license");
    expect(await readFile(path.join(dir, "LICENSE"), "utf8")).toBe("SPDX-License-Identifier: MIT\n");
  });

  it("the license of the call does not stand in for a source that cannot be read", async () => {
    await writeSource({ license: "UNLICENSED" });
    await writeFile(path.join(state.sourceRoot, "lantern-ns", "lantern-courier-agent", "package.json"), '{ "license": "UNLICENSED"');
    await expect(publish({ license: "MIT" })).rejects.toMatchObject({
      code: "LICENSE_DETECTION_REJECTED", reason: "unreadable", message: expect.stringContaining("package.json of the package cannot be read"),
    });
    expect(sent).toEqual([]);
  });

  it("a copyleft license asks for the acknowledgement, and is published with it", async () => {
    await writeSource({ license: "GPL-3.0-only" });
    await expect(publish()).rejects.toMatchObject({ code: "LICENSE_ACKNOWLEDGEMENT_REQUIRED" });
    expect(sent).toEqual([]);
    expect(await publish({ acceptCopyleft: true })).toMatchObject({ published: true, license: "GPL-3.0-only" });
  });

  it.each([
    {
      kind: "binary extension", name: "TERMS.pdf", bytes: "The terms.",
      message: "The license file TERMS.pdf is not a text file. Replace it with a plain text file, then publish again.",
    },
    {
      kind: "oversized", name: "LICENSE", bytes: `The terms.\nAKIA${"QZ7LANTERN2COURI"}\n`.padEnd(1_048_577),
      message: "The license file LICENSE is too large to be checked for credentials. Make it 1 MiB or smaller, then publish again.",
    },
    {
      kind: "UTF-16", name: "LICENSE", bytes: Buffer.from("The terms.", "utf16le"),
      message: "The license file LICENSE is not a text file. Replace it with a plain text file, then publish again.",
    },
  ])("sends no license file the credential scan cannot check ($kind)", async ({ name, bytes, message }) => {
    await writeSource({ license: `SEE LICENSE IN ${name}` }, { [name]: bytes });
    const outcome = await publish().catch((error: unknown) => error);
    expect(outcome).toMatchObject({ reason: "unreadable", message });
    expect(sent).toEqual([]);
  });

  it("sends no license file that holds a credential", async () => {
    await writeSource({ license: "SEE LICENSE IN TERMS.txt" }, { "TERMS.txt": `The terms.\nAKIA${"QZ7LANTERN2COURI"}\n` });
    await expect(publish()).rejects.toMatchObject({
      reason: "credential",
      message: "The package.json or a license file seems to hold a credential (TERMS.txt:2). Remove it, then publish again.",
    });
    expect(sent).toEqual([]);
  });

  it.each([
    {
      where: "the license object of the source",
      secret: ["eyJ" + "hbGciOiJIUzI1NiJ9", "eyJ" + "zdWIiOiJsYW50ZXJuIn0", "bGFudGVybi1zaWduZWQ"].join("."),
      run: async (secret: string) => {
        await writeSource({ license: { type: "MIT", url: `https://lantern.test/terms?token=${secret}` } });
        return publish();
      },
    },
    {
      where: "the license of the call",
      secret: "AKIA" + "QZ7LANTERN2COURI",
      run: async (secret: string) => publish({ license: `Lantern License ${secret}` }),
    },
  ])("sends nothing when package.json would hold a credential from $where", async ({ secret, run }) => {
    const outcome = (await run(secret).catch((error: unknown) => error)) as Error;
    expect(outcome).toMatchObject({
      reason: "credential",
      message: expect.stringMatching(/^The package\.json or a license file seems to hold a credential \(package\.json:\d+\)\. Remove it, then publish again\.$/),
    });
    expect(outcome.message).not.toContain(secret);
    expect(sent).toEqual([]);
  });

  it.each([
    { bytes: "control characters", text: [0x01, 0x02, 0x1b, 0x03] },
    { bytes: "a delete character", text: [0x4c, 0x7f] },
  ])("sends no license file without a file extension that holds $bytes", async ({ text }) => {
    await writeSource({ license: "MIT" }, { LICENSE: Buffer.from(text) });
    await expect(publish()).rejects.toMatchObject({
      reason: "unreadable",
      message: "The license file LICENSE is not a text file. Replace it with a plain text file, then publish again.",
    });
    expect(sent).toEqual([]);
  });

  it.each([
    { when: "beside a license name", manifest: { license: "MIT" }, call: {}, name: "LICENSE" },
    { when: "without a license entry", manifest: {}, call: {}, name: "LICENSE" },
    { when: "named by the call", manifest: {}, call: { license: "SEE LICENSE IN TERMS.txt" }, name: "TERMS.txt" },
  ])("refuses a license file over 1 MiB without reading it ($when)", async ({ manifest, call, name }) => {
    await writeSource(manifest, { [name]: "The terms.\n".padEnd(1_048_577) });
    await expect(publish(call)).rejects.toMatchObject({
      reason: "unreadable",
      message: `The license file ${name} is too large to be checked for credentials. Make it 1 MiB or smaller, then publish again.`,
    });
    expect(state.reads).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("returns an existing version even when the source package.json cannot be parsed", async () => {
    held = ["1.2.0"];
    await writeSource({}, { "package.json": "{" });
    const outcome = await publish().catch((error: unknown) => error);
    expect(outcome).toMatchObject({ published: false, alreadyPublished: true });
    expect(sent).toEqual([]);
  });

  // red-first-pin: a version the registry already holds is not judged and names no license
  it("a version the registry already holds is not judged and names no license", async () => {
    held = ["1.2.0"];
    const result = await publish();
    expect(result).toMatchObject({ published: false, alreadyPublished: true });
    expect(result).not.toHaveProperty("license");
  });
});
