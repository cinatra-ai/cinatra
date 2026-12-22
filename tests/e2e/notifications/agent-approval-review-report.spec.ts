/**
 * cinatra#6309 — the approval detail page of a proposed agent shows its review
 * report readably: the findings grouped by severity, each with its lane and
 * message, and no raw report. The proposed files stay available, folded away.
 *
 * The suite's viewer is a platform admin (auth.setup.ts). The proposal is
 * planted directly via pg in the viewer's active org, under the suite's
 * `acr-uat-` prefix (the approval seeder's delete sweeps it too). The report
 * test plants a REJECTED request, so it never joins the pending feed the other
 * specs count (the page draws the report for every status). The refusal test
 * plants a PENDING request whose report holds a blocker of the fixed rule
 * check, by someone else, and deletes it after the test.
 */
import { expect, test } from "@playwright/test";
import { Pool } from "pg";

import { DATABASE_URL, SCHEMA, ensureOrganizationByDirectInsert } from "./setup-helpers";

const EMAIL = process.env.E2E_NOTIF_USER_EMAIL ?? "notif-uat@local.test";
const REQUEST_ID = "acr-uat-review-report-1";
const BLOCKED_ID = "acr-uat-review-report-blocked-1";
const BLOCKER = "The flow calls a tool the agent does not declare.";
const SCHEMA_SQL = `"${SCHEMA.replaceAll('"', '""')}"`;

const WARNING = "The system prompt of the review step is longer than the rule allows.";
const SUGGESTION = "Give the second step a name that says what it does.";

const REVIEW_REPORT = {
  ok: true,
  blockers: [],
  warnings: [{ code: "W-PROMPT-LEN", severity: "warning", message: WARNING, source: "agent-lint-policy" }],
  suggestions: [{ code: "S-STEP-NAME", severity: "suggestion", message: SUGGESTION, source: "agent-code-reviewer" }],
  findings: [
    { code: "W-PROMPT-LEN", severity: "warning", message: WARNING, source: "agent-lint-policy" },
    { code: "S-STEP-NAME", severity: "suggestion", message: SUGGESTION, source: "agent-code-reviewer" },
  ],
  ranAdvisoryAgents: ["agent-code-reviewer"],
  ranPolicyAgent: "@cinatra-ai/lint-policy-agent",
};

async function withPool<T>(fn: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: DATABASE_URL });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

test.describe.configure({ timeout: 120_000 });

async function plantRequest(id: string, status: "rejected" | "proposed", report: unknown): Promise<void> {
  const orgId = await ensureOrganizationByDirectInsert(EMAIL);
  await withPool(async (pool) => {
    await pool.query(`DELETE FROM ${SCHEMA_SQL}.agent_creation_request WHERE id = $1`, [id]);
    await pool.query(
      `INSERT INTO ${SCHEMA_SQL}.agent_creation_request
        (id, org_id, author_id, package_slug, package_name, package_version, status,
         proposal_snapshot, review_report, snapshot_hash, resolved_approver_ids, created_at, updated_at)
        VALUES ($1, $2, 'notif-uat-review-author', 'review-report-uat', '@acme/review-report-uat', '1.0.0',
                $3, $4::jsonb, $5::jsonb, $6, NULL, now(), now())`,
      [
        id,
        orgId,
        status,
        JSON.stringify({
          oas: { name: "Review Report UAT", info: { title: "Review Report UAT" } },
          packageJson: { name: "@acme/review-report-uat" },
          skillMd: null,
        }),
        JSON.stringify(report),
        `${id}-hash`,
      ],
    );
  });
}

test.afterEach(async () => {
  await withPool((pool) =>
    pool.query(`DELETE FROM ${SCHEMA_SQL}.agent_creation_request WHERE id = ANY($1)`, [[REQUEST_ID, BLOCKED_ID]]),
  );
});

test("the review report shows a warning and a suggestion from two lanes by severity and lane, with no raw report", async ({
  page,
}) => {
  await plantRequest(REQUEST_ID, "rejected", REVIEW_REPORT);
  await page.goto(`/configuration/agents/approvals/${REQUEST_ID}`, { waitUntil: "domcontentloaded" });
  const report = page.getByRole("region", { name: "Review report" });
  await expect(report).toBeVisible({ timeout: 30_000 });

  const warnings = report.getByRole("group", { name: "Warnings" });
  await expect(warnings).toContainText("Warnings (1)");
  await expect(warnings).toContainText("Fixed rule check");
  await expect(warnings).toContainText(WARNING);

  const suggestions = report.getByRole("group", { name: "Suggestions" });
  await expect(suggestions).toContainText("Suggestions (1)");
  await expect(suggestions).toContainText("Review agent: code-reviewer");
  await expect(suggestions).toContainText(SUGGESTION);

  await expect(report.getByRole("group", { name: "Blockers" })).toHaveCount(0);

  // No raw report anywhere on the page: no finding code, no JSON key.
  const body = page.locator("body");
  await expect(body).not.toContainText("W-PROMPT-LEN");
  await expect(body).not.toContainText('"severity"');
  await expect(body).not.toContainText('"ranAdvisoryAgents"');

  // The proposed files stay available, folded away.
  const files = page.getByRole("region", { name: "Proposed files" });
  await expect(files.getByRole("button", { name: "Flow file (oas.json)" })).toBeVisible();
  await expect(files.getByRole("button", { name: "package.json" })).toBeVisible();
  await expect(files).not.toContainText('"Review Report UAT"');
});

test("a pending proposal whose report holds a blocker of the fixed rule check cannot be approved, and the page says why", async ({
  page,
}) => {
  const blocker = { code: "B-UNDECLARED-TOOL", severity: "blocker", message: BLOCKER, source: "agent-lint-policy" };
  await plantRequest(BLOCKED_ID, "proposed", {
    ok: false,
    blockers: [blocker],
    warnings: [],
    suggestions: [],
    findings: [blocker],
    ranAdvisoryAgents: ["agent-code-reviewer"],
    ranPolicyAgent: "@cinatra-ai/lint-policy-agent",
  });
  await page.goto(`/configuration/agents/approvals/${BLOCKED_ID}`, { waitUntil: "domcontentloaded" });
  const report = page.getByRole("region", { name: "Review report" });
  await expect(report).toBeVisible({ timeout: 30_000 });

  const blockers = report.getByRole("group", { name: "Blockers" });
  await expect(blockers).toContainText("Fixed rule check");
  await expect(blockers).toContainText(BLOCKER);
  await expect(report).toContainText("This proposal cannot be approved");

  await expect(page.getByRole("button", { name: "Approve & publish" })).toBeDisabled();
  await expect(page.getByText(/the fixed rule check of its review found 1 blocker/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Reject" })).toBeEnabled();
});
