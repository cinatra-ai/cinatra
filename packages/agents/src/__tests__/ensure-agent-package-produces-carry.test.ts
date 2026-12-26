/**
 * Regression (cinatra#1454, GAP 2): `ensureAgentPackageFromGitFile` must carry
 * the sibling package.json's `cinatra.produces` through the synthesized import
 * ZIP. The OAS compiler's sibling read (`readSiblingPackageJson`) FAIL-CLOSES a
 * declared EndNode artifact binding when `cinatra.produces` is absent/empty, so
 * dropping produces during the ZIP synthesis broke dev git-file import of EVERY
 * binding-bearing agent (the binding read produces=[] → "not declared in
 * cinatra.produces").
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/ensure-agent-package-produces-carry.test.ts
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const AGENT_JSON_PATH = "/agents/cinatra-ai/email-drafting-agent/cinatra/oas.json";

const OAS_CONTENT = JSON.stringify({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  name: "Email Drafting Agent",
  metadata: { cinatra: { packageName: "@cinatra-ai/email-drafting-agent" } },
});

// Canonical sibling package.json — carries a typed `cinatra.produces` entry
// (extension + objectTypeId, the shape a binding-bearing agent declares).
const PKG_CONTENT = JSON.stringify({
  name: "@cinatra-ai/email-drafting-agent",
  version: "0.1.4",
  description: "drafts emails",
  license: "Apache-2.0",
  cinatra: {
    type: "flow",
    agentDependencies: { "@cinatra-ai/email-artifacts": "^0.1.0" },
    produces: [{ extension: "@cinatra-ai/email-artifacts", objectTypeId: "@cinatra-ai/email:body" }],
  },
});

// A test sets another `license` entry of the package on this in-memory disk.
const declared = vi.hoisted(() => ({ license: "Apache-2.0" as unknown, files: new Map<string, Buffer>(), links: new Set<string>(), denied: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readdir = async (dir: string) =>
    [...declared.files.keys()].filter((p) => p.slice(0, p.lastIndexOf("/")) === dir).map((p) => p.slice(dir.length + 1));
  const lstat = async (p: string) => ({ isFile: () => !declared.links.has(p) });
  const readFile = async (p: string) => {
    if (p === declared.denied) throw Object.assign(new Error(`EACCES: ${p}`), { code: "EACCES" });
    return declared.files.get(p);
  };
  return { ...actual, promises: { ...actual.promises, readdir, lstat, readFile } };
});

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async (p: string) => {
    if (p === AGENT_JSON_PATH) return OAS_CONTENT;
    if (p.endsWith("/package.json")) return JSON.stringify({ ...JSON.parse(PKG_CONTENT), license: declared.license });
    if (declared.files.has(p)) return declared.files.get(p);
    const err = new Error("ENOENT") as Error & { code: string };
    err.code = "ENOENT";
    throw err;
  }),
}));

const { readAgentTemplateByPackageNameMock, setAgentTemplatePackageNameMock } = vi.hoisted(() => ({
  readAgentTemplateByPackageNameMock: vi.fn(),
  setAgentTemplatePackageNameMock: vi.fn(async () => {}),
}));
vi.mock("../store", () => ({
  readAgentTemplateByPackageName: readAgentTemplateByPackageNameMock,
  setAgentTemplatePackageName: setAgentTemplatePackageNameMock,
}));

const { importAgentTemplateCoreMock } = vi.hoisted(() => ({
  importAgentTemplateCoreMock: vi.fn(async (..._args: unknown[]) => ({ templateId: "tpl-email", upserted: true })),
}));
vi.mock("../import-agent-core", () => ({
  importAgentTemplateCore: importAgentTemplateCoreMock,
}));

vi.mock("../reserved-workspace-slugs", () => ({
  isReservedWorkspaceSlug: () => false,
}));

import { ensureAgentPackageFromGitFile } from "../ensure-agent-package";
import { readZipFiles } from "../zip-helpers";

describe("ensureAgentPackageFromGitFile — carries cinatra.produces through the import ZIP", () => {
  beforeEach(() => {
    importAgentTemplateCoreMock.mockClear();
    setAgentTemplatePackageNameMock.mockClear();
    readAgentTemplateByPackageNameMock.mockReset();
  });

  it("synthesized ZIP package.json carries cinatra.produces (verbatim, incl objectTypeId)", async () => {
    // No existing DB row → not a version-skip; the loader synthesizes + imports.
    readAgentTemplateByPackageNameMock.mockResolvedValue(undefined);

    const result = await ensureAgentPackageFromGitFile({ oasSourcePath: AGENT_JSON_PATH });
    expect(result.skipped).toBe(false);
    expect(importAgentTemplateCoreMock).toHaveBeenCalledTimes(1);

    const zipBase64 = importAgentTemplateCoreMock.mock.calls[0]![0] as string;
    const files = readZipFiles(Buffer.from(zipBase64, "base64"));
    const pkgInZip = JSON.parse(files.get("package.json")!) as {
      cinatra?: { produces?: Array<{ extension: string; objectTypeId?: string }>; agentDependencies?: Record<string, string>; type?: string };
    };

    // produces must survive verbatim — this is the byte the compiler's binding
    // parity check reads (absent ⇒ every binding fail-closes).
    expect(pkgInZip.cinatra?.produces).toEqual([
      { extension: "@cinatra-ai/email-artifacts", objectTypeId: "@cinatra-ai/email:body" },
    ]);
    // The already-carried contract fields are untouched.
    expect(pkgInZip.cinatra?.type).toBe("flow");
    expect(pkgInZip.cinatra?.agentDependencies).toEqual({ "@cinatra-ai/email-artifacts": "^0.1.0" });
  });

  // cinatra#6986: a list that is dropped here would reach the import as "no license entry".
  it("carries the license entry as declared, so that the import judges it", async () => {
    readAgentTemplateByPackageNameMock.mockResolvedValue(undefined);
    const carried: unknown[] = [];
    const entries = [["MIT"], { type: "MIT" }, 5, "MIT OR Apache-2.0"];
    for (const license of entries) {
      declared.license = license;
      importAgentTemplateCoreMock.mockClear();
      await ensureAgentPackageFromGitFile({ oasSourcePath: AGENT_JSON_PATH });
      const files = readZipFiles(Buffer.from(importAgentTemplateCoreMock.mock.calls[0]![0] as string, "base64"));
      carried.push((JSON.parse(files.get("package.json")!) as { license?: unknown }).license);
    }
    expect(carried).toEqual(entries);
  });

  it("carries the license file that the entry names byte for byte, and no link (cinatra#6986)", async () => {
    readAgentTemplateByPackageNameMock.mockResolvedValue(undefined);
    const root = AGENT_JSON_PATH.replace("/cinatra/oas.json", "");
    const terms = Buffer.from("\u00a9 M\u00fcller, alle Rechte", "latin1");
    declared.license = "SEE LICENSE IN EULA.txt";
    declared.files.set(`${root}/EULA.txt`, terms).set(`${root}/other.txt`, terms).set(`${root}/LICENSE`, Buffer.from("Linked"));
    declared.links.add(`${root}/LICENSE`);
    await ensureAgentPackageFromGitFile({ oasSourcePath: AGENT_JSON_PATH });
    const zip = Buffer.from(importAgentTemplateCoreMock.mock.calls[0]![0] as string, "base64");
    expect([...readZipFiles(zip).keys()].sort()).toEqual(["EULA.txt", "cinatra/oas.json", "manifest.json", "package.json"]);
    expect(zip.includes(terms)).toBe(true);
  });

  it("carries no license file of a subfolder, so that the import judges what a publish judges (cinatra#6986)", async () => {
    readAgentTemplateByPackageNameMock.mockResolvedValue(undefined);
    declared.license = "UNLICENSED";
    declared.files.clear();
    declared.files.set(AGENT_JSON_PATH.replace("oas.json", "LICENSE.txt"), Buffer.from("Terms"));
    await ensureAgentPackageFromGitFile({ oasSourcePath: AGENT_JSON_PATH });
    const zip = Buffer.from(importAgentTemplateCoreMock.mock.calls[0]![0] as string, "base64");
    expect([...readZipFiles(zip).keys()].sort()).toEqual(["cinatra/oas.json", "manifest.json", "package.json"]);
  });

  it("imports nothing when the license file cannot be read (cinatra#6986)", async () => {
    readAgentTemplateByPackageNameMock.mockResolvedValue(undefined);
    const file = AGENT_JSON_PATH.replace("cinatra/oas.json", "EULA.txt");
    declared.license = "SEE LICENSE IN EULA.txt";
    declared.files.set(file, Buffer.from("Terms"));
    declared.denied = file;
    await expect(ensureAgentPackageFromGitFile({ oasSourcePath: AGENT_JSON_PATH })).rejects.toThrow(
      "EULA.txt of the package cannot be read, so its license is not known. Correct the file or its permissions, then try again.",
    );
    expect(importAgentTemplateCoreMock).not.toHaveBeenCalled();
  });
});
