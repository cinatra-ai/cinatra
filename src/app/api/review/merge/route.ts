import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";
import {
  BLOCKER_AUTHORIZED_SOURCES,
  mergeReviewLanes,
  restampLaneSource,
  type ReviewFinding,
  type ReviewLaneSource,
} from "@cinatra-ai/agents";
import { GENERATED_NEW_AGENT_REVIEWERS } from "@/lib/generated/agent-bindings";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";

/**
 * `/api/review/merge` is the merge step for the
 * `@cinatra/agent-creation-finalizer` Flow's `merge_review` ApiNode. Takes
 * the lint findings and, per declared reviewer lane, the findings of that
 * lane (JSON-stringified `ReviewFinding[]`), parses + re-stamps source
 * identity per lane (so helper-reported source can't be spoofed), and
 * aggregates via the shared `mergeReviewLanes` helper.
 *
 * The advisory lanes are the ones reviewer agents declare in their manifests
 * (`cinatra.newAgentReview`), read from the generated list; the route names
 * no reviewer.
 *
 * Chat-authoring code paths SHOULD call the `agent_creation_review` MCP
 * primitive (`@cinatra-ai/agents`/agent-creation-review.ts) instead, which
 * runs the same lanes in-process and aggregates without the HTTP round-trip.
 * This route is kept for:
 *   1. Tarball-aged Flow ApiNodes still referencing it.
 *   2. Any future external orchestrator that wants the trust boundary
 *      without writing TypeScript.
 *
 * Auth: bridge-token only, matching every internal endpoint dispatched
 * from the WayFlow runtime.
 *
 * Body shape:
 *   {
 *     lintFindings?:     string,  // JSON of ReviewFinding[]
 *     advisoryFindings?: [{ lane: string, findings?: string }],
 *                                 // lane = the id a reviewer agent declares
 *                                 // in `cinatra.newAgentReview`; findings =
 *                                 // JSON of ReviewFinding[]
 *     agent_id?:         string,  // ignored
 *     agent_run_id?:     string,  // ignored
 *   }
 *
 * The lanes are merged in the order the reviewer agents declare them, not the
 * order of the body. A declared lane the body leaves out counts as no
 * findings. A lane no agent declares, a lane named twice and a
 * `<name>Findings` field other than the two above get a 400.
 *
 * Response shape:
 *   {
 *     ok: true,
 *     merged: string,  // JSON.stringify({ blockers, warnings, suggestions, findings })
 *   }
 *
 * Why JSON-string in `merged`? The OAS ApiNode declared `outputs: [{ title:
 * "merged", type: "string" }]`. The downstream EndNode propagated the
 * string verbatim. Chat-runner / publish-gate consumers parse the string
 * to access the buckets.
 */

const BodySchema = z
  .object({
    lintFindings: z.string().optional(),
    advisoryFindings: z
      .array(
        z.object({
          lane: z.string().min(1),
          findings: z.string().optional(),
        }),
      )
      .optional(),
  })
  .passthrough();

/**
 * Parse a JSON-stringified `ReviewFinding[]` defensively + re-stamp lane
 * source. The response shape is preserved (`findings` array out,
 * soft-error single-warning fallback), and stamping is centralized in the
 * shared `restampLaneSource` helper so the MCP primitive and HTTP route stay
 * identical on this concern.
 *
 * SECURITY: re-stamps every finding's `source` to the lane-authoritative
 * value before returning. A helper agent cannot spoof its source — the
 * merge endpoint owns the source identity per-lane. This prevents a
 * reviewer lane from emitting `{ severity: "blocker", source:
 * "agent-lint-policy" }` and surviving the `normalizeReviewFindings`
 * downgrade check (which trusts `source` to decide blocker authority).
 */
function parseFindings(
  raw: string | undefined,
  laneSource: ReviewLaneSource,
): ReviewFinding[] {
  if (!raw || raw.trim() === "") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [
        {
          code: "review_parse_error",
          severity: "warning",
          message: `Helper "${laneSource}" returned a non-array findings payload; treating as empty.`,
          source: laneSource,
        },
      ];
    }
    // Build findings WITHOUT stamping `source` here — the canonical stamp
    // happens once via `restampLaneSource` so source-policy changes have a
    // single point of truth.
    const findings: ReviewFinding[] = (parsed as Array<Record<string, unknown>>).map((f) => ({
      code: typeof f.code === "string" ? f.code : "unknown",
      severity:
        f.severity === "blocker" || f.severity === "warning" || f.severity === "suggestion"
          ? (f.severity as "blocker" | "warning" | "suggestion")
          : ("suggestion" as const),
      message: typeof f.message === "string" ? f.message : "",
      ...(typeof f.location === "string" ? { location: f.location } : {}),
      // Placeholder source — `restampLaneSource` overwrites below.
      source: laneSource,
    }));
    return restampLaneSource(findings, laneSource);
  } catch {
    return [
      {
        code: "review_parse_error",
        severity: "warning",
        message: `Helper "${laneSource}" returned unparseable findings JSON; treating as empty.`,
        source: laneSource,
      },
    ];
  }
}

function badRequest(error: string): Response {
  return NextResponse.json({ ok: false, error }, { status: 400 });
}

export async function POST(req: Request): Promise<Response> {
  if (!isAuthorizedBridgeRequest(req)) {
    return NextResponse.json(
      { ok: false, error: "unauthorized: bridge token required" },
      { status: 401 },
    );
  }

  let body: z.infer<typeof BodySchema>;
  try {
    const raw = (await req.json()) as unknown;
    const parsed = BodySchema.safeParse(raw);
    if (!parsed.success) {
      return badRequest(
        `invalid request body: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    body = parsed.data;
  } catch (err) {
    return badRequest(err instanceof Error ? err.message : "malformed JSON body");
  }

  // A `<name>Findings` field other than the two above would otherwise be
  // dropped without a word, and its findings with it.
  const stray = Object.keys(body).find(
    (key) => key.endsWith("Findings") && key !== "lintFindings" && key !== "advisoryFindings",
  );
  if (stray) {
    return badRequest(
      `invalid request body: "${stray}" is not a request field; send the advisory lanes in advisoryFindings as [{ lane, findings }]`,
    );
  }

  // The declared reviewer lanes, in the order the generator emitted them. A
  // declared lane can never take a blocker-authorized source identity: its
  // findings would then survive the advisory blocker downgrade.
  const declared = GENERATED_NEW_AGENT_REVIEWERS;
  const reserved = declared.find((r) =>
    BLOCKER_AUTHORIZED_SOURCES.has(`agent-${r.lane}`),
  );
  if (reserved) {
    return badRequest(
      `invalid review setup: ${reserved.packageName} declares the new-agent review lane "${reserved.lane}", whose source identity is reserved for the deterministic policy lane`,
    );
  }

  const findingsByLane = new Map<string, string | undefined>();
  for (const entry of body.advisoryFindings ?? []) {
    if (!declared.some((r) => r.lane === entry.lane)) {
      return badRequest(
        `invalid request body: advisoryFindings names the lane "${entry.lane}", which no agent declares; declared lanes: ${declared.map((r) => r.lane).join(", ") || "(none)"}`,
      );
    }
    if (findingsByLane.has(entry.lane)) {
      return badRequest(
        `invalid request body: advisoryFindings names the lane "${entry.lane}" more than once`,
      );
    }
    findingsByLane.set(entry.lane, entry.findings);
  }

  const merged = mergeReviewLanes({
    lintFindings: parseFindings(body.lintFindings, "agent-lint-policy"),
    advisoryFindings: declared.map((r) =>
      parseFindings(findingsByLane.get(r.lane), `agent-${r.lane}`),
    ),
  });

  return NextResponse.json({
    ok: true,
    merged: JSON.stringify({
      blockers: merged.blockers,
      warnings: merged.warnings,
      suggestions: merged.suggestions,
      findings: merged.findings,
    }),
  });
}
