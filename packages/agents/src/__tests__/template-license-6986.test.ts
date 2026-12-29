import { promises as fs } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { x as extractTar } from "tar";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ sourceRoot: "", root: vi.fn() }));
vi.mock("../agent-runtime-mount", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-runtime-mount")>()),
  resolveDevExtensionSourceRoot: state.root,
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: vi.fn(() => ({ instanceNamespace: "lantern-ns" })) }));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: vi.fn(() => null) }));

import { publishAgentPackage } from "../verdaccio/client";
import { ownRegistryRecordRefusal } from "../mcp/agent-source-review-checks";

const PKG = "@lantern-ns/lantern-courier-agent";

/** Does the file system of the fixtures hold `license` and `LICENSE` as two files? */
const tellsCaseApart = (() => {
  const dir = mkdtempSync(path.join(tmpdir(), "lantern-case-"));
  writeFileSync(path.join(dir, "a"), "");
  const apart = !existsSync(path.join(dir, "A"));
  rmSync(dir, { recursive: true, force: true });
  return apart;
})();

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
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  registryUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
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
  work = await fs.realpath(await mkdtemp(path.join(tmpdir(), "lantern-template-license-")));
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

function publish(packageName: string | null = PKG, name = "Lantern courier agent", packageScope = "@lantern-ns", options?: Parameters<typeof publishAgentPackage>[2], description = "Carries lantern notes.") {
  const template = {
    id: "tpl-lantern", orgId: "org-lantern", name, description,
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
    options,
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
    const check = vi.fn(ownRegistryRecordRefusal);
    const result = await publish(undefined, undefined, undefined, { checkPackageDir: check });
    expect(check).toHaveBeenCalledTimes(1);
    expect(result.checkRefusal ?? null).toBeNull();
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

  /** The files that were opened, read or copied, by any of these roads. */
  function sourceReads() {
    const spies = (["open", "readFile", "copyFile", "cp"] as const).map((road) => vi.spyOn(fs, road));
    return () => spies.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])));
  }

  it.each([undefined, null, ""])("carries the license file without adding an entry when the entry is %j", async (license) => {
    const bytes = "SPDX-License-Identifier: MIT\n";
    await writeSource({ license }, { LICENSE: bytes });
    await publish();
    const { dir, manifest, listed } = await received();
    expect(manifest).not.toHaveProperty("license");
    expect(listed).not.toHaveProperty("license");
    expect(await readFile(path.join(dir, "LICENSE"), "utf8")).toBe(bytes);
  });

  it("carries a license file without a header when there is no entry", async () => {
    await writeSource({}, { "LICENSE.md": "Lantern terms." });
    await publish();
    expect(await readFile(path.join((await received()).dir, "LICENSE.md"), "utf8")).toBe("Lantern terms.");
  });

  it("publishes as before without an entry and without a license file", async () => {
    await writeSource({});
    await unchanged();
  });

  it("refuses two license files when there is no entry", async () => {
    await writeSource({}, { LICENSE: "Terms", COPYING: "Other terms" });
    await refused(/more than one license file/i);
  });

  it("refuses a copyleft header when there is no entry", async () => {
    await writeSource({}, { LICENSE: "SPDX-License-Identifier: GPL-3.0-only\n" });
    expect(await refused(/copyleft license of the license file/i)).not.toContain("GPL-3.0");
  });

  it.each([
    ["license.txt", ""],
    ...(tellsCaseApart ? [["license", ""]] : []),
    ["LICENSE", "\uFEFF"],
    ["License.md", "\uFEFF"],
  ])("refuses a copyleft header in %s behind the mark %j when there is no entry", async (name, mark) => {
    await writeSource({}, { [name]: `${mark}SPDX-License-Identifier: GPL-3.0-only\n` });
    await refused(/copyleft license of the license file/i);
  });

  it("carries a permissive text with its byte order mark as it is", async () => {
    const bytes = Buffer.from("\uFEFFSPDX-License-Identifier: MIT\n", "utf8");
    await writeSource({}, { "license.txt": bytes });
    await publish();
    expect(await readFile(path.join((await received()).dir, "license.txt"))).toEqual(bytes);
  });

  it.each([[{ license: "MIT" }], [{}]])("refuses when the source folder is exchanged between the manifest and the license file (%j)", async (manifest) => {
    const dir = await writeSource(manifest, { LICENSE: "Terms of the first" });
    const open = fs.open.bind(fs);
    let exchanged = false;
    vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (!exchanged && String(args[0]) === path.join(dir, "LICENSE")) {
        exchanged = true;
        await fs.rename(dir, `${dir}-first`);
        await writeSource(manifest, { LICENSE: "Terms of the second" });
      }
      return open(...args);
    });
    await refused(/folder of this package changed/i);
  });

  // red-first-pin: ignores another package with the same slug
  it("ignores another package with the same slug", async () => {
    await writeSource({ name: "@other/lantern-courier-agent", license: "MIT" }, { LICENSE: "Other" });
    await unchanged();
  });

  // red-first-pin: carries nothing when the package is published under another name than the source's
  it("carries nothing when the package is published under another name than the source's", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    await unchanged(PKG, "Lantern courier", "@lantern-ns/lantern-courier");
  });

  // red-first-pin: carries nothing under another publish scope with the same slug
  it("carries nothing under another publish scope with the same slug", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    await unchanged(PKG, undefined, "@other-ns/lantern-courier-agent", "@other-ns");
  });

  // red-first-pin: carries nothing when the template's package name differs from the published one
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
    const opens = vi.spyOn(fs, "open");
    expect(await publish()).toMatchObject({ published: false, alreadyPublished: true });
    expect(state.root).not.toHaveBeenCalled();
    for (const spy of [reads, stats, opens]) {
      expect(spy.mock.calls.some((call) => String(call[0]).startsWith(state.sourceRoot))).toBe(false);
    }
    expect(sent).toEqual([]);
  });

  it.each(["license", "License", "LICENSE.md", "license.txt", "COPYING"])("carries the declared entry and the one license file %s byte for byte", async (name) => {
    const bytes = Buffer.from("\uFEFFL\u00e9\t\n\u000b\f\r\u4e2d", "utf8");
    await writeSource({ license: "MIT" }, { [name]: bytes, "TERMS.txt": "Other", ".spdx": "MIT" });
    const dir = await carried("MIT");
    expect(await readFile(path.join(dir, name))).toEqual(bytes);
    expect((await fs.readdir(dir)).sort()).toEqual([name, "README.md", "cinatra", "package.json"].sort());
  });

  const pairs = [["LICENSE", "LICENSE.md"], ["COPYING", "license.txt"], ...(tellsCaseApart ? [["LICENSE", "license"]] : [])];
  it.each(pairs)("refuses the two license files %s and %s by name", async (one, two) => {
    await writeSource({ license: "MIT" }, { [one]: "Terms", [two]: "Other terms" });
    const message = await refused(/more than one license file/i);
    expect(message).toContain(one);
    expect(message).toContain(two);
  });

  it("carries the text that SEE LICENSE IN names under a usual name", async () => {
    const license = "SEE LICENSE IN LICENSE.md";
    await writeSource({ license }, { "LICENSE.md": "Lantern terms." });
    expect(await readFile(path.join(await carried(license), "LICENSE.md"), "utf8")).toBe("Lantern terms.");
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

  it("refuses to count the generated README as license text", async () => {
    await writeSource({ license: "SEE LICENSE IN README.md" });
    expect(await refused(/license text.*missing/i)).not.toContain("README.md");
  });

  it.each(["TERMS.txt", "package-lock.json", "@terms.txt", "README.md"])("refuses SEE LICENSE IN %s, a name that is not carried, without opening it", async (named) => {
    const dir = await writeSource({ license: `SEE LICENSE IN ${named}` }, { [named]: "Lantern terms.", LICENSE: "Other" });
    const reads = sourceReads();
    expect(await refused(/license text.*missing/i)).not.toContain(named);
    expect(reads()).not.toContain(path.join(dir, named));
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

  /** Counts the bytes read from `file` through any handle that opens it, by `read` or `readFile`. */
  function countReads(file: string, size?: number) {
    const real = fs.open.bind(fs);
    const count = { bytes: 0 };
    vi.spyOn(fs, "open").mockImplementation((async (target: string, flags?: never) => {
      const handle = await real(target, flags);
      if (target !== file) return handle;
      const stat = handle.stat.bind(handle);
      const read = handle.read.bind(handle) as (...args: unknown[]) => Promise<{ bytesRead: number }>;
      const all = handle.readFile.bind(handle) as (...args: unknown[]) => Promise<Buffer>;
      vi.spyOn(handle, "stat").mockImplementation((async () => {
        const info = await stat();
        if (size !== undefined) info.size = size;
        return info;
      }) as never);
      vi.spyOn(handle, "read").mockImplementation((async (...args: unknown[]) => {
        const result = await read(...args);
        count.bytes += result.bytesRead;
        return result;
      }) as never);
      vi.spyOn(handle, "readFile").mockImplementation((async (...args: unknown[]) => {
        const bytes = await all(...args);
        count.bytes += bytes.length;
        return bytes;
      }) as never);
      return handle;
    }) as never);
    return count;
  }

  it("refuses an oversized license file without reading it", async () => {
    const dir = await writeSource({ license: "MIT" }, { LICENSE: "x".repeat(1_048_577) });
    const count = countReads(path.join(dir, "LICENSE"));
    await refused(/LICENSE is too large/);
    expect(count.bytes).toBe(0);
  });

  it("refuses an oversized source manifest without reading it", async () => {
    const dir = await writeSource({ license: "MIT", padding: " ".repeat(1_048_576) });
    const count = countReads(path.join(dir, "package.json"));
    await refused(/package\.json.*too large/);
    expect(count.bytes).toBe(0);
  });

  /** Runs `change` after the check of the source file, on its open handle. */
  function afterTheCheck(file: string, change: () => Promise<void>) {
    const real = fs.open.bind(fs);
    const opened: string[] = [];
    vi.spyOn(fs, "open").mockImplementation((async (target: string, flags?: never) => {
      opened.push(String(target));
      const handle = await real(target, flags);
      if (target !== file) return handle;
      const stat = handle.stat.bind(handle);
      vi.spyOn(handle, "stat").mockImplementation((async () => {
        const info = await stat();
        await change();
        return info;
      }) as never);
      return handle;
    }) as never);
    return opened;
  }

  it("packs the bytes of the file it checked, also when the path is replaced afterwards", async () => {
    const dir = await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    const source = path.join(dir, "LICENSE");
    const other = path.join(work, "other.txt");
    await writeFile(other, "Another file");
    const opened = afterTheCheck(source, async () => {
      await fs.unlink(source);
      await fs.symlink(other, source);
    });
    expect(await readFile(path.join(await carried("MIT"), "LICENSE"), "utf8")).toBe("Terms");
    expect(opened.filter((file) => file === source)).toHaveLength(1);
  });

  it("reads at most one byte over the limit of a file that is larger than its check said", async () => {
    const dir = await writeSource({ license: "MIT" }, { LICENSE: "x".repeat(4 * 1_048_576) });
    const count = countReads(path.join(dir, "LICENSE"), 5);
    await refused(/LICENSE is too large/);
    expect(count.bytes).toBe(1_048_577);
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

  const key = "AKIA" + "QZ7LANTERN2COURI";

  it("refuses a credential in another field of the author's package.json without echoing it", async () => {
    await writeSource({ license: "MIT", publishing: { token: key } }, { LICENSE: "Terms" });
    expect(await refused(/package\.json:\d+.*credential/)).not.toMatch(/AKIA|QZ7|LANTERN|COURI/);
  });

  it("refuses a credential that only the manifest to be sent holds, without echoing it", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    const error = await publish(undefined, undefined, undefined, undefined, `Notes ${key}`).catch((cause: Error) => cause);
    expect(sent).toEqual([]);
    expect((error as Error).message).toMatch(/package\.json:\d+.*credential/);
    expect((error as Error).message).not.toMatch(/AKIA|QZ7|LANTERN|COURI/);
  });

  it.each([
    ["UTF-16 with its byte order mark", Buffer.from("\uFEFF\u4e2d\u6587", "utf16le")],
    ["bytes that are no UTF-8", Buffer.from([0x4c, 0xe9, 0x20])],
  ])("refuses a license text of %s", async (_case, bytes) => {
    await writeSource({ license: "MIT" }, { LICENSE: bytes });
    await refused(/LICENSE is not a text file/);
  });

  it("refuses a source package.json of bytes that are no UTF-8", async () => {
    const dir = await writeSource({});
    await writeFile(path.join(dir, "package.json"), Buffer.concat([Buffer.from(`{"name":"${PKG}","license":"MIT","author":"`), Buffer.from([0xe9]), Buffer.from('"}')]));
    await refused(/package\.json.*cannot be read/);
  });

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

  it("refuses an unreadable license file", async () => {
    const dir = await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    const source = path.join(dir, "LICENSE");
    const real = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(((file: string, flags?: never) =>
      file === source ? Promise.reject(new Error("EACCES")) : real(file, flags)) as never);
    expect(await refused(/cannot be read/)).toBe("The license file of this package cannot be read. Correct the file or its permissions, then try again.");
  });

  it("refuses a link as a license file", async () => {
    const dir = await writeSource({ license: "MIT" });
    const outside = path.join(work, "outside.txt");
    await writeFile(outside, "Outside");
    await fs.symlink(outside, path.join(dir, "LICENSE"));
    expect(await refused(/not a regular file/)).toBe("LICENSE is not a regular file.");
  });

  it("refuses a pipe as a license file", async () => {
    const dir = await writeSource({ license: "MIT" });
    execFileSync("mkfifo", [path.join(dir, "LICENSE")]);
    expect(await refused(/not a regular file/)).toBe("LICENSE is not a regular file.");
  }, 15_000);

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

  it.each(["slug", "vendor"])("refuses a source folder whose %s directory is a link", async (level) => {
    const dir = await writeSource({ license: "MIT" }, { LICENSE: "Terms from elsewhere" });
    const linked = level === "slug" ? dir : path.dirname(dir);
    const outside = path.join(work, "outside");
    await fs.rename(linked, outside);
    await fs.symlink(outside, linked);
    expect(await refused(/link/i)).toBe("The source folder of this package is reached through a link. Put the files in the folder itself, then try again.");
  });

  it("accepts a source root that is itself reached through a link", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    const root = path.join(work, "linked-root");
    await fs.symlink(state.sourceRoot, root);
    state.sourceRoot = root;
    await carried("MIT");
  });

  it("refuses when a listed license file is gone when it is opened", async () => {
    const dir = await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    const source = path.join(dir, "LICENSE");
    const real = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation((async (file: string, flags?: never) => {
      if (file === source) await fs.unlink(source);
      return real(file, flags);
    }) as never);
    expect(await refused(/cannot be read/)).toBe("The license file of this package cannot be read. Correct the file or its permissions, then try again.");
  });

  it("takes every file from one source, also when the linked source root is exchanged between two reads", async () => {
    await writeSource({ license: "MIT" }, { LICENSE: "Terms of the first source" });
    const first = state.sourceRoot;
    state.sourceRoot = path.join(work, "second");
    await writeSource({ license: "MIT" }, { LICENSE: "Terms of the second source" });
    const second = state.sourceRoot;
    const root = path.join(work, "linked-root");
    await fs.symlink(first, root);
    state.sourceRoot = root;
    const real = fs.open.bind(fs);
    let exchanged = false;
    vi.spyOn(fs, "open").mockImplementation((async (target: string, flags?: never) => {
      if (!exchanged && String(target).endsWith(`${path.sep}LICENSE`)) {
        exchanged = true;
        await fs.unlink(root);
        await fs.symlink(second, root);
      }
      return real(target, flags);
    }) as never);
    expect(await readFile(path.join(await carried("MIT"), "LICENSE"), "utf8")).toBe("Terms of the first source");
    expect(exchanged).toBe(true);
  });

  /** While `file` is opened, its folder is exchanged for a link to one outside, and put back when `restore`. */
  async function exchangeAtOpen(dir: string, file: string, restore: boolean) {
    const outside = path.join(work, "outside");
    await mkdir(path.join(outside), { recursive: true });
    await writeFile(path.join(outside, path.basename(file)), "Terms from elsewhere");
    const aside = path.join(work, "aside");
    const real = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation((async (target: string, flags?: never) => {
      if (target !== file) return real(target, flags);
      await fs.rename(dir, aside);
      await fs.symlink(outside, dir);
      const handle = await real(target, flags);
      if (restore) {
        await fs.unlink(dir);
        await fs.rename(aside, dir);
      }
      return handle;
    }) as never);
  }

  it.each([false, true])("refuses a folder exchanged for a link while a file is opened (put back: %s)", async (restore) => {
    const dir = await writeSource({ license: "MIT" }, { LICENSE: "Terms" });
    await exchangeAtOpen(dir, path.join(dir, "LICENSE"), restore);
    await refused(/reached through a link|changed while it was read/);
  });

  it("does not repeat a named file with a credential-like name", async () => {
    const name = key + ".txt";
    await writeSource({ license: `SEE LICENSE IN ${name}` }, { [name]: "Terms" });
    expect(await refused(/license text.*missing/i)).not.toContain(key);
  });
});
