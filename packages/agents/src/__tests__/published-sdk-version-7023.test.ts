// cinatra#7023: a package the app publishes states the SDK versions it works
// with. The text its author wrote is kept; a package without one gets `^` and
// the major version of the host's SDK. An artifact package never carries one.
//
// These cases execute the publishers: the registry read says the version is new,
// the registry write is captured, and the manifest is read both from the
// packument and from the package.json inside the tarball.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { x as tarExtract } from "tar";
import { SDK_EXTENSIONS_ABI_VERSION, isSdkAbiRangeSatisfied } from "@cinatra-ai/sdk-extensions/register";

vi.mock("pacote", () => {
  const notFound = async () => {
    throw Object.assign(new Error("not found"), { code: "E404", statusCode: 404 });
  };
  return { packument: vi.fn(notFound), tarball: vi.fn(notFound), extract: vi.fn(notFound) };
});
vi.mock("../oas-compiler", () => ({ compileOasAgentJson: vi.fn(async () => ({ ok: true, value: {} })) }));

import { publishAgentPackage, publishAgentPackageFromGitDir, publishExtensionPackageFromDir } from "../verdaccio/client";
import { parseAgentPackageManifest } from "../verdaccio/package-contract";
import { buildAgentPackageFiles, type BuildAgentPackageInput } from "../verdaccio/package-files";

// A publish from a template looks for the package's source folder under the instance's own name.
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: vi.fn(() => ({ instanceNamespace: "cinatra-fixtures" })) }));
vi.mock("@/lib/dev-extensions", () => ({ readEffectivePublishScopeOverride: vi.fn(() => null) }));

const VERSION = "0.1.0";
const HOST_MAJOR = `^${SDK_EXTENSIONS_ABI_VERSION.split(".")[0]}`;
const CONFIG = { registryUrl: "http://registry.test/", packageScope: "@cinatra-fixtures", token: null, uiUrl: null } as unknown as Parameters<typeof publishAgentPackage>[1];

let root: string;
let bodies: Record<string, unknown>[];
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "publish-sdk-7023-"));
  bodies = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: URL | string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(root, { recursive: true, force: true });
});

type Kind = "agent" | "skill" | "artifact";

/** Publishes a made-up package folder and gives the two `cinatra` blocks it sent. */
async function publish(kind: Kind, statement: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  const dir = path.join(root, "package-folder");
  await fs.mkdir(path.join(dir, "cinatra"), { recursive: true });
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({
    name: `@cinatra-fixtures/made-up-${kind}`, version: VERSION, license: "Apache-2.0",
    cinatra: { apiVersion: "cinatra.ai/v1", kind, ...statement },
  }));
  if (kind === "agent") {
    await fs.writeFile(path.join(dir, "cinatra", "oas.json"), JSON.stringify({ component_type: "Flow", name: "Made up" }));
    await publishAgentPackageFromGitDir({ agentDir: dir }, CONFIG);
  } else {
    await publishExtensionPackageFromDir({ packageDir: dir, kind }, CONFIG);
  }
  return sent();
}

async function sent(): Promise<Record<string, unknown>[]> {
  expect(bodies).toHaveLength(1);
  const body = bodies[0] as { versions: Record<string, { cinatra: Record<string, unknown> }>; _attachments: Record<string, { data: string }> };
  const tgz = path.join(root, "sent.tgz");
  await fs.writeFile(tgz, Buffer.from(Object.values(body._attachments)[0].data, "base64"));
  await tarExtract({ file: tgz, cwd: root });
  const tarball = JSON.parse(await fs.readFile(path.join(root, "package", "package.json"), "utf8")) as { cinatra: Record<string, unknown> };
  return [body.versions[VERSION].cinatra, tarball.cinatra];
}

describe.each(["agent", "skill"] as const)("a published %s folder", (kind) => {
  it.each([
    ["none", {}],
    ["null", { sdkAbiRange: null }],
    ["an empty text", { sdkAbiRange: "" }],
    ["blanks", { sdkAbiRange: "  " }],
    ["a number", { sdkAbiRange: 2 }],
  ])("states the host's major version when the author gave %s", async (_name, statement) => {
    for (const block of await publish(kind, statement)) expect(block.sdkAbiRange).toBe(HOST_MAJOR);
  });

  // red-first-pin: a published skill folder keeps the author's >=2.4
  // red-first-pin: a published skill folder keeps the author's ~2.1
  // red-first-pin: a published skill folder keeps the author's *
  it.each([">=2.4", "~2.1", "*"])("keeps the author's %s", async (range) => {
    for (const block of await publish(kind, { sdkAbiRange: range })) expect(block.sdkAbiRange).toBe(range);
  });
});

// red-first-pin: a published artifact folder gets no statement
it("a published artifact folder gets no statement", async () => {
  for (const block of await publish("artifact", {})) expect(block).not.toHaveProperty("sdkAbiRange");
});

const FROM_TEMPLATE = {
  template: {
    id: "tpl-test", orgId: "org-1", name: "Made up", description: "", sourceNl: "", taskSpec: "", type: "leaf", status: "draft",
    packageName: "@cinatra-fixtures/made-up", packageVersion: null, inputSchema: {}, outputSchema: null, approvalPolicy: { steps: [] },
    hitlScreens: [], compiledPlan: [], executionProvider: "wayflow", triggerMode: "manual", gatedSteps: [], ownerLevel: "organization",
    ownerId: "org-1", agentDependencies: null, origin: null, createdAt: new Date(), updatedAt: new Date(),
  },
  version: { id: "ver-test", templateId: "tpl-test", versionNumber: 1, contentHash: "abc", snapshot: {}, createdAt: new Date() },
  semver: VERSION, title: "Made up", riskLevel: "low", toolAccess: [], hasApprovalGates: false,
} as unknown as BuildAgentPackageInput;

describe("an agent published from its template", () => {
  it("states the host's major version, which this host satisfies", async () => {
    await publishAgentPackage(FROM_TEMPLATE, CONFIG);
    for (const block of await sent()) expect(block.sdkAbiRange).toBe(HOST_MAJOR);
    expect(isSdkAbiRangeSatisfied(SDK_EXTENSIONS_ABI_VERSION, HOST_MAJOR)).toBe(true);
  });

  it("reads back with its statement; one that is no text reads as absent and refuses nothing", () => {
    const { manifest } = buildAgentPackageFiles(FROM_TEMPLATE, CONFIG as never);
    const read = (sdkAbiRange: unknown) => parseAgentPackageManifest({ ...manifest, cinatra: { ...manifest.cinatra, sdkAbiRange } }).cinatra.sdkAbiRange;
    expect([read(">=2.4"), read(undefined), read(2), read(null)]).toEqual([">=2.4", undefined, undefined, undefined]);
  });
});
