/**
 * The author agent's flow, as the pinned extension tree ships it (cinatra#6322).
 *
 * The chat hands the drafting of a new agent to the agent that holds the
 * `agent-author` role; that agent's flow drafts and then files its draft as a
 * proposal through the passthrough. This reads the package bound to the role
 * from the cloned extension tree and checks what the host will do with it:
 *
 *   - it compiles, and the install and runtime-invariant scans find nothing;
 *   - a step that files the draft (`agent_creation_request_propose`) is a
 *     declared PUBLISHING step: the host stops the run on its publish card in
 *     front of it, and the passthrough serves that tool only under the
 *     person's released decision. A flow that files from any other step would
 *     reach the proposal store without the person's release.
 *
 * Skipped when the extension tree is not cloned (CI clones it).
 *
 *   cd packages/agents && pnpm exec vitest run src/__tests__/author-agent-validates.test.ts
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { compileOasAgentJson, collectPublishingSteps } from "../oas-compiler";
import { validateOasAgentJson } from "../validate-agent-json";
import {
  scanOasForInstallFindings,
  scanOasForRuntimeInvariantFindings,
} from "../validate-oas-runtime-invariants";
import { requireAgentRole } from "../agent-roles";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const AUTHOR_PACKAGE = requireAgentRole("agent-author");
const [SCOPE, SLUG] = AUTHOR_PACKAGE.slice(1).split("/");
const PACKAGE_DIR = path.join(REPO_ROOT, "extensions", SCOPE ?? "", SLUG ?? "");
const OAS_PATH = path.join(PACKAGE_DIR, "cinatra", "oas.json");
const PROPOSE_TOOL = "agent_creation_request_propose";

describe.skipIf(!existsSync(OAS_PATH))("the author agent's flow (the agent-author role's package)", () => {
  const oas = () => JSON.parse(readFileSync(OAS_PATH, "utf8")) as Record<string, unknown>;

  // red-first-pin: passes structural validation, the install scan and the runtime invariants
  it("passes structural validation, the install scan and the runtime invariants", () => {
    expect(validateOasAgentJson(oas())).toEqual([]);
    expect(scanOasForInstallFindings(oas(), AUTHOR_PACKAGE)).toEqual([]);
    expect(scanOasForRuntimeInvariantFindings(oas()).filter((f) => f.severity === "blocker")).toEqual([]);
  });

  // red-first-pin: compiles
  it("compiles", async () => {
    const res = await compileOasAgentJson({ packageName: AUTHOR_PACKAGE, oasSourcePath: OAS_PATH });
    if (!res.ok) throw new Error(res.error);
    expect(res.ok).toBe(true);
  });

  // red-first-pin: files its draft only from a declared publishing step whose card shows the exact argument
  it("files its draft only from a declared publishing step whose card shows the exact argument", () => {
    const doc = oas();
    const components = (doc.$referenced_components ?? {}) as Record<string, Record<string, unknown>>;
    const filing = Object.entries(components)
      .filter(([, c]) => (c.data as { tool?: unknown } | undefined)?.tool === PROPOSE_TOOL);
    const published = collectPublishingSteps(doc);
    if (!published.ok) throw new Error(published.error);
    // Every finding is collected, so the test asserts on every tree, also one whose flow files nothing.
    const findings: string[] = [];
    for (const [id, step] of filing) {
      if (!published.steps.includes(id)) findings.push(`step "${id}" files the draft but is not a publishing step`);
      // The one argument is one input, and the card has a text row over exactly that input, so the host rebuilds
      // the call from the released text (passthrough route, cinatra#6322).
      const input = ((step.data as { input?: unknown }).input ?? {}) as Record<string, unknown>;
      const bound = Object.keys(input).length === 1 ? /^\{\{\s*([A-Za-z_]\w*)\s*\}\}$/.exec(String(input.draft)) : null;
      if (!bound) {
        findings.push(`step "${id}" does not send its draft as its one input`);
        continue;
      }
      const rows = ((step.metadata as { cinatra?: { publishRows?: unknown } } | undefined)?.cinatra?.publishRows ?? []) as Array<
        Record<string, unknown>
      >;
      if (!rows.some((row) => row.input === bound[1] && (row.kind === undefined || row.kind === "text"))) {
        findings.push(`step "${id}" shows no card row over its draft input "${bound[1]}"`);
      }
    }
    expect(findings).toEqual([]);
  });
});
