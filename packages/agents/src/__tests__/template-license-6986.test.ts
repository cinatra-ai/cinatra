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
type Sent = { versions: Record<string, { license?: unknown }>; _attachments: Record<string, { data: string }> };
let server: Server;
let registryUrl = "";
let sent: Sent[] = [];
let asked: string[] = [];
let work = "";

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    asked.push(req.method ?? "");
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
  asked = [];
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

function publish(packageName: string | null = PKG, extra: { license?: string; licenseAcknowledged?: boolean } = {}) {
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
      ...extra, template: template as never, version: version as never, semver: "1.2.0", title: "Lantern courier", changelog: null,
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
const WITH_TEXT = ["LICENSE", ...PLAIN];

describe("cinatra#6986: the license name of a package published from a stored template", () => {
  it.each([
    "MIT", "Apache-2.0", "apache-2.0", "mIt AND (IsC OR bSd-3-cLaUsE)", "MIT OR Apache-2.0", "(MIT AND ISC) OR BSD-3-Clause",
    "BSD-2-Clause", "0BSD", "Unlicense", "BUSL-1.1", "Acme Commercial License", "LicenseRef-Acme-Commercial", "EPL-2.0", "CDDL-1.0",
    "MPL-1.1", "MIT OR EPL-2.0", "MIT OR Acme", "MIT OR GPL-3.0-only", "MIT OR (ISC AND MPL-2.0)", "MIT WITH Classpath-exception-2.0",
    "MIT\u00a0OR\u00a0Apache-2.0", " ".repeat(300) + "MIT",
  ])("sends %j unchanged, with the license file of the folder", async (license) => {
    await writeSource({ license }, { LICENSE: "Lantern terms." });
    await publish();
    const got = await received();
    expect([got.license, got.listed]).toEqual([license, license]);
    expect(got.files).toEqual(WITH_TEXT);
    expect(await readFile(path.join(got.dir, "LICENSE"), "utf8")).toBe("Lantern terms.");
  });

  it("sends the text of the old object form of the entry", async () => {
    await writeSource({ license: { type: "BUSL-1.1", url: "https://example.com" } });
    await publish();
    const got = await received();
    expect([got.license, got.listed]).toEqual(["BUSL-1.1", "BUSL-1.1"]);
    expect(got.files).toEqual(PLAIN);
  });

  const TERMS = Buffer.from("\u00a9 M\u00fcller, all rights reserved", "latin1");
  it.each([
    ["UNLICENSED", "LICENSE"],
    ["UNLICENSED", "copying"],
    ["SEE LICENSE IN EULA.txt", "EULA.txt"],
    ["SEE LICENSE IN ./EULA.txt", "EULA.txt"],
    ["SEE LICENSE IN README.md", "README.md"],
    ["SEE LICENSE IN readme.MD", "readme.MD"],
    ["SEE LICENSE IN @terms", "@terms"],
    ["SEE LICENSE IN .terms", ".terms"],
    ["SEE LICENSE IN __proto__.txt", "__proto__.txt"],
  ])("packs the text of %j byte for byte from %s", async (license, file) => {
    const dir = await writeSource({ license });
    await writeFile(path.join(dir, file), TERMS);
    await publish();
    const got = await received();
    expect(got.license).toBe(license);
    expect(await readFile(path.join(got.dir, file))).toEqual(TERMS);
    expect(got.files.filter((name) => name.toLowerCase() === file.toLowerCase())).toEqual([file]);
    expect(got.files).toContain("package.json");
    expect(got.files).toContain("cinatra");
  });

  async function refusedWith(reason: RegExp, code = "LICENSE_DETECTION_REJECTED") {
    const error = await publish().then(() => null, (cause: Error & { code?: string }) => cause);
    expect(sent).toEqual([]);
    expect(error?.message).toMatch(reason);
    expect(error?.code).toBe(code);
  }

  it.each<[string, Record<string, string>, RegExp]>([
    ["UNLICENSED", {}, /holds no license text/],
    ["UNLICENSED", { LICENSE: " \n" }, /holds no license text/],
    ["SEE LICENSE IN EULA.txt", { LICENSE: "Terms." }, /"SEE LICENSE IN EULA\.txt".*holds no such file/],
    ["SEE LICENSE IN EULA.txt", { "EULA.txt": "" }, /"SEE LICENSE IN EULA\.txt".*holds no such file/],
    ["SEE LICENSE IN package.json", {}, /cannot hold the license text/],
    ["SEE LICENSE IN .env", { ".env": "Terms." }, /cannot hold the license text/],
    ["SEE LICENSE IN ../EULA.txt", {}, /is unclear/],
    ["MIT OR UNLICENSED", { LICENSE: "Terms." }, /is unclear/],
    ["x".repeat(256), {}, /longer than 255 bytes/],
  ])("refuses %j with the files %j", async (license, files, reason) => {
    await writeSource({ license }, files);
    await refusedWith(reason);
  });

  it.each<[unknown]>([[{ toString: null }], [["MIT"]], [42], [true], ["   "]])("refuses the license %j, which names none", async (license) => {
    await writeSource({ license });
    await refusedWith(/does not name one license/);
  });

  it("does not take a link for the license text", async () => {
    const dir = await writeSource({ license: "SEE LICENSE IN EULA.txt" });
    await writeFile(path.join(work, "outside.txt"), "Outside terms.");
    await symlink(path.join(work, "outside.txt"), path.join(dir, "EULA.txt"));
    await refusedWith(/holds no such file/);
  });

  it.each(["GPL-3.0-only", "MPL-2.0", "MIT AND GPL-3.0-only"])("asks the acknowledgement for %s", async (license) => {
    await writeSource({ license });
    await refusedWith(/requires explicit acknowledgement/, "LICENSE_ACKNOWLEDGEMENT_REQUIRED");
    await publish(PKG, { licenseAcknowledged: true });
    expect((await received()).license).toBe(license);
  });

  const KEY = ["gh", "p_"].join("") + "Qz7Lm2Xc9Rv4Tn8Bw3Ks6Yd1Hf5Jg0Pa";
  it.each([
    ["a license file", "LICENSE", Buffer.from(`Terms ${KEY}`)],
    ["a UTF-16 license file", "LICENSE", Buffer.from(`\ufeff${KEY} terms`, "utf16le")],
    ["a named license file", `${KEY}.txt`.slice(4), Buffer.from(`Terms ${KEY}`)],
  ])("sends nothing with a key in %s, and names neither the key nor the file", async (_what, file, text) => {
    const dir = await writeSource({ license: file === "LICENSE" ? "UNLICENSED" : "SEE LICENSE IN EULA.txt" });
    await writeFile(path.join(dir, file === "LICENSE" ? file : "EULA.txt"), text);
    const error = await publish().then(() => null, (cause: Error) => cause);
    expect(error?.name).toBe("PackageKeyRefusal");
    expect(error?.message).toMatch(/nothing was sent to the registry: a license file has 1 finding \(github-pat\)\./);
    expect(error?.message).not.toContain(KEY.slice(4));
    expect(asked).toEqual(["GET"]);
    expect(sent).toEqual([]);
  });

  it("refuses a license file larger than 1 MiB", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "x".repeat(1_048_577) });
    await refused(/license file of .* is larger than 1 MiB/);
  });

  const MISSING = /^The license is missing: state the license that this agent is published under in the "license" input/;
  const oldFolder = async () => {
    const old = path.join(state.sourceRoot, "lantern-courier-agent");
    await mkdir(old, { recursive: true });
    await writeFile(path.join(old, "package.json"), JSON.stringify({ name: PKG, license: "MIT" }));
  };
  const WITHOUT_ENTRY = [
    ["no source folder", async () => {}, PKG],
    ["no package name", async () => {}, null],
    ["no license entry", async () => void (await writeSource({})), PKG],
    ["a null license entry", async () => void (await writeSource({ license: null })), PKG],
    ["an empty license entry", async () => void (await writeSource({ license: "" })), PKG],
    ["a license file alone", async () => void (await writeSource({}, { LICENSE: "SPDX-License-Identifier: MIT" })), PKG],
    ["an old folder of the same short name", oldFolder, PKG],
  ] as const;

  it.each(WITHOUT_ENTRY)("refuses a publish that states no license, with %s", async (_what, prepare, name) => {
    await prepare();
    for (const extra of [{}, { license: "" }]) {
      const error = await publish(name, extra).then(() => null, (cause: Error & { code?: string }) => cause);
      expect([error?.code, error?.message]).toEqual(["LICENSE_DETECTION_REJECTED", expect.stringMatching(MISSING)]);
    }
    expect(asked).toEqual(["GET", "GET"]);
    expect(sent).toEqual([]);
  });

  it.each(WITHOUT_ENTRY)("sends the stated license unchanged, with %s", async (_what, prepare, name) => {
    await prepare();
    await publish(name, { license: "Acme Commercial License" });
    const got = await received();
    expect([got.license, got.listed]).toEqual(["Acme Commercial License", "Acme Commercial License"]);
  });

  it("takes an input that states what the source folder states", async () => {
    await writeSource({ license: "MIT" });
    await publish(PKG, { license: "MIT" });
    expect((await received()).license).toBe("MIT");
  });

  it("takes an input of characters that show nothing as no input", async () => {
    await writeSource({ license: "MIT" });
    await publish(PKG, { license: "\u00a0\u200b\ufeff" });
    expect((await received()).license).toBe("MIT");
  });

  it.each(["Apache-2.0", "mit", "MIT "])("refuses the input %j beside the entry MIT and names both", async (license) => {
    await writeSource({ license: "MIT" });
    const error = await publish(PKG, { license }).then(() => null, (cause: Error) => cause);
    expect(error?.message).toContain(`states the license "MIT", but this publish states ${JSON.stringify(license)}.`);
    expect(sent).toEqual([]);
  });

  it.each(["entry", "input"])("names no literal key of the %s in that refusal", async (side) => {
    const key = ["gh", "p_"].join("") + "Qz7Lm2Xc9Rv4Tn8Bw3Ks6Yd1Hf5Jg0Pa";
    await writeSource({ license: side === "entry" ? key : "MIT" });
    const error = await publish(PKG, { license: side === "input" ? key : "MIT" }).then(() => null, (cause: Error) => cause);
    expect(error?.message).toContain("a text that holds a literal key");
    expect(error?.message).not.toContain(key.slice(4));
    expect(sent).toEqual([]);
  });

  it("refuses a literal key stated as the license", async () => {
    const key = ["gh", "p_"].join("") + "Qz7Lm2Xc9Rv4Tn8Bw3Ks6Yd1Hf5Jg0Pa";
    const error = await publish(PKG, { license: key }).then(() => null, (cause: Error) => cause);
    expect(error?.name).toBe("PackageKeyRefusal");
    expect(error?.message).not.toContain(key.slice(4));
    expect(sent).toEqual([]);
  });

  it.each<[string, RegExp]>([
    ["UNLICENSED", /holds no license text\. Add a LICENSE/],
    ["SEE LICENSE IN EULA.txt", /"SEE LICENSE IN EULA\.txt".*holds no such file/],
    ["SEE LICENSE IN README.md", /"SEE LICENSE IN README\.md".*holds no such file/],
    ["SEE LICENSE IN readme.MD", /"SEE LICENSE IN readme\.MD".*holds no such file/],
    ["SEE LICENSE IN cinatra", /"SEE LICENSE IN cinatra".*holds no such file/],
    ["SEE LICENSE IN package.json", /cannot hold the license text/],
    ["   ", /license is missing/],
    ["\u00a0\u200b\ufeff", /license is missing/],
  ])("refuses the stated %j without a source folder", async (license, reason) => {
    const error = await publish(PKG, { license }).then(() => null, (cause: Error) => cause);
    expect(error?.message).toMatch(reason);
    expect(sent).toEqual([]);
  });

  it("takes the text of a stated license from a source folder without an entry", async () => {
    await writeSource({}, { "EULA.txt": "Lantern terms." });
    await publish(PKG, { license: "SEE LICENSE IN EULA.txt" });
    const got = await received();
    expect(got.license).toBe("SEE LICENSE IN EULA.txt");
    expect(await readFile(path.join(got.dir, "EULA.txt"), "utf8")).toBe("Lantern terms.");
  });

  it("asks the acknowledgement for a stated copyleft license", async () => {
    const first = await publish(PKG, { license: "GPL-3.0-only" }).then(() => null, (cause: Error & { code?: string }) => cause);
    expect(first?.code).toBe("LICENSE_ACKNOWLEDGEMENT_REQUIRED");
    expect(sent).toEqual([]);
    await publish(PKG, { license: "GPL-3.0-only", licenseAcknowledged: true });
    expect((await received()).license).toBe("GPL-3.0-only");
  });

  it.each(["SEE LICENSE IN README.md", "SEE LICENSE IN cinatra"])("does not count a generated file as the text of %j", async (license) => {
    await writeSource({ license });
    const error = await publish().then(() => null, (cause: Error) => cause);
    expect(error?.message).toMatch(/holds no such file/);
    expect(sent).toEqual([]);
  });

  it.each(["cinatra", "CINATRA"])("refuses a license text in the file %s, named like a folder of the package", async (file) => {
    const dir = await writeSource({});
    await rm(path.join(dir, "cinatra"), { recursive: true });
    await writeFile(path.join(dir, file), "Lantern terms.");
    const error = await publish(PKG, { license: `SEE LICENSE IN ${file}` }).then(() => null, (cause: Error & { code?: string }) => cause);
    expect([error?.code, error?.message]).toEqual(["LICENSE_DETECTION_REJECTED", expect.stringMatching(/Give the file another name/)]);
    expect(sent).toEqual([]);
  });

  it("keeps the manifest when the named file only lowercases to its name", async () => {
    await writeSource({}, { LICENSE: "SPDX-License-Identifier: MIT" });
    const error = await publish(PKG, { license: "SEE LICENSE IN pac\u212Aage.json" }).then(() => null, (cause: Error) => cause);
    expect(error?.message).toMatch(/holds no such file/);
    expect(sent).toEqual([]);
  });

  // The last name holds U+212A, the Kelvin sign, which lowercases to the letter k.
  it.each(["x:terms.txt", "x:package.json", "my terms.txt", "pac\u212Aage.json"])("refuses a license text in the file %s, which has no plain name", async (file) => {
    await writeSource({}, { [file]: "Lantern terms." });
    const error = await publish(PKG, { license: `SEE LICENSE IN ${file}` }).then(() => null, (cause: Error & { code?: string }) => cause);
    expect([error?.code, error?.message]).toEqual(["LICENSE_DETECTION_REJECTED", expect.stringMatching(/a file with a plain name/)]);
    expect(sent).toEqual([]);
  });

  it("takes the folder of the package's own vendor, not one of the same short name", async () => {
    const other = "@cinatra-ai/lantern-courier-agent";
    await writeSource({ license: "Apache-2.0" });
    await writeSource({ license: "MIT" }, {}, other);
    await publish(other);
    expect((await received()).license).toBe("MIT");
  });

  it("takes the license of a source folder that has no agent definition yet", async () => {
    const dir = await writeSource({ license: "MIT" });
    await rm(path.join(dir, "cinatra"), { recursive: true });
    await publish();
    expect((await received()).license).toBe("MIT");
  });

  it.each(["lantern-ns", path.join("lantern-ns", "lantern-courier-agent")])("refuses a source folder with a link at %s", async (part) => {
    await writeSource({ license: "MIT" });
    const at = path.join(state.sourceRoot, part);
    const elsewhere = path.join(work, "elsewhere");
    await rename(at, elsewhere);
    await symlink(elsewhere, at);
    await refused(/is a link/);
  });

  it("takes a source root that is reached through a link", async () => {
    await writeSource({ license: "MIT" });
    await rename(state.sourceRoot, path.join(work, "kept"));
    await symlink(path.join(work, "kept"), state.sourceRoot);
    await publish();
    expect((await received()).license).toBe("MIT");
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
    const dir = await writeSource({ license: "MIT" });
    await change(path.join(dir, "package.json"));
    await refused(/no package\.json with this package name/);
  });

  it("refuses a package.json larger than 1 MiB", async () => {
    await writeSource({ license: "MIT", description: "x".repeat(1_048_576) });
    await refused(/is larger than 1 MiB/);
  });
});
