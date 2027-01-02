// @vitest-environment jsdom
//
// cinatra#6600: on an attached instance WITHOUT `MARKETPLACE_INSTANCE_TOKEN`,
// the My extension submissions page, withdraw and the approvals inbox use the
// instance's stored marketplace login; a token set in the environment still
// wins. The shipped client talks to a local stand-in that records the
// Authorization header; the stored login is a fake app password.
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

const h = vi.hoisted(() => ({
  identity: null as Record<string, unknown> | null,
  /** The stored row of the connection; null while the instance is not connected. */
  connection: null as string | null,
}));

vi.mock("@/lib/database", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/database")>();
  return {
    ...actual,
    readRawMetadataStringFromDatabase: (key: string) =>
      key === "marketplace_connection" ? h.connection : actual.readRawMetadataStringFromDatabase(key),
  };
});
vi.mock("@/lib/cli-api/route-guard", () => ({ authorizeCliRequest: async () => ({ ok: true }) }));

vi.mock("@/lib/instance-identity-store", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/instance-identity-store")>()),
  readInstanceIdentity: () => h.identity,
}));
vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("../submissions/catalog-sync-enqueue", () => ({
  enqueueCatalogSyncForApprovedSubmission: async () => undefined,
}));
vi.mock("@/components/layout/main", () => ({ Main: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/page-header", () => ({ PageHeader: ({ title }: { title: string }) => <h1>{title}</h1> }));
vi.mock("@/components/page-content", () => ({ PageContent: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("@/components/search-param-toast", () => ({ SearchParamToast: () => null }));
vi.mock("../submissions/withdraw-submission-button", () => ({
  WithdrawSubmissionButton: () => <span>Withdraw</span>,
}));

import VendorSubmissionsPage from "../submissions/page";
import { POST as cliSubmit } from "@/app/api/cli/extensions/submit/route";
import { marketplaceMySubmissionsContract } from "@/lib/approvals/sources/marketplace-my-submissions.contract";
import { invalidateMarketplaceApprovalCounts } from "@/lib/approvals/sources/marketplace-shared";
import { encryptSecret } from "@/lib/instance-secrets";
import { marketplaceIssuer } from "@/lib/marketplace-connection-client";
import { withdrawSubmissionAction } from "../submissions/actions";
import { hasInstanceToken, resolveInstanceToken } from "@/lib/approvals/sources/marketplace-shared";
import { withdrawMarketplaceSubmission } from "@/lib/approvals/marketplace-decision-helpers";
import { marketplaceMySubmissionsSource } from "@/lib/approvals/sources/marketplace-my-submissions";
import {
  FAKE_ENCRYPTION_KEY,
  PENDING_SUBMISSION,
  STORED_LOGIN_HEADER,
  attachedIdentity,
  registryOnlyIdentity,
  saveMarketplaceEnv,
  startMarketplaceStub,
  type MarketplaceStub,
} from "./stored-login-marketplace-stub";

let stub: MarketplaceStub;
let restoreEnv: () => void;

beforeEach(async () => {
  restoreEnv = saveMarketplaceEnv();
  delete process.env.MARKETPLACE_INSTANCE_TOKEN;
  process.env.CINATRA_ENCRYPTION_KEY = FAKE_ENCRYPTION_KEY;
  h.identity = attachedIdentity();
  h.connection = null;
  invalidateMarketplaceApprovalCounts();
  stub = await startMarketplaceStub();
});

afterEach(async () => {
  cleanup();
  await stub.stop();
  restoreEnv();
});

const ADMIN_VIEWER = { userId: "admin-1", orgId: "org-1", isAdmin: true };

describe("My extension submissions page (submissions/page.tsx)", () => {
  it("lists the instance's submissions with the stored login when no env token is set", async () => {
    const { container } = render(await VendorSubmissionsPage());
    expect(container.textContent).toContain(PENDING_SUBMISSION.target_final_identity);
    expect(container.textContent).not.toContain("not configured");
    expect(stub.calls.map((c) => [c.tool, c.authorization])).toEqual([
      ["cinatra-extension-submission-list-self", STORED_LOGIN_HEADER],
    ]);
  });

  // red-first-pin: uses the env token instead when MARKETPLACE_INSTANCE_TOKEN is set
  it("uses the env token instead when MARKETPLACE_INSTANCE_TOKEN is set", async () => {
    process.env.MARKETPLACE_INSTANCE_TOKEN = "fake-env-instance-token";
    render(await VendorSubmissionsPage());
    expect(stub.calls.map((c) => c.authorization)).toEqual(["Bearer fake-env-instance-token"]);
  });

  // red-first-pin: still says the token is not configured on an instance with no login at all
  it("still says the token is not configured on an instance with no login at all", async () => {
    h.identity = null;
    const { container } = render(await VendorSubmissionsPage());
    expect(container.textContent).toContain("Marketplace instance token is not configured.");
    expect(stub.calls).toEqual([]);
  });
});

describe("withdraw (submissions/actions.ts)", () => {
  it("withdraws a pending submission with the stored login", async () => {
    const form = new FormData();
    form.set("submission_id", PENDING_SUBMISSION.submission_id);
    await expect(withdrawSubmissionAction(form)).rejects.toThrow(
      "REDIRECT:/configuration/marketplace/submissions?ok=withdraw",
    );
    expect(stub.calls).toEqual([
      {
        tool: "cinatra-extension-submission-withdraw",
        authorization: STORED_LOGIN_HEADER,
        args: { submission_id: PENDING_SUBMISSION.submission_id },
      },
    ]);
  });
});

describe("approvals inbox, the instance's own submissions", () => {
  it("the instance token resolves to the stored login when no env token is set", () => {
    expect(hasInstanceToken()).toBe(true);
    expect(resolveInstanceToken()).toBe(STORED_LOGIN_HEADER);
  });

  it("never resolves the private registry credential of an unattached instance", async () => {
    h.identity = registryOnlyIdentity();
    expect(resolveInstanceToken()).toBeUndefined();
    expect(hasInstanceToken()).toBe(false);
    const { container } = render(await VendorSubmissionsPage());
    expect(container.textContent).toContain("Marketplace instance token is not configured.");
    expect(stub.calls).toEqual([]);
  });

  // red-first-pin: an env token still takes precedence
  it("an env token still takes precedence", () => {
    process.env.MARKETPLACE_INSTANCE_TOKEN = "fake-env-instance-token";
    expect(resolveInstanceToken()).toBe("fake-env-instance-token");
  });

  it("shows the instance's own pending submissions", async () => {
    const out = await marketplaceMySubmissionsSource.fetchMine!(ADMIN_VIEWER);
    expect(out.availability).toBe("ready");
    expect(out.rows.map((r) => r.id)).toEqual([PENDING_SUBMISSION.submission_id]);
    expect(stub.calls.map((c) => c.authorization)).toEqual([STORED_LOGIN_HEADER]);
  });

  it("withdraws from the inbox with the stored login", async () => {
    const result = await withdrawMarketplaceSubmission(
      { action: "withdraw", rowId: PENDING_SUBMISSION.submission_id } as never,
      ADMIN_VIEWER,
    );
    expect(result).toEqual({ ok: true });
    expect(stub.calls.map((c) => [c.tool, c.authorization])).toEqual([
      ["cinatra-extension-submission-withdraw", STORED_LOGIN_HEADER],
    ]);
  });
});

describe("a connected instance submits and lists with the key of its connection", () => {
  // Built from parts: a key of the marketplace's form, made up.
  const KEY = ["cmk", "11111111-1111-4111-8111-111111111111", "0".repeat(64)].join("_");
  const withKey = `Bearer ${KEY}`;

  /** The stored row, sealed for the marketplace of the stub; `active` false leaves the key waiting. */
  function connect({ active = true } = {}) {
    const sealed = encryptSecret(KEY, `marketplace.connection.key ${marketplaceIssuer()}`);
    const stored = { connectionId: "c", keyCiphertext: sealed.ciphertext, keyIv: sealed.iv, keyAlgo: "aes-256-gcm" };
    h.connection = JSON.stringify({ active: active ? stored : null, pending: active ? null : stored, replaced: [] });
  }

  const submit = () =>
    cliSubmit(
      new Request("http://localhost/api/cli/extensions/submit", {
        method: "POST",
        body: JSON.stringify({
          namespace: "@acme",
          extension_name: "widget",
          version: "1.0.0",
          artifact_digest_sha256: "a".repeat(64),
          artifact_size_bytes: 3,
          tarball_base64: "YWJj",
        }),
      }),
    );

  const authorizations = () => stub.calls.map((c) => [c.tool, c.authorization]);

  it("the page, the inbox, its count and the command line send the key, also with no stored login", async () => {
    h.identity = null;
    connect();
    render(await VendorSubmissionsPage());
    const inbox = await marketplaceMySubmissionsSource.fetchMine!(ADMIN_VIEWER);
    expect(inbox.rows.map((r) => r.id)).toEqual([PENDING_SUBMISSION.submission_id]);
    expect(marketplaceMySubmissionsSource.sectionConfigured!(ADMIN_VIEWER, "mine")).toBe(true);
    expect(await marketplaceMySubmissionsContract.counts(ADMIN_VIEWER)).toEqual({ inbox: 0, mine: 1 });
    expect((await submit()).status).toBe(200);
    expect(authorizations()).toEqual([
      ["cinatra-extension-submission-list-self", withKey],
      ["cinatra-extension-submission-list-self", withKey],
      ["cinatra-extension-submission-list-self", withKey],
      ["cinatra-extension-submit-for-review", withKey],
    ]);
  });

  it("withdraws with the stored login, as before", async () => {
    connect();
    const form = new FormData();
    form.set("submission_id", PENDING_SUBMISSION.submission_id);
    await expect(withdrawSubmissionAction(form)).rejects.toThrow("ok=withdraw");
    expect(authorizations()).toEqual([["cinatra-extension-submission-withdraw", STORED_LOGIN_HEADER]]);
  });

  it("calls nothing with another login while the connection cannot be used", async () => {
    connect({ active: false });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(await VendorSubmissionsPage());
    expect(container.textContent).toContain("The stored marketplace login could not be read.");
    await expect(marketplaceMySubmissionsSource.fetchMine!(ADMIN_VIEWER)).rejects.toThrow("cannot be used");
    expect(marketplaceMySubmissionsSource.sectionConfigured!(ADMIN_VIEWER, "mine")).toBe(true);
    expect(await marketplaceMySubmissionsContract.counts(ADMIN_VIEWER)).toEqual({ inbox: 0, mine: 0 });
    const answer = await submit();
    expect([answer.status, await answer.json()]).toEqual([502, { error: "The marketplace submit failed." }]);
    expect(stub.calls).toEqual([]);
    errSpy.mockRestore();
  });
});
