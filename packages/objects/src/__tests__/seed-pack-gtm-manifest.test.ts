/**
 * Go-To-Market seed pack manifest parity and capability guard.
 *
 * Table-driven over the 6 in-scope artifact extensions:
 *   1. parity: package.json `cinatra.artifact` ≡ the typed export from src/index.ts (byte-equal).
 *   2. schema: `parseSemanticArtifactManifest` accepts the manifest.
 *   3. matcher-id format: `skills.matchers[0]` MUST equal
 *      `<packageName>:<skillDirName>` (the `deriveSkillRegistration` output).
 *   4. provider attachment guard: every declared MIME in
 *      `accepts.file.mimeTypes` must resolve as ingestible by representative
 *      OpenAI / Anthropic / Gemini models, by the rules each pinned provider
 *      connector states — protects against adding `.docx` / `.pptx` /
 *      `text/html` before the provider connectors state them.
 *
 *   pnpm --filter @cinatra-ai/objects exec vitest run \
 *     src/__tests__/seed-pack-gtm-manifest.test.ts
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { parseSemanticArtifactManifest } from "../semantic-manifest";
import {
  expectedAuthoringSkillIds,
  expectedMatcherSkillIds,
} from "./seed-pack-skill-ids";

import type { SemanticArtifactManifest } from "../types";

import { marketingIcpArtifactManifest } from "../../../../extensions/cinatra-ai/marketing-icp-artifact/src/index";
import { marketingStrategyArtifactManifest } from "../../../../extensions/cinatra-ai/marketing-strategy-artifact/src/index";
import { brandVoiceArtifactManifest } from "../../../../extensions/cinatra-ai/brand-voice-artifact/src/index";
import { productPortfolioArtifactManifest } from "../../../../extensions/cinatra-ai/product-portfolio-artifact/src/index";
import { salesPlaybookArtifactManifest } from "../../../../extensions/cinatra-ai/sales-playbook-artifact/src/index";
import { competitiveAnalysisArtifactManifest } from "../../../../extensions/cinatra-ai/competitive-analysis-artifact/src/index";

// The decision reads the attachment rules each provider connector's adapter
// states (cinatra#5113: core holds no rule of its own), here read from the
// pinned connectors' adapter modules. Leaf imports avoid the heavy
// @cinatra-ai/llm barrel, which the root vitest alias points at actor-context.ts.
import { decideAttachment } from "../../../llm/src/attachments/resolve-attachments";
import { statedAttachmentInput } from "../../../llm/src/__tests__/helpers/provider-attachment-statements";

type PackEntry = {
  slug: string;
  pkgName: string;
  manifest: SemanticArtifactManifest;
};

const REPO_ROOT = path.resolve(__dirname, "../../../..");

const PACK: PackEntry[] = [
  {
    slug: "marketing-icp-artifact",
    pkgName: "@cinatra-ai/marketing-icp-artifact",
    manifest: marketingIcpArtifactManifest,
  },
  {
    slug: "marketing-strategy-artifact",
    pkgName: "@cinatra-ai/marketing-strategy-artifact",
    manifest: marketingStrategyArtifactManifest,
  },
  {
    slug: "brand-voice-artifact",
    pkgName: "@cinatra-ai/brand-voice-artifact",
    manifest: brandVoiceArtifactManifest,
  },
  {
    slug: "product-portfolio-artifact",
    pkgName: "@cinatra-ai/product-portfolio-artifact",
    manifest: productPortfolioArtifactManifest,
  },
  {
    slug: "sales-playbook-artifact",
    pkgName: "@cinatra-ai/sales-playbook-artifact",
    manifest: salesPlaybookArtifactManifest,
  },
  {
    slug: "competitive-analysis-artifact",
    pkgName: "@cinatra-ai/competitive-analysis-artifact",
    manifest: competitiveAnalysisArtifactManifest,
  },
];

// Require all three provider families to be able to ingest each declared MIME.
// The `CAPABILITY_RULES` map includes Gemini-only audio/video; a raw union
// would wrongly bless those.
const PROVIDER_PROBES: Array<{
  provider: "openai" | "anthropic" | "gemini";
  model: string;
}> = [
  { provider: "openai", model: "gpt-5.4" },
  { provider: "anthropic", model: "claude-sonnet-4-6" },
  { provider: "gemini", model: "gemini-3.5-flash" },
];

describe("GTM seed pack — manifest parity + schema", () => {
  it.each(PACK)(
    "$slug — package.json `cinatra.artifact` block matches the typed export byte-equal",
    ({ slug, manifest }) => {
      const pkgJsonPath = path.join(
        REPO_ROOT,
        "extensions/cinatra-ai",
        slug,
        "package.json",
      );
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as {
        cinatra?: { artifact?: SemanticArtifactManifest };
      };
      const blockFromPkg = pkgJson.cinatra?.artifact;
      expect(
        blockFromPkg,
        `${slug}/package.json must declare cinatra.artifact`,
      ).toBeDefined();
      expect(blockFromPkg).toEqual(manifest);
    },
  );

  it.each(PACK)(
    "$slug — typed export passes `parseSemanticArtifactManifest`",
    ({ manifest }) => {
      const result = parseSemanticArtifactManifest(manifest);
      expect(result.ok).toBe(true);
    },
  );
});

describe("GTM seed pack — matcher catalog-id format", () => {
  it.each(PACK)(
    "$slug — `skills.matchers[0]` names the co-located OR the extracted matcher bundle",
    ({ slug, pkgName, manifest }) => {
      const id = manifest.skills?.matchers?.[0];
      expect(id, `${slug} must declare a matcher skill id`).toBeDefined();
      // Either `<the artifact's own package>:<base>-matcher` (pre-extraction)
      // or `@cinatra-ai/<base>-matcher-skill:<base>-matcher` (post-extraction).
      expect(
        expectedMatcherSkillIds(slug, pkgName),
        `${slug} matcher id must be the co-located or the extracted bundle`,
      ).toContain(id);
    },
  );
});

describe("GTM seed pack — provider attachment statement guard", () => {
  it.each(PACK)(
    "$slug — every accepts.file.mimeTypes entry is ingestible by OpenAI + Anthropic + Gemini",
    ({ slug, manifest }) => {
      const mimes = manifest.accepts.file?.mimeTypes ?? [];
      expect(mimes.length, `${slug} must declare ≥1 file mimeType`).toBeGreaterThan(0);
      for (const mime of mimes) {
        for (const probe of PROVIDER_PROBES) {
          const cap = decideAttachment({
            mime,
            provider: probe.provider,
            model: probe.model,
            declared: statedAttachmentInput(probe.provider),
          });
          expect(
            cap.ingestible,
            `${slug}: MIME "${mime}" must be ingestible by ${probe.provider} (${probe.model}) — the stated rules of its connector rejected it ` +
              `(reason: ${"reason" in cap ? cap.reason : "n/a"}). ` +
              `If you need to add an unsupported MIME, the provider connectors must state it first.`,
          ).toBe(true);
          // Core grants nothing by itself: without the connector's statement the
          // same MIME is not handed to the provider (cinatra#5113).
          expect(
            decideAttachment({ mime, provider: probe.provider, model: probe.model }).ingestible,
            `${mime} must not be ingestible by ${probe.provider} without its connector's statement`,
          ).toBe(false);
        }
      }
    },
  );
});

describe("GTM seed pack — exact-shape contract", () => {
  // The entire pack is pinned to a single canonical shape so future changes
  // cannot silently widen the accepts list, lower the threshold, add a
  // connectorRef, or append a second matcher without an explicit test update.
  const EXPECTED_MIMES = [
    "text/markdown",
    "text/plain",
    "application/pdf",
  ];
  const EXPECTED_THRESHOLD = 0.7;

  it.each(PACK)(
    "$slug — accepts.file.mimeTypes is EXACTLY the canonical shape",
    ({ manifest }) => {
      expect(manifest.accepts).toEqual({
        file: { mimeTypes: EXPECTED_MIMES },
      });
    },
  );

  it.each(PACK)(
    "$slug — skills is EXACTLY one matcher id (+ authoring only for the marketing-icp exemplar)",
    ({ slug, pkgName, manifest }) => {
      // marketing-icp-artifact is the reference authoring exemplar and is the
      // only pack that additionally declares an authoring skill. Keep this
      // pinned so a new authoring skill on any other pack — or its removal
      // here — forces an explicit test update rather than silently widening.
      const expectedKeys =
        slug === "marketing-icp-artifact" ? ["authoring", "matchers"] : ["matchers"];
      expect(Object.keys(manifest.skills ?? {}).sort()).toEqual(expectedKeys);
      expect(manifest.skills?.matchers).toHaveLength(1);
      expect(expectedMatcherSkillIds(slug, pkgName)).toContain(
        manifest.skills?.matchers?.[0],
      );
      if (slug === "marketing-icp-artifact") {
        expect(manifest.skills?.authoring).toHaveLength(1);
        expect(expectedAuthoringSkillIds(slug, pkgName)).toContain(
          manifest.skills?.authoring?.[0],
        );
      }
    },
  );

  it.each(PACK)(
    "$slug — matcherConfidenceThreshold is EXACTLY 0.7",
    ({ manifest }) => {
      expect(manifest.matcherConfidenceThreshold).toBe(EXPECTED_THRESHOLD);
    },
  );

  it.each(PACK)(
    "$slug — manifest has NO connectorRef",
    ({ manifest }) => {
      expect(manifest.accepts.connectorRef).toBeUndefined();
    },
  );

  it.each(PACK)(
    "$slug — manifest has NO dashboard",
    ({ manifest }) => {
      expect(manifest.accepts.dashboard).toBeUndefined();
    },
  );

  it.each(PACK)(
    "$slug — manifest has NO templates / satisfies / agentDependencies",
    ({ manifest }) => {
      expect(manifest.templates).toBeUndefined();
      expect(manifest.satisfies).toBeUndefined();
      expect(manifest.agentDependencies).toBeUndefined();
    },
  );
});
