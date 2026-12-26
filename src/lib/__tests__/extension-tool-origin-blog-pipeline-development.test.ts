/**
 * THE BLOG PIPELINE'S EMBEDDED CHILD STEPS ON A DEVELOPMENT INSTALLATION (cinatra#3033).
 *
 * The real pair, read from the pinned tree: the pipeline's flow embeds the draft
 * writer's and the image generator's own `read_brand_voice` steps. Since the
 * children's flow-only commits (blog-draft-writer-agent#56,
 * blog-image-generator-agent#9) those steps read the picked brand voice through
 * the host's own content read and ask for no tool of their child: a call that
 * names the retired `brand_voice_text` tool from such a step is refused, because
 * the child's own step names no extension tool. Since blog-pipeline-agent 0.2.8
 * the pipeline ships no tool of its own, so none of its steps names an
 * extension tool. On a development installation there is no install row, so the origin
 * resolver reads both sides by name and version: the version each child's
 * generated record carries, under the range the pipeline's generated record
 * declares for it. Nothing here is a fixture: the versions, ranges and source
 * directories come from the generated manifest, and the flow and package
 * manifests are the pinned packs' own files.
 *
 * The extension tree is not committed. Without it the case is skipped, unless
 * CINATRA_REQUIRE_EXTENSIONS=1 is set where the pinned sync ran.
 *
 *   pnpm vitest run src/lib/__tests__/extension-tool-origin-blog-pipeline-development.test.ts
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { satisfiesConstraint } from "@/lib/extension-tool-install-binding";

import { STATIC_EXTENSION_MANIFEST } from "@/lib/generated/extensions.server";

import { resolveExtensionToolOrigin, type ExtensionToolOriginDeps } from "../extension-tool-origin";

/** Every ApiNode of a flow document, the inlined subflows' too. */
function apiNodesOf(doc: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  const walk = (x: unknown): void => {
    if (x === null || typeof x !== "object" || seen.has(x)) return;
    seen.add(x);
    if (Array.isArray(x)) return x.forEach(walk);
    const o = x as Record<string, unknown>;
    if (o.component_type === "ApiNode") out.push(o);
    Object.values(o).forEach(walk);
  };
  walk(doc);
  return out;
}

const extensionToolName = (node: Record<string, unknown>): string | null => {
  const data = node.data as { tool?: unknown; input?: { name?: unknown } } | undefined;
  return data?.tool === "extension_tool" && typeof data.input?.name === "string" ? data.input.name : null;
};

const REPO_ROOT = path.resolve(__dirname, "../../..");
const PIPELINE = "@cinatra-ai/blog-pipeline-agent";

type Record_ = {
  version: string;
  sourceDir: string;
  dependencies?: { packageName: string; kind?: string; versionConstraint: { kind: string; range: string } }[];
};
const manifest = STATIC_EXTENSION_MANIFEST as unknown as Record<string, Record_ | undefined>;

const pipelineRecord = manifest[PIPELINE];
const HAS_TREE =
  pipelineRecord !== undefined && existsSync(path.join(REPO_ROOT, pipelineRecord.sourceDir, "cinatra", "oas.json"));
const REQUIRE_EXTENSIONS = process.env.CINATRA_REQUIRE_EXTENSIONS === "1";

/** The development source road: the generated record's directory, at exactly the version it pins. */
const sourceRoot: NonNullable<ExtensionToolOriginDeps["resolveDevelopmentRoot"]> = async ({
  packageName,
  packageVersion,
  installId,
}) => {
  if (installId !== undefined) return null;
  const record = manifest[packageName];
  if (!record || record.version !== packageVersion) return null;
  const root = path.join(REPO_ROOT, record.sourceDir);
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
  return pkg.name === packageName && pkg.version === packageVersion ? root : null;
};

// `range` is the pipeline's own declaration for the child, so it stays literal. The version a child is
// pinned at is read from the generated table below (this file's point is the range it meets, not the
// number), so a version raise of a child does not break it.
const CASES = [
  { child: "@cinatra-ai/blog-draft-writer-agent", step: "blog-draft-writer-agent__read_brand_voice", range: "^0.2.2" },
  { child: "@cinatra-ai/blog-image-generator-agent", step: "blog-image-generator-agent__read_brand_voice", range: "^0.1.4" },
] as const;

describe.skipIf(!HAS_TREE && !REQUIRE_EXTENSIONS)(
  "the blog pipeline's embedded brand-voice steps on a development installation",
  () => {
    it("has the pinned tree", () => {
      expect(HAS_TREE, "CINATRA_REQUIRE_EXTENSIONS=1 but the pipeline's pinned source is absent").toBe(true);
    });

    for (const { child, step, range } of CASES) {
      const version = manifest[child]?.version ?? "";
      it(`declares ${child} within a range its pinned version meets`, () => {
        const edges = (pipelineRecord?.dependencies ?? []).filter((d) => d.packageName === child);
        expect(edges.map((d) => [d.kind, d.versionConstraint.range])).toEqual([["agent", range]]);
        expect(manifest[child]?.version).toBe(version);
        expect(satisfiesConstraint(version, edges[0].versionConstraint)).toBe(true);
      });

      it(`refuses a brand_voice_text call from the pipeline's ${step} step: the child's own step names no extension tool`, async () => {
        const deps = {
          deriveDependentInstallId: vi.fn(async () => ({ kind: "none" as const })),
          isDevelopmentMode: vi.fn(() => true),
          resolveDevelopmentRoot: vi.fn(sourceRoot),
          readInstalledExtensionById: vi.fn(async () => null),
          readInstallRecordRows: vi.fn(async () => []),
        } satisfies ExtensionToolOriginDeps;
        const outcome = await resolveExtensionToolOrigin(
          {
            run: {
              id: "run-1", orgId: "org-1", templateId: "tmpl-1", packageVersion: pipelineRecord!.version,
              dependentInstallId: null, verifiedStepId: step,
            },
            context: { packageName: PIPELINE, packageVersion: pipelineRecord!.version, cinatra: {} },
            request: { name: "brand_voice_text", input: {} },
          },
          deps,
        ).then(
          (origin) => ({ resolved: origin.kind }),
          (e: unknown) => ({ refused: (e as { code?: unknown }).code }),
        );
        expect(outcome).toEqual({ refused: "provenance-unnamed" });
        for (const [arg] of deps.resolveDevelopmentRoot.mock.calls) expect(arg.installId).toBeUndefined();
      });
    }

    it("names no extension tool in any of the pipeline's own steps; a step that did would resolve to the pipeline itself", async () => {
      const flow = JSON.parse(readFileSync(path.join(REPO_ROOT, pipelineRecord!.sourceDir, "cinatra", "oas.json"), "utf8"));
      const calls = apiNodesOf(flow)
        .map((node) => ({ id: node.id as string, name: extensionToolName(node) }))
        .filter((c) => c.name !== null);
      expect([...new Set(calls.map((c) => c.name))]).toEqual([]);
      for (const { id, name } of calls) {
        const origin = await resolveExtensionToolOrigin(
          {
            run: {
              id: "run-1", orgId: "org-1", templateId: "tmpl-1", packageVersion: pipelineRecord!.version,
              dependentInstallId: null, verifiedStepId: id,
            },
            context: { packageName: PIPELINE, packageVersion: pipelineRecord!.version, cinatra: {} },
            request: { name, input: {} },
          },
          {
            deriveDependentInstallId: vi.fn(async () => ({ kind: "none" as const })),
            isDevelopmentMode: vi.fn(() => true),
            resolveDevelopmentRoot: vi.fn(sourceRoot),
            readInstalledExtensionById: vi.fn(async () => null),
            readInstallRecordRows: vi.fn(async () => []),
          },
        );
        expect(origin.kind, id).toBe("parent");
      }
    });
  },
);
