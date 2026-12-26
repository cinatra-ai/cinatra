/**
 * Code-level cinatra_llm wiring spec.
 *
 * Runs the product's own check of OAS-RUNTIME-006 on each agent's source OAS:
 * when a flow declares `metadata.cinatra.llm`, every ApiNode the run reads as a
 * step (nested subflows included) whose `url` points at `/api/llm-bridge` MUST
 * carry `data.cinatra_llm` in the source, because WayFlow loads the source. A
 * flow without the top-level block needs none: the bridge then uses the
 * instance's default provider (cinatra#6978).
 *
 * Static — does not run agents. Runs every CI invocation regardless of
 * tunnel state. Complementary to the live UAT specs.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

const REPO_ROOT = join(__dirname, "..", "..", "..");
const AGENTS_DIR = join(REPO_ROOT, "extensions", "cinatra-ai");

// The product's modules import `server-only`, which throws outside a server
// bundle. It is answered with an empty module here, as the unit tests do.
const fromAgents = createRequire(join(REPO_ROOT, "packages", "agents", "package.json"));
const serverOnly = fromAgents.resolve("server-only");
require.cache[serverOnly] ??= { id: serverOnly, filename: serverOnly, loaded: true, exports: {} } as unknown as NodeJS.Module;
const { scanOasForRuntimeInvariantFindings } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- an import would load before the line above
  require("../../../packages/agents/src/validate-oas-runtime-invariants") as typeof import("../../../packages/agents/src/validate-oas-runtime-invariants");

function listAgentSlugs(): string[] {
  if (!existsSync(AGENTS_DIR)) return [];
  return readdirSync(AGENTS_DIR).filter((entry) => {
    const oasPath = join(AGENTS_DIR, entry, "cinatra", "oas.json");
    return existsSync(oasPath);
  });
}

function loadOas(slug: string): Record<string, unknown> | null {
  const oasPath = join(AGENTS_DIR, slug, "cinatra", "oas.json");
  if (!existsSync(oasPath)) return null;
  try {
    return JSON.parse(readFileSync(oasPath, "utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Where the flow breaks OAS-RUNTIME-006, as the product reports it. */
function nodesMissingTheBlock(oas: Record<string, unknown>): string[] {
  return scanOasForRuntimeInvariantFindings(oas)
    .filter((finding) => finding.code === "OAS-RUNTIME-006")
    .map((finding) => String(finding.location));
}

/** A flow with one bridge node, without a block of its own, inside a subflow. */
function nestedBridgeFlow(metadata: Record<string, unknown>): Record<string, unknown> {
  return {
    component_type: "Flow",
    metadata,
    $referenced_components: {
      child: {
        component_type: "FlowNode",
        id: "child",
        subflow: {
          component_type: "Flow",
          $referenced_components: {
            ask: { component_type: "ApiNode", id: "ask", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: {} },
          },
        },
      },
    },
  };
}

test.describe("tunnel-wiring", () => {
  for (const slug of listAgentSlugs()) {
    test(`${slug}: every /api/llm-bridge ApiNode carries the flow's data.cinatra_llm`, () => {
      const oas = loadOas(slug);
      expect(oas, `OAS missing or unparseable for ${slug}`).toBeTruthy();
      expect(
        nodesMissingTheBlock(oas ?? {}),
        `${slug}: llm-bridge ApiNode(s) lack the data.cinatra_llm that the flow declares at the top level. ` +
          `It must be in the source OAS, not just injected at compile time, because WayFlow loads source.`,
      ).toEqual([]);
    });
  }

  test("planted: a node without its block inside a subflow of a flow that declares one is reported", () => {
    const flow = nestedBridgeFlow({ cinatra: { llm: { preferredProvider: "openai" } } });
    expect(nodesMissingTheBlock(flow)).toEqual(["$.$referenced_components.child.subflow.$referenced_components.ask"]);
  });

  test("planted: a flow that declares no block anywhere passes", () => {
    expect(nodesMissingTheBlock(nestedBridgeFlow({}))).toEqual([]);
  });
});
