/**
 * `@cinatra-ai/blog-image-artifact` registration + visibility gate.
 * Mirrors the content-pack manifest-parity shape for a single extension.
 * This test MUST pass before dependent materializer work.
 *
 *   pnpm --filter @cinatra-ai/objects exec vitest run \
 *     src/__tests__/blog-image-artifact-manifest.test.ts
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { parseSemanticArtifactManifest } from "../semantic-manifest";
import type { SemanticArtifactManifest } from "../types";
import { blogImageArtifactManifest } from "../../../../extensions/cinatra-ai/blog-image-artifact/src/index";
import { expectedMatcherSkillIds } from "./seed-pack-skill-ids";
// The decision reads the attachment rules each provider connector's adapter
// states (cinatra#5113: core holds no rule of its own), here read from the
// pinned connectors' adapter modules. Leaf imports avoid the heavy
// @cinatra-ai/llm barrel, which the root vitest alias points at actor-context.ts.
import { decideAttachment } from "../../../llm/src/attachments/resolve-attachments";
import { statedAttachmentInput } from "../../../llm/src/__tests__/helpers/provider-attachment-statements";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SLUG = "blog-image-artifact";
const PKG = "@cinatra-ai/blog-image-artifact";
const EXPECTED_MIMES = ["image/png", "image/jpeg", "image/webp"];
const EXPECTED_THRESHOLD = 0.7;

const PROVIDER_PROBES = [
  { provider: "openai", model: "gpt-5.4" },
  { provider: "anthropic", model: "claude-sonnet-4-6" },
  { provider: "gemini", model: "gemini-3.5-flash" },
] as const;

describe("blog-image-artifact — registration + visibility", () => {
  it("package.json `cinatra.artifact` byte-equals the typed export", () => {
    const pkgJson = JSON.parse(
      readFileSync(
        path.join(REPO_ROOT, "extensions/cinatra-ai", SLUG, "package.json"),
        "utf-8",
      ),
    ) as { cinatra?: { kind?: string; artifact?: SemanticArtifactManifest } };
    expect(pkgJson.cinatra?.kind).toBe("artifact");
    expect(pkgJson.cinatra?.artifact).toEqual(blogImageArtifactManifest);
  });

  it("typed export passes parseSemanticArtifactManifest", () => {
    const r = parseSemanticArtifactManifest(blogImageArtifactManifest);
    expect(r.ok).toBe(true);
  });

  it("matcher catalog-id names the co-located OR the extracted matcher bundle", () => {
    const id = blogImageArtifactManifest.skills?.matchers?.[0];
    expect(expectedMatcherSkillIds(SLUG, PKG)).toContain(id);
  });

  it("the matcher SKILL.md ships with the agent-only strict policy, wherever it lives", () => {
    // cinatra#2090 S3: the bundle moves out of this artifact extension into
    // `@cinatra-ai/blog-image-matcher-skill`. The migration is rolling and the
    // host pins each extension independently, so read the bundle from
    // WHICHEVER of the two packages the pinned clone-back actually carries —
    // and fail loudly if NEITHER does, which is the real regression (the rules
    // vanished) as opposed to the expected relocation.
    const id = blogImageArtifactManifest.skills?.matchers?.[0] ?? "";
    const [providerPkg] = id.split(":");
    const providerDir = providerPkg.replace(/^@cinatra-ai\//, "");
    const candidates = [
      path.join(REPO_ROOT, "extensions/cinatra-ai", providerDir, "skills/blog-image-matcher/SKILL.md"),
      path.join(REPO_ROOT, "extensions/cinatra-ai", SLUG, "skills/blog-image-matcher/SKILL.md"),
    ];
    const found = candidates.find((p) => existsSync(p));
    expect(found, `blog-image-matcher SKILL.md not found in ${candidates.join(" or ")}`).toBeDefined();
    const skill = readFileSync(found as string, "utf-8");
    expect(skill).toContain("name: blog-image-matcher");
    expect(skill).toMatch(/agent-only/i);
    expect(skill).toMatch(/matches:false|matches.*false/i);
  });

  it("every image MIME is ingestible by OpenAI + Anthropic + Gemini", () => {
    for (const mime of EXPECTED_MIMES) {
      for (const probe of PROVIDER_PROBES) {
        const cap = decideAttachment({
          mime,
          provider: probe.provider,
          model: probe.model,
          declared: statedAttachmentInput(probe.provider),
        });
        expect(
          cap.ingestible,
          `${mime} must be ingestible by ${probe.provider}`,
        ).toBe(true);
        // Core grants nothing by itself: without the connector's statement the
        // same MIME is not handed to the provider (cinatra#5113).
        expect(
          decideAttachment({ mime, provider: probe.provider, model: probe.model }).ingestible,
          `${mime} must not be ingestible by ${probe.provider} without its connector's statement`,
        ).toBe(false);
      }
    }
  });

  it("exact shape: image mimes, matcher, threshold; no extra forms", () => {
    expect(blogImageArtifactManifest.accepts.file?.mimeTypes).toEqual(
      EXPECTED_MIMES,
    );
    expect(blogImageArtifactManifest.matcherConfidenceThreshold).toBe(
      EXPECTED_THRESHOLD,
    );
    expect(blogImageArtifactManifest.accepts.connectorRef).toBeUndefined();
    expect(blogImageArtifactManifest.accepts.dashboard).toBeUndefined();
    expect(blogImageArtifactManifest.satisfies).toBeUndefined();
    expect(blogImageArtifactManifest.templates).toBeUndefined();
    expect(blogImageArtifactManifest.agentDependencies).toBeUndefined();
  });
});
