// @vitest-environment jsdom
//
// cinatra#6601: a submission that Publish on marketplace sends for review is
// listed on My extension submissions (submissions/page.tsx), in each state the
// review can take: pending (someone else decides; it can be withdrawn),
// approved, and rejected. The page reads the list with the same login the
// product's submit uses: the environment token first, then the stored login of
// an attached instance. The page runs for real against the test-only
// marketplace stub with mocked session, identity, page chrome, navigation,
// toast output and withdraw button.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  identity: null as unknown,
  resolveToken: vi.fn(),
  query: "",
  success: vi.fn(),
}));

vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => undefined }));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => mocks.identity }));
vi.mock("@/lib/marketplace-credentials", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/marketplace-credentials")>();
  return {
    ...actual,
    resolveConsumerOrVendorMarketplaceTokenOrUndefined: (identity: unknown) => mocks.resolveToken(identity),
  };
});
vi.mock("@/components/layout/main", () => ({ Main: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/page-header", () => ({ PageHeader: ({ title }: { title: string }) => <h1>{title}</h1> }));
vi.mock("@/components/page-content", () => ({ PageContent: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mocks.query),
  usePathname: () => "/configuration/marketplace/submissions",
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock("@cinatra-ai/sdk-ui/toast", () => ({ toast: { success: mocks.success } }));
vi.mock("../submissions/withdraw-submission-button", () => ({ WithdrawSubmissionButton: () => <span>Withdraw</span> }));

import { createStub, SUBMISSIONS } from "../../../../../tests/e2e/marketplace-approvals/marketplace-mcp-stub.mjs";
import VendorSubmissionsPage from "../submissions/page";

// The row the marketplace records for a version sent from Publish on marketplace.
const sent = (status: string, extra: object = {}) => ({
  ...SUBMISSIONS[0],
  submission_id: `sub-${status}`,
  namespace: "acme",
  extension_name: `research-${status}`,
  version: "1.2.3",
  target_final_identity: `@acme/research-${status}@1.2.3`,
  status,
  promotion_state: "none",
  decided_at: status === "pending" ? null : SUBMISSIONS[0].decided_at,
  ...extra,
});

let server: Server | undefined;
const saved = {
  base: process.env.MARKETPLACE_BASE_URL,
  instance: process.env.MARKETPLACE_INSTANCE_TOKEN,
};

async function serve(submissions: object[]) {
  await stop();
  server = createStub({ submissions });
  await new Promise<void>((resolve) => server!.listen(0, "localhost", resolve));
  process.env.MARKETPLACE_BASE_URL = `http://localhost:${(server.address() as AddressInfo).port}`;
}
async function stop() {
  const running = server;
  server = undefined;
  if (running) await new Promise((resolve) => running.close(resolve));
}

function rowOf(root: HTMLElement, identity: string): HTMLTableRowElement {
  const row = [...root.querySelectorAll("tr")].find((tr) => tr.textContent?.includes(identity));
  expect(row, `no row for ${identity}`).toBeDefined();
  return row!;
}
function pillsOf(row: HTMLElement): string[] {
  return [...row.querySelectorAll('[data-slot="status-pill"]')].map((pill) => pill.textContent ?? "");
}

beforeEach(async () => {
  const actual = await vi.importActual<typeof import("@/lib/marketplace-credentials")>(
    "@/lib/marketplace-credentials",
  );
  mocks.identity = null;
  mocks.resolveToken.mockImplementation((identity) =>
    actual.resolveConsumerOrVendorMarketplaceTokenOrUndefined(identity as never),
  );
  process.env.MARKETPLACE_INSTANCE_TOKEN = "stub-instance";
});
afterEach(async () => {
  cleanup();
  await stop();
  mocks.resolveToken.mockReset();
  mocks.query = "";
  mocks.success.mockClear();
});
afterAll(() => {
  if (saved.base === undefined) delete process.env.MARKETPLACE_BASE_URL;
  else process.env.MARKETPLACE_BASE_URL = saved.base;
  if (saved.instance === undefined) delete process.env.MARKETPLACE_INSTANCE_TOKEN;
  else process.env.MARKETPLACE_INSTANCE_TOKEN = saved.instance;
});

describe("My extension submissions notice toasts", () => {
  const notices = [
    ["lower_than_published", "This version is lower than the published version. Your submission is saved and waits for approval."],
    ["too_large_for_zip", "Nobody can download this version as a ZIP file. Your submission is saved and waits for approval."],
    [
      "common_check_not_run",
      "The common check could not run, so this version was not checked. Your submission is saved and waits for approval.",
    ],
    [
      "common_check_findings",
      "The common check found problems in this version. Your submission is saved and waits for approval.",
    ],
  ];

  it.each(notices)("shows the static success message for %s", async (code, message) => {
    await serve([sent("pending")]);
    mocks.query = `notice=${code}`;
    render(await VendorSubmissionsPage());
    expect(mocks.success).toHaveBeenCalledTimes(1);
    expect(mocks.success).toHaveBeenCalledWith(message, expect.anything());
  });

  it("shows several notices together", async () => {
    await serve([sent("pending")]);
    mocks.query = notices.map(([code]) => `notice=${code}`).join("&");
    render(await VendorSubmissionsPage());
    expect(mocks.success.mock.calls.map(([message]) => message)).toEqual(notices.map(([, message]) => message));
  });

  // red-first-pin: ignores an unknown notice
  it("ignores an unknown notice", async () => {
    await serve([sent("pending")]);
    mocks.query = "notice=unknown";
    render(await VendorSubmissionsPage());
    expect(mocks.success).not.toHaveBeenCalled();
  });
});

// Main already lists these (the instance login): pins, not first-red tests.
// red-first-pin: pending: awaiting the reviewer
// red-first-pin: approved: the Approved pill
// red-first-pin: rejected: the Declined pill
// red-first-pin: an attached instance without the environment token lists
describe("My extension submissions lists a version sent for review (cinatra#6601)", () => {
  it("pending: awaiting the reviewer, and it can be withdrawn", async () => {
    await serve([sent("pending")]);
    const { container } = render(await VendorSubmissionsPage());
    const row = rowOf(container, "@acme/research-pending@1.2.3");
    expect(pillsOf(row)).toEqual(["Awaiting others"]);
    expect(row.textContent).toContain("Withdraw");
  });

  it("approved: the Approved pill, and nothing to withdraw", async () => {
    await serve([sent("approved", { promotion_state: "complete" })]);
    const { container } = render(await VendorSubmissionsPage());
    const row = rowOf(container, "@acme/research-approved@1.2.3");
    expect(pillsOf(row)).toEqual(["Approved"]);
    expect(row.textContent).not.toContain("Withdraw");
  });

  it("rejected: the Declined pill, and nothing to withdraw", async () => {
    await serve([sent("rejected", { decision_reason: "Missing license file." })]);
    const { container } = render(await VendorSubmissionsPage());
    const row = rowOf(container, "@acme/research-rejected@1.2.3");
    expect(pillsOf(row)).toEqual(["Declined"]);
    expect(row.textContent).not.toContain("Withdraw");
  });

  it("an attached instance without the environment token lists its submissions with its stored login", async () => {
    delete process.env.MARKETPLACE_INSTANCE_TOKEN;
    const identity = { instanceId: "inst-1", consumerAttachment: { marketplaceUsername: "acme" } };
    mocks.identity = identity;
    mocks.resolveToken.mockImplementation(() => "stored-login-token");
    await serve([sent("pending")]);

    const { container } = render(await VendorSubmissionsPage());

    expect(mocks.resolveToken).toHaveBeenCalledWith(identity);
    expect(container.textContent).not.toContain("Marketplace instance token is not configured.");
    expect(pillsOf(rowOf(container, "@acme/research-pending@1.2.3"))).toEqual(["Awaiting others"]);
  });
});
