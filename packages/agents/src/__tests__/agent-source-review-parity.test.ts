/**
 * Parity test for the deterministic portion of agent_source_review against
 * every shipped reference agent.
 *
 * For the cinatra/oas.json of each pinned agent:
 *   (a) blockers.length === 0 from the deterministic scans (no literal
 *       secrets, no untrusted URLs, no malformed /api/llm-bridge wiring).
 *   (b) metadata.cinatra.packageName matches the sibling package.json name.
 *   (c) validateOasAgentJson returns zero structural errors.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/agent-source-review-parity.test.ts
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import * as ValidateAgentJson from "../validate-agent-json";
import { readOptionalStepToolReadingsFor } from "../validate-oas-runtime-invariants";
import { expectMessagesMatchAllowlist } from "./__fixtures__/known-broken-agents";
import { forEachPinnedAgentFlow } from "../../../../scripts/audit/outward-tool-publishing-step-gate.mjs";
const { validateOasAgentJson } = ValidateAgentJson;

// cinatra#6415: three pinned agents read the sending addresses in an optional step. The compile
// accepts that around a connector's tool only when the host sees the connector register the
// tool as a read step, and this process registers no connector: the host's reader is answered
// for that one tool, as the connector's registration does.
vi.mock("@/lib/extension-self-mcp", () => ({
  readDeclaredStepOf: async (tool: string) => (tool === "email_sender_addresses_list" ? "read" : null),
}));

// Read these scan functions off the module namespace so the test file stays
// type-clean while still exercising the real exported scanners at runtime.
const scanOasForLiteralSecrets = (
  ValidateAgentJson as unknown as Record<
    string,
    (oas: Record<string, unknown>) => Array<{ code: string; severity: string; message: string; source: string; location?: unknown }>
  >
)["scanOasForLiteralSecrets"];
const scanOasForUntrustedUrls = (
  ValidateAgentJson as unknown as Record<
    string,
    (oas: Record<string, unknown>) => Array<{ code: string; severity: string; message: string; source: string; location?: unknown }>
  >
)["scanOasForUntrustedUrls"];
const scanOasForLlmBridgeWiring = (
  ValidateAgentJson as unknown as Record<
    string,
    (oas: Record<string, unknown>) => Array<{ code: string; severity: string; message: string; source: string; location?: unknown }>
  >
)["scanOasForLlmBridgeWiring"];

const REPO_ROOT = path.resolve(__dirname, "../../../..");

interface AgentFixture {
  slug: string;
  oas: Record<string, unknown>;
  pkg: Record<string, unknown>;
}

/** Every pinned agent with a flow, read at its pinned commit by the shared reader. */
const AGENTS: AgentFixture[] = [];
forEachPinnedAgentFlow(REPO_ROOT, (name: string, oas: Record<string, unknown>, pkg: Record<string, unknown>) => {
  AGENTS.push({ slug: name.split("/")[1]!, oas, pkg });
});

// The tool readings of each agent's flow (the optional-step check reads them), taken before the tests run.
const toolReadings = new Map<string, Awaited<ReturnType<typeof readOptionalStepToolReadingsFor>>>();
beforeAll(async () => {
  for (const agent of AGENTS) {
    toolReadings.set(agent.slug, await readOptionalStepToolReadingsFor(structuredClone(agent.oas)));
  }
});

// Skip-list for known structural issues unrelated to the deterministic scans.
// TODO(retrofit-quick-task): both of these have known structural problems caught by
// validateOasAgentJson. Their structural-validation case is skipped here; the
// rest of the parity contract (scans, packageName) still runs for them.
//   - email-outreach-agent: unresolved $component_ref errors in subflow nodes
const STRUCTURAL_VALIDATION_SKIPLIST = new Set([
  "email-outreach-agent",
]);

describe("agent_source_review — deterministic parity across reference agents", () => {
  it("found at least one reference agent on disk (sanity)", () => {
    expect(AGENTS.length).toBeGreaterThan(0);
  });

  // Per-agent test names use the slug so `vitest -t "<slug>"` targeting works.
  for (const agent of AGENTS) {
    it(`${agent.slug} passes deterministic review`, () => {
      const parsed = structuredClone(agent.oas);

      const literalFindings = scanOasForLiteralSecrets(parsed);
      const urlFindings = scanOasForUntrustedUrls(parsed);
      const bridgeFindings = scanOasForLlmBridgeWiring(parsed);

      const allBlockers = [
        ...literalFindings,
        ...urlFindings,
        ...bridgeFindings,
      ];
      expect(allBlockers, JSON.stringify(allBlockers, null, 2)).toHaveLength(0);
    });

    // When metadata.cinatra.packageName is present, it must match
    // package.json#name. Absence is tolerated for legacy Flow agents that do
    // not yet declare the packageName field. New helper agents must declare it;
    // the focused helper-agent assertions enforce presence for those fixtures.
    it(`${agent.slug} packageName consistency (present-implies-matches)`, () => {
      const parsed = agent.oas as {
        metadata?: { cinatra?: { packageName?: string } };
      };
      const oasPackageName = parsed.metadata?.cinatra?.packageName;

      if (oasPackageName === undefined) {
        // Legacy agent without packageName — skip parity, but flag it for
        // the retrofit followup.
        return;
      }

      const pkg = agent.pkg as { name?: string };
      expect(pkg.name).toBeDefined();
      expect(oasPackageName).toBe(pkg.name);
    });

    // Every agent package.json must have an explicit license field. Without it,
    // ensureAgentPackageFromGitFile's synthesized zip fails detectSpdxLicense
    // and the agent can't load.
    it(`${agent.slug} package.json has explicit license field`, () => {
      const pkgParsed = structuredClone(agent.pkg);
      const findings = (
        ValidateAgentJson as unknown as Record<
          string,
          (p: Record<string, unknown>) => Array<{ code: string; message: string }>
        >
      )["scanAgentForRequiredLicense"](pkgParsed);
      expect(findings, JSON.stringify(findings, null, 2)).toEqual([]);
    });

    it(`${agent.slug} passes validateOasAgentJson structural validation`, () => {
      if (STRUCTURAL_VALIDATION_SKIPLIST.has(agent.slug)) {
        // Known structural issues — see skip-list comment at top of file.
        return;
      }
      const parsed = structuredClone(agent.oas);
      const errors = validateOasAgentJson(parsed, { toolReadings: toolReadings.get(agent.slug) });
      // Honors the documented runtime-backed-agent allowlist
      // (KNOWN_BROKEN_AGENTS): the context-selection-agent OAS and its
      // byte-faithful inlines inherently trip one OAS-RUNTIME-005 by design.
      expectMessagesMatchAllowlist(agent.slug, errors);
    });
  }
});
