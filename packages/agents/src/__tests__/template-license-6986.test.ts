import { promises as fs } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { x as extractTar } from "tar";
import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ sourceRoot: "", root: vi.fn() }));
vi.mock("../agent-runtime-mount", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-runtime-mount")>()),
  resolveDevExtensionSourceRoot: state.root,
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: vi.fn(() => ({ instanceNamespace: "lantern-ns" })) }));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: vi.fn(() => null) }));

import { publishAgentPackage } from "../verdaccio/client";

const PKG = "@lantern-ns/lantern-courier-agent";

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
  state.root.mockReset().mockImplementation(() => state.sourceRoot);
  work = await mkdtemp(path.join(tmpdir(), "lantern-template-license-"));
  state.sourceRoot = path.join(work, "extensions");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(work, { recursive: true, force: true });
});

async function writeSource(manifest: Record<string, unknown>, files: Record<string, string | Uint8Array> = {}) {
  const dir = path.join(state.sourceRoot, "lantern-ns", "lantern-courier-agent");
  await mkdir(path.join(dir, "cinatra"), { recursive: true });
  await writeFile(path.join(dir, "cinatra", "oas.json"), "{}");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: PKG, version: "0.9.0", ...manifest }));
  for (const [name, bytes] of Object.entries(files)) await writeFile(path.join(dir, name), bytes);
  return dir;
}

function publish(packageName: string | null = PKG, name = "Lantern courier agent", packageScope = "@lantern-ns") {
  const template = {
    id: "tpl-lantern", orgId: "org-lantern", name, description: "Carries lantern notes.",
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
    { registryUrl, uiUrl: registryUrl, token: "fixture-token", packageScope } as never,
  );
}

/** Unpacks the one package the registry received. */
async function received(): Promise<{ dir: string; manifest: { name?: string; license?: unknown }; listed: { license?: unknown } }> {
  expect(sent).toHaveLength(1);
  const tarball = Buffer.from(Object.values(sent[0]._attachments)[0].data, "base64");
  const file = path.join(work, "received.tgz");
  await writeFile(file, tarball);
  await extractTar({ file, cwd: work });
  const dir = path.join(work, "package");
  return { dir, manifest: JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")), listed: sent[0].versions["1.2.0"] };
}

describe("cinatra#6986: the license of a package built from a stored template", () => {
  async function carried(license: unknown) {
    await publish();
    const { dir, manifest, listed } = await received();
    expect(manifest.name).toBe(PKG);
    expect(manifest.license).toEqual(license);
    expect(listed.license).toEqual(license);
    return dir;
  }

  async function unchanged(packageName?: string | null, templateName?: string, publishedName = PKG, packageScope?: string) {
    await publish(packageName, templateName, packageScope);
    const { dir, manifest, listed } = await received();
    expect(manifest.name).toBe(publishedName);
    expect(manifest).not.toHaveProperty("license");
    expect(listed).not.toHaveProperty("license");
    expect((await fs.readdir(dir)).sort()).toEqual(["README.md", "cinatra", "package.json"]);
  }

  async function refused(reason: RegExp) {
    const error = await publish().catch((cause: Error) => cause);
    expect(sent).toEqual([]);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(reason);
    return message;
  }

  // red-first-pin: publishes as before without a source folder
  it("publishes as before without a source folder", async () => {
    await unchanged();
  });

  // red-first-pin: skips source lookup without a template package name
  it("skips source lookup without a template package name", async () => {
    await unchanged(null);
    expect(state.root).not.toHaveBeenCalled();
  });

  // red-first-pin: publishes as before without a source manifest
  it("publishes as before without a source manifest", async () => {
    const dir = await writeSource({}, { LICENSE: "Terms" });
    await fs.unlink(path.join(dir, "package.json"));
    await unchanged();
  });

  // red-first-pin: ignores an SPDX header when the entry is undefined
  // red-first-pin: ignores an SPDX header when the entry is null
  // red-first-pin: ignores an SPDX header when the entry is ""
  it.each([undefined, null, ""])("ignores an SPDX header when the entry is %j", async (license) => {
    const dir = await writeSource({ license }, { LICENSE: "SPDX-License-Identifier: MIT\n" });
    const reads = vi.spyOn(fs, "readFile");
    await unchanged();
    expect(reads.mock.calls.map(([file]) => file)).not.toContain(path.join(dir, "LICENSE"));
  });

  // red-first-pin: ignores another package with the same slug
  it("ignores another package with the same slug", async () => {
    await writeSource({ name: "@other/lantern-courier-agent", license: "MIT" }, { LICENSE: "Other" });
    await unchanged();
  });

  it("carries nothing when the package is published under another name than the source's", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    await unchanged(PKG, "Lantern courier", "@lantern-ns/lantern-courier");
  });

  it("carries nothing under another publish scope with the same slug", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    await unchanged(PKG, undefined, "@other-ns/lantern-courier-agent", "@other-ns");
  });

  it("carries nothing when the template's package name differs from the published one", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    await unchanged("@other-ns/lantern-courier-agent");
  });

  // red-first-pin: answers an existing version before looking at an invalid source
  it("answers an existing version before looking at an invalid source", async () => {
    held = ["1.2.0"];
    await writeSource({}, { "package.json": "{" });
    const reads = vi.spyOn(fs, "readFile");
    const stats = vi.spyOn(fs, "stat");
    const lstats = vi.spyOn(fs, "lstat");
    expect(await publish()).toMatchObject({ published: false, alreadyPublished: true });
    expect(state.root).not.toHaveBeenCalled();
    for (const spy of [reads, stats, lstats]) {
      expect(spy.mock.calls.some((call) => String(call[0]).startsWith(state.sourceRoot))).toBe(false);
    }
    expect(sent).toEqual([]);
  });

  it("carries the declared entry and license files byte for byte", async () => {
    const license = "SEE LICENSE IN TERMS.txt";
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x4c, 0xe9, 9, 10, 11, 12, 13, 0xff]);
    await writeSource({ license }, { "TERMS.txt": bytes, "LICENSE.md": "Terms\r\n", ".spdx": "MIT", "notes.txt": "Other" });
    const dir = await carried(license);
    expect(await readFile(path.join(dir, "TERMS.txt"))).toEqual(bytes);
    expect(await readFile(path.join(dir, "LICENSE.md"))).toEqual(Buffer.from("Terms\r\n"));
    expect(await readFile(path.join(dir, ".spdx"), "utf8")).toBe("MIT");
    expect(await fs.readdir(dir)).not.toContain("notes.txt");
  });

  it("preserves an unknown license name verbatim", async () => {
    const license = " Lantern Commercial License 2 ";
    await writeSource({ license });
    await carried(license);
  });

  it("preserves the legacy license object in both manifests", async () => {
    const license = { type: "MIT", url: "https://lantern.test/terms" };
    await writeSource({ license });
    await carried(license);
  });

  it("keeps the source README when it is the license text", async () => {
    const license = "SEE LICENSE IN README.md";
    await writeSource({ license }, { "README.md": "Lantern terms." });
    expect(await readFile(path.join(await carried(license), "README.md"), "utf8")).toBe("Lantern terms.");
  });

  it("refuses to count the generated README as license text", async () => {
    await writeSource({ license: "SEE LICENSE IN README.md" });
    expect(await refused(/license text.*missing/i)).not.toContain("README.md");
  });

  it("refuses missing named terms without quoting the filename", async () => {
    await writeSource({ license: "SEE LICENSE IN TERMS.txt" }, { LICENSE: "Other" });
    expect(await refused(/license text.*missing/i)).not.toContain("TERMS.txt");
  });

  it("refuses UNLICENSED without license text", async () => {
    await writeSource({ license: "UNLICENSED" });
    await refused(/license text.*missing/i);
  });

  it("refuses a license array", async () => {
    await writeSource({ license: ["MIT"] });
    await refused(/does not name one license/);
  });

  it("refuses a license over 255 bytes", async () => {
    await writeSource({ license: "é".repeat(128) });
    await refused(/longer than 255 bytes/);
  });

  it("refuses a copyleft license without quoting it", async () => {
    await writeSource({ license: "GPL-3.0-only" });
    expect(await refused(/copyleft/i)).not.toContain("GPL-3.0");
  });

  it("refuses an expression requiring copyleft", async () => {
    await writeSource({ license: "GPL-3.0-or-later AND MIT" });
    expect(await refused(/copyleft/i)).not.toContain("GPL-3.0");
  });

  it("carries an expression offering a permissive choice", async () => {
    const license = "MIT OR GPL-3.0-only";
    await writeSource({ license });
    await carried(license);
  });

  it("checks the oversized second file before reading either license file", async () => {
    const dir = await writeSource({ license: "SEE LICENSE IN TERMS.txt" }, { LICENSE: "Small", "TERMS.txt": "x".repeat(1_048_577) });
    const reads = vi.spyOn(fs, "readFile");
    await refused(/license file named in package\.json is too large/);
    expect(reads.mock.calls.map(([file]) => file).filter((file) => String(file).startsWith(dir))).toEqual([path.join(dir, "package.json")]);
  });

  it("refuses an oversized source manifest before reading it", async () => {
    const dir = await writeSource({ license: "MIT", padding: " ".repeat(1_048_576) });
    const reads = vi.spyOn(fs, "readFile");
    await refused(/package\.json.*too large/);
    expect(reads.mock.calls.map(([file]) => file)).not.toContain(path.join(dir, "package.json"));
  });

  it("refuses a generated manifest that exceeds the scan limit", async () => {
    await writeSource({ license: { type: "MIT", url: "x".repeat(1_048_400) } });
    await refused(/package\.json.*too large/);
  });

  it("refuses control bytes in an extensionless license beside MIT", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: Buffer.from([65, 27, 66]) });
    await refused(/LICENSE.*not a text file/);
  });

  it("refuses DEL in an extensionless license", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: Buffer.from([65, 127]) });
    await refused(/LICENSE.*not a text file/);
  });

  it("refuses a binary extension even on plain text", async () => {
    await writeSource({ license: "SEE LICENSE IN TERMS.PDF" }, { "TERMS.PDF": "Terms" });
    await refused(/license file named in package\.json is not a text file/);
  });

  const key = "AKIA" + "QZ7LANTERN2COURI";

  it("refuses a credential in LICENSE without echoing it", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms\n" + key });
    expect(await refused(/LICENSE:2.*credential/)).not.toMatch(/AKIA|QZ7|LANTERN|COURI/);
  });

  it("scans a GPL-prefixed license file before refusing copyleft", async () => {
    await writeSource({ license: "GPL-3.0-only" }, { LICENSE: "GPL-3.0-only\n" + key });
    expect(await refused(/LICENSE:2.*credential/)).not.toMatch(/GPL|AKIA|QZ7|LANTERN|COURI/);
  });

  it("refuses a credential in a legacy license URL without echoing it", async () => {
    const jwt = ["eyJ" + "hbGciOiJIUzI1NiJ9", "eyJ" + "zdWIiOiJsYW50ZXJuIn0", "bGFudGVybi1zaWduZWQ"].join(".");
    await writeSource({ license: { type: "MIT", url: "https://lantern.test/?token=" + jwt } });
    expect(await refused(/package\.json:\d+.*credential/)).not.toMatch(/eyJ|hbGci|zdWI|bGFud/);
  });

  it("refuses a package.json that is a link to a file outside the folder", async () => {
    const file = path.join(await writeSource({}), "package.json");
    const outside = path.join(work, "outside.json");
    await writeFile(outside, JSON.stringify({ name: PKG, license: "MIT" }));
    await fs.unlink(file);
    await fs.symlink(outside, file);
    expect(await refused(/not a regular file/)).toBe("package.json is not a regular file.");
  });

  it("refuses malformed source JSON without exposing its contents", async () => {
    await writeSource({}, { "package.json": "{private-marker" });
    expect(await refused(/package\.json.*cannot be read/)).not.toContain("private-marker");
  });

  it("refuses an unreadable license file without saying that package.json names it", async () => {
    const dir = await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    const source = path.join(dir, "LICENSE");
    const read = fs.readFile.bind(fs);
    vi.spyOn(fs, "readFile").mockImplementation(((file: string, options?: never) =>
      file === source ? Promise.reject(new Error("EACCES")) : read(file, options)) as never);
    expect(await refused(/cannot be read/)).toBe("The license file of this package cannot be read. Correct the file or its permissions, then try again.");
  });

  it("refuses when a staged file cannot be read for the scan", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    const read = fs.readFile.bind(fs);
    let failed = false;
    vi.spyOn(fs, "readFile").mockImplementation(((file: string, options?: never) => {
      if (!failed && String(file).includes("cinatra-agent-publish-") && String(file).endsWith("LICENSE")) {
        failed = true;
        return Promise.reject(new Error("EIO"));
      }
      return read(file, options);
    }) as never);
    await refused(/LICENSE could not be scanned/);
  });

  it("refuses a pipe as package.json at once", async () => {
    const file = path.join(await writeSource({}), "package.json");
    await fs.unlink(file);
    execFileSync("mkfifo", [file]);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still waiting"), 4000); });
    const answer = await Promise.race([publish().then(() => "published", (error: Error) => error.message), late]);
    clearTimeout(timer);
    try {
      // Releases a reader that waits on the pipe; with no reader the open fails.
      closeSync(openSync(file, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {}
    expect(answer).toBe("package.json is not a regular file.");
    expect(sent).toEqual([]);
  }, 15_000);

  it("does not name an oversized license file with a credential-like name", async () => {
    const name = key + ".txt";
    await writeSource({ license: `SEE LICENSE IN ${name}` }, { [name]: "x".repeat(1_048_577) });
    expect(await refused(/license file named in package\.json is too large/)).not.toContain(key);
  });
});
