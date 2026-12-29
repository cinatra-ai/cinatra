import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { x as extractTar } from "tar";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ sourceRoot: "" }));
vi.mock("../agent-runtime-mount", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-runtime-mount")>()),
  resolveDevExtensionSourceRoot: () => state.sourceRoot,
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: vi.fn(() => ({ instanceNamespace: "lantern-ns" })) }));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: vi.fn(() => null) }));

import { publishAgentPackage } from "../verdaccio/client";

const PKG = "@lantern-ns/lantern-courier-agent";
const MIT = "SPDX-License-Identifier: MIT\n";
const GPL = "SPDX-License-Identifier: GPL-3.0-only\n";

type Sent = { versions: Record<string, { license?: unknown }>; _attachments: Record<string, { data: string }> };
let server: Server;
let registryUrl = "";
let sent: Sent[] = [];
let work = "";

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    res.setHeader("content-type", "application/json");
    if (req.method === "PUT") sent.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.statusCode = req.method === "PUT" ? 201 : 404;
    return res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  registryUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(async () => {
  sent = [];
  work = await realpath(await mkdtemp(path.join(tmpdir(), "lantern-template-license-")));
  state.sourceRoot = path.join(work, "extensions");
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

async function writeSource(manifest: Record<string, unknown>, files: Record<string, string> = {}, name = PKG) {
  const dir = path.join(state.sourceRoot, ...name.slice(1).split("/"));
  await mkdir(path.join(dir, "cinatra"), { recursive: true });
  await writeFile(path.join(dir, "cinatra", "oas.json"), "{}");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.9.0", ...manifest }));
  for (const [file, text] of Object.entries(files)) await writeFile(path.join(dir, file), text);
  return dir;
}

function publish(packageName: string | null = PKG) {
  const template = {
    id: "tpl-lantern", orgId: "org-lantern", name: "Lantern courier agent", description: "Carries lantern notes.",
    sourceNl: "n/a", taskSpec: "n/a", type: "leaf", status: "draft", packageName, packageVersion: null,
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
  );
}

/** Unpacks the one package the registry received. */
async function received() {
  expect(sent).toHaveLength(1);
  const file = path.join(work, "received.tgz");
  await writeFile(file, Buffer.from(Object.values(sent[0]._attachments)[0].data, "base64"));
  await extractTar({ file, cwd: work });
  const dir = path.join(work, "package");
  const manifest = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")) as { license?: unknown };
  return { dir, files: (await readdir(dir)).sort(), license: manifest.license, listed: sent[0].versions["1.2.0"].license };
}

async function refused(reason: RegExp) {
  const error = await publish().then(() => null, (cause: Error) => cause);
  expect(sent).toEqual([]);
  expect(error?.message).toMatch(reason);
  return error?.message;
}

const PLAIN = ["README.md", "cinatra", "package.json"];

describe("cinatra#6986: the license of a package published from a stored template", () => {
  it.each(["LICENSE", "license.txt"])("sends the entry and %s", async (file) => {
    await writeSource({ license: "MIT" }, { [file]: "Lantern terms." });
    await publish();
    const got = await received();
    expect([got.license, got.listed]).toEqual(["MIT", "MIT"]);
    expect(await readFile(path.join(got.dir, file), "utf8")).toBe("Lantern terms.");
  });

  it.each([MIT, "Lantern terms."])("sends the license file without an entry: %j", async (text) => {
    await writeSource({}, { LICENSE: text });
    await publish();
    const got = await received();
    expect(got.license).toBeUndefined();
    expect(await readFile(path.join(got.dir, "LICENSE"), "utf8")).toBe(text);
  });

  it.each([
    ["no source folder", async () => {}, PKG],
    ["no package name", async () => {}, null],
    ["neither entry nor license file", async () => void (await writeSource({})), PKG],
  ])("publishes as before with %s", async (_what, prepare, name) => {
    await prepare();
    await publish(name);
    const got = await received();
    expect(got.license).toBeUndefined();
    expect(got.files).toEqual(PLAIN);
  });

  it("takes the folder of the package's own vendor, not one of the same short name", async () => {
    const other = "@cinatra-ai/lantern-courier-agent";
    await writeSource({ license: "Apache-2.0" });
    await writeSource({ license: "MIT" }, {}, other);
    await publish(other);
    expect((await received()).license).toBe("MIT");
  });

  it("sends a .spdx file that states the license and has it judged", async () => {
    await writeSource({}, { ".spdx": MIT });
    await publish();
    expect(await readFile(path.join((await received()).dir, ".spdx"), "utf8")).toBe(MIT);
  });

  it("takes the license of a source folder that has no agent definition yet", async () => {
    const dir = await writeSource({ license: "MIT" }, { LICENSE: "Lantern terms." });
    await rm(path.join(dir, "cinatra"), { recursive: true });
    await publish();
    expect((await received()).license).toBe("MIT");
  });

  it("publishes as before beside an old folder of the same short name", async () => {
    const old = path.join(state.sourceRoot, "lantern-courier-agent");
    await mkdir(old, { recursive: true });
    await writeFile(path.join(old, "agent.json"), "{}");
    await publish();
    expect((await received()).files).toEqual(PLAIN);
  });

  it.each(["lantern-ns", path.join("lantern-ns", "lantern-courier-agent")])("refuses a source folder with a link at %s", async (part) => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    const at = path.join(state.sourceRoot, part);
    const elsewhere = path.join(work, "elsewhere");
    await rename(at, elsewhere);
    await symlink(elsewhere, at);
    await refused(/is a link/);
    await rm(elsewhere, { recursive: true });
    await refused(/is a link/);
  });

  it("takes a source root that is reached through a link", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    await rename(state.sourceRoot, path.join(work, "kept"));
    await symlink(path.join(work, "kept"), state.sourceRoot);
    await publish();
    expect((await received()).license).toBe("MIT");
  });

  it.each<[string, Record<string, unknown>, Uint8Array]>([
    ["bytes that are no text", { license: "MIT" }, Buffer.from([0x4c, 0x00, 0x01, 0x02])],
    ["bytes that are no UTF-8", { license: "MIT" }, Buffer.from([0x4c, 0xe9, 0x20])],
    ["UTF-16", {}, Buffer.from("\uFEFFTerms", "utf16le")],
  ])("refuses a license file of %s", async (_what, manifest, bytes) => {
    const dir = await writeSource(manifest);
    await writeFile(path.join(dir, "LICENSE"), bytes);
    await refused(/LICENSE is not a text file/);
  });

  it("sends a license text with a byte order mark and a page break as it is", async () => {
    const text = "\uFEFFTerms\r\n\f\tMore terms\n";
    await writeSource({ license: "MIT" }, { LICENSE: text });
    await publish();
    expect(await readFile(path.join((await received()).dir, "LICENSE"), "utf8")).toBe(text);
  });

  it("refuses two license files by name", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms", COPYING: "Other terms" });
    await refused(/more than one license file: COPYING, LICENSE/);
  });

  it.each([
    ["no package.json", (file: string) => unlink(file)],
    ["another package name", (file: string) => writeFile(file, JSON.stringify({ name: "@lantern-ns/other-agent", license: "MIT" }))],
    ["a link as package.json", async (file: string) => {
      await writeFile(path.join(work, "outside.json"), JSON.stringify({ name: PKG, license: "MIT" }));
      await unlink(file);
      await symlink(path.join(work, "outside.json"), file);
    }],
    ["a pipe as package.json", async (file: string) => {
      await unlink(file);
      execFileSync("mkfifo", [file]);
    }],
  ])("refuses a source folder with %s", async (_what, change) => {
    const dir = await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    await change(path.join(dir, "package.json"));
    await refused(/no package\.json with this package name/);
  });

  it("does not take a link as the license file", async () => {
    const dir = await writeSource({ license: "SEE LICENSE IN LICENSE" });
    await writeFile(path.join(work, "outside.txt"), "Outside terms");
    await symlink(path.join(work, "outside.txt"), path.join(dir, "LICENSE"));
    await refused(/holds no such file/);
  });

  it.each([
    [{}, { LICENSE: GPL }, /copyleft/i],
    [{}, { LICENSE: "\uFEFF" + GPL }, /copyleft/i],
    [{ license: "GPL-3.0-only" }, { LICENSE: "Terms" }, /copyleft/i],
    [{}, { "license.txt": GPL }, /name license\.txt LICENSE/],
    [{ license: "UNLICENSED" }, {}, /holds no license text/],
    [{}, { ".spdx": GPL }, /copyleft/i],
    [{}, { ".spdx": MIT, LICENSE: "Terms" }, /more than one license file: \.spdx, LICENSE/],
    [{ license: "SEE LICENSE IN README.md" }, { "README.md": "Terms" }, /cannot be sent as the license file/],
    [{ license: "SEE LICENSE IN package-lock.json" }, { "package-lock.json": "Terms" }, /cannot be sent as the license file/],
    [{ license: "SEE LICENSE IN notes.txt" }, { "notes.txt": "Terms" }, /cannot be sent as the license file/],
    [{ license: "SEE LICENSE IN terms.pdf" }, { "terms.pdf": "Terms" }, /cannot be sent as the license file/],
  ])("refuses %j with %j", async (manifest, files, reason) => {
    await writeSource(manifest, files as Record<string, string>);
    await refused(reason);
  });

  const key = "AKIA" + "QZ7LANTERN2COURI";

  it.each([
    [{ license: "MIT" }, { LICENSE: "Terms\n" + key }, /LICENSE:2 holds a possible credential/],
    [{ license: { type: "MIT", url: "https://lantern.test/?k=" + key } }, {}, /package\.json:\d+ holds a possible credential/],
  ])("refuses a credential in what would go out, without repeating it", async (manifest, files, reason) => {
    await writeSource(manifest, files as Record<string, string>);
    expect(await refused(reason)).not.toContain(key);
  });
});
