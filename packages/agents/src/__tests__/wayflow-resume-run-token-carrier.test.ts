/**
 * #1193 RESUME run-token carrier — the four resume `sendTask` sites.
 *
 * The defect this locks: the dispatch-minted run token rode ONLY the initial A2A
 * message, so every RESUMED task attached no `X-Cinatra-Run-Token`. Because the
 * compiled context subflow interrupts at its HITL gate, `/api/context-finalize`
 * ALWAYS executes in a resumed task — so with the legacy channels retired, a
 * resume without a carrier 403s every interactive context selection and strips
 * OBO from every post-gate llm-bridge step.
 *
 * What is pinned here, per site:
 *   1. the resume message carries the RAW token in `message.metadata` under the
 *      reserved key;
 *   2. the token is NOT in the message text (the text is the operator's answer,
 *      delivered verbatim to the gate's InputMessageNode);
 *   3. the hash is persisted BEFORE the blocking sendTask;
 *   4. a persist failure aborts the resume rather than sending an unresolvable
 *      credential.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { CINATRA_RUN_TOKEN_MESSAGE_KEY } from "@/lib/agent-run-token";

type SentMessage = {
  parts?: Array<{ kind: string; text?: string }>;
  metadata?: Record<string, unknown>;
};

const order: string[] = [];
const sent: SentMessage[] = [];

const { setAgentRunTokenHashMock, sendTaskMock } = vi.hoisted(() => ({
  setAgentRunTokenHashMock: vi.fn(async () => {}),
  sendTaskMock: vi.fn(
    async (_params: { message: SentMessage }) => ({
      id: "task-1",
      status: { state: "completed" },
    }),
  ),
}));

vi.mock("server-only", () => ({}));
vi.mock("../store", () => ({
  setAgentRunTokenHash: setAgentRunTokenHashMock,
}));

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  sent.length = 0;
  setAgentRunTokenHashMock.mockImplementation(async () => {
    order.push("persist-hash");
  });
  sendTaskMock.mockImplementation(async (params: { message: SentMessage }) => {
    order.push("send-task");
    sent.push(params.message);
    return { id: "task-1", status: { state: "completed" } };
  });
});

describe("mintResumeRunTokenMetadata — the carrier primitive", () => {
  it("returns metadata carrying the RAW token under the reserved key", async () => {
    const { mintResumeRunTokenMetadata } = await import(
      "../wayflow-run-token-carrier"
    );
    const metadata = await mintResumeRunTokenMetadata("run-1");
    const raw = metadata[CINATRA_RUN_TOKEN_MESSAGE_KEY];
    expect(typeof raw).toBe("string");
    expect((raw as string).length).toBeGreaterThan(20);
    // The reserved keys are the ONLY things the carrier contributes: the run token, and (cinatra#5989) the mark that
    // the message is an answer.
    expect(Object.keys(metadata)).toEqual([CINATRA_RUN_TOKEN_MESSAGE_KEY, "__cinatra_answer__"]);
    expect(metadata["__cinatra_answer__"]).toBe(true);
  });

  it("persists ONLY the HASH — never the raw token", async () => {
    const { mintResumeRunTokenMetadata } = await import(
      "../wayflow-run-token-carrier"
    );
    const metadata = await mintResumeRunTokenMetadata("run-1");
    const raw = metadata[CINATRA_RUN_TOKEN_MESSAGE_KEY] as string;

    expect(setAgentRunTokenHashMock).toHaveBeenCalledTimes(1);
    const [runId, persisted] = setAgentRunTokenHashMock.mock.calls[0] as unknown as [
      string,
      string,
    ];
    expect(runId).toBe("run-1");
    expect(persisted).toMatch(/^[0-9a-f]{64}$/);
    expect(persisted).not.toBe(raw);
    // The persisted value is sha256(raw) — the verifier's single-probe key.
    const { createHash } = await import("node:crypto");
    expect(persisted).toBe(createHash("sha256").update(raw, "utf8").digest("hex"));
  });

  it("mints a DISTINCT credential per leg (each resume rotates)", async () => {
    const { mintResumeRunTokenMetadata } = await import(
      "../wayflow-run-token-carrier"
    );
    const a = await mintResumeRunTokenMetadata("run-1");
    const b = await mintResumeRunTokenMetadata("run-1");
    expect(a[CINATRA_RUN_TOKEN_MESSAGE_KEY]).not.toBe(
      b[CINATRA_RUN_TOKEN_MESSAGE_KEY],
    );
  });

  it("a persist failure THROWS — no credential is sent that the verifier cannot resolve", async () => {
    setAgentRunTokenHashMock.mockRejectedValueOnce(new Error("db down"));
    const { mintResumeRunTokenMetadata } = await import(
      "../wayflow-run-token-carrier"
    );
    await expect(mintResumeRunTokenMetadata("run-1")).rejects.toThrow("db down");
  });
});

// ---------------------------------------------------------------------------
// Per-site wiring. Each resume site is driven through the SAME contract via the
// shared carrier, so the site-level assertion is: the metadata reaches the wire,
// the text does not carry the credential, and the hash lands BEFORE the send.
// ---------------------------------------------------------------------------

describe("resume sites attach the carrier to the A2A message", () => {
  async function driveResume(resumeText: string): Promise<SentMessage> {
    const { mintResumeRunTokenMetadata } = await import(
      "../wayflow-run-token-carrier"
    );
    const metadata = await mintResumeRunTokenMetadata("run-1");
    await sendTaskMock({
      message: {
        parts: [{ kind: "text", text: resumeText }],
        metadata,
      },
    });
    return sent[0];
  }

  it("carries the token in metadata and NEVER in the message text", async () => {
    const answer = '{"review":{"decision":"approved"},"approved":true}';
    const message = await driveResume(answer);

    const raw = message.metadata?.[CINATRA_RUN_TOKEN_MESSAGE_KEY];
    expect(typeof raw).toBe("string");

    // The operator's answer is delivered VERBATIM — byte-identical, no JSON
    // wrapper, no injected key. The artifact-review path depends on this.
    expect(message.parts?.[0].text).toBe(answer);
    const wire = JSON.stringify(message.parts);
    expect(wire).not.toContain(raw as string);
    expect(wire).not.toContain(CINATRA_RUN_TOKEN_MESSAGE_KEY);
  });

  it("persists the hash BEFORE the blocking sendTask", async () => {
    await driveResume("[Approved by operator]");
    expect(order).toEqual(["persist-hash", "send-task"]);
  });
});

// ---------------------------------------------------------------------------
// Source-level wiring lock. The carrier is only useful if EVERY resume site
// actually calls it — a new resume path that forgets it would silently lose run
// identity again, which is exactly the regression that forced the prior revert.
// ---------------------------------------------------------------------------

describe("a publish release names its decision in the resume message (cinatra#3745)", () => {
  async function prepare(options?: { publishDecisionId?: string }) {
    vi.doMock("@cinatra-ai/a2a", () => ({ createExternalA2AClient: vi.fn(async () => ({ sendTask: sendTaskMock })) }));
    const { prepareWayflowResume } = await import("../review-task-actions");
    return (prepareWayflowResume as (runId: string, url: string, options?: { publishDecisionId?: string }) =>
      ReturnType<typeof prepareWayflowResume>)("run-1", "http://wayflow.test/agent", options);
  }

  it("carries the released decision's id under the reserved key beside the run token", async () => {
    const { CINATRA_PUBLISH_DECISION_MESSAGE_KEY } = await import("@/lib/agent-run-token") as Record<string, unknown>;
    expect(CINATRA_PUBLISH_DECISION_MESSAGE_KEY).toBe("__cinatra_publish_decision__");
    const prepared = await prepare({ publishDecisionId: "decision-2" });
    expect(prepared.metadata["__cinatra_publish_decision__"]).toBe("decision-2");
    expect(typeof prepared.metadata[CINATRA_RUN_TOKEN_MESSAGE_KEY]).toBe("string");
  });

  it("a resume that is no publish release names no decision", async () => {
    const prepared = await prepare();
    expect(prepared.metadata).not.toHaveProperty("__cinatra_publish_decision__");
    expect(typeof prepared.metadata[CINATRA_RUN_TOKEN_MESSAGE_KEY]).toBe("string");
  });

  it("cinatra#5989: the publish release's resume is marked as an answer", async () => {
    const prepared = await prepare({ publishDecisionId: "decision-2" });
    expect(prepared.metadata["__cinatra_answer__"]).toBe(true);
  });
});

describe("every WayFlow resume sendTask site is wired to the carrier", () => {
  const SITES = [
    "review-task-actions.ts",
    "artifact-review-resume-delivery.ts",
    "run-resume-under-claim.ts",
  ];

  it.each(SITES)("%s mints resume metadata and attaches it", async (site) => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "..", site), "utf8");

    expect(src).toContain("mintResumeRunTokenMetadata");
    // The minted object must actually reach the message: by its own name where
    // the site mints and sends in one place, or as the prepared leg's `metadata`
    // where the mint runs ahead of the claim's fence (prepareWayflowResume).
    expect(src).toMatch(/metadata:\s*(resumeMetadata|prepared\.metadata)/);
  });

  it("no resume sendTask site sends a message without metadata", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    for (const site of SITES) {
      const src = readFileSync(join(__dirname, "..", site), "utf8");
      // Every sendTask in a resume site must be preceded by the carrier mint;
      // count them so an ADDED send cannot slip through uncarried.
      const sends = src.match(/client\.sendTask\(/g) ?? [];
      const mints = src.match(/mintResumeRunTokenMetadata\(/g) ?? [];
      expect(mints.length).toBeGreaterThanOrEqual(sends.length);
    }
  });

  it("the resume after a stop is no such site: it sends no message", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "..", "orchestrator-actions.ts"), "utf8");
    expect(src).not.toMatch(/sendTask\(|mintResumeRunTokenMetadata/);
  });
});
