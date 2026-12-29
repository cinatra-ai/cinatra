/**
 * THE ARTIFACT PAGE OF A TYPE THAT DECLARES A RECORD KIND (cinatra#8061).
 *
 * A made-up artifact type declares a made-up record kind. The page is rendered
 * as the server component it is, with its real read gate; what it mounts is read
 * off the display mount itself. The replaced seams are those of
 * `core-data-road-artifact-page.test.tsx`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement, ReactNode } from "react";

const h = vi.hoisted(() => ({
  readAccess: vi.fn(),
  readArtifactForDetail: vi.fn(),
  resolveArtifactDisplayMount: vi.fn(),
  isArtifactUnderOpenReview: vi.fn(async () => false),
  mounted: [] as Array<{ props?: { artifact?: { sourceUrl?: unknown } } }>,
}));

vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/generated/agent-bindings")>()),
  GENERATED_CORE_RECORD_TYPES: {
    ledger: "@acme/ledger-artifact:ledger",
    unlisted: "@acme/unlisted-artifact:row",
  },
}));
vi.mock("@/lib/artifacts/core-record-kinds", () => ({
  CORE_RECORD_KIND_ENTRIES: { ledger: { readAccess: h.readAccess } },
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => ({ user: { id: "u-1" }, session: { activeOrganizationId: "org-1" } })),
  requireActorContext: vi.fn(async () => ({ actorType: "human", userId: "u-1", organizationId: "org-1" })),
}));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((to: string) => {
    throw new Error(`REDIRECT:${to}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
}));
vi.mock("@/lib/artifacts/artifact-service", () => ({ readArtifactForDetail: h.readArtifactForDetail }));
vi.mock("@/lib/artifacts/artifact-read", () => ({
  resolveArtifactVersionForServe: vi.fn(() => null),
  resolveNonFileArtifactRevision: vi.fn(() => null),
}));
vi.mock("@/lib/artifacts/representation-store", () => ({
  resolveEditorRevisionId: vi.fn(async () => null),
  getRepresentationByIdForReplay: vi.fn(() => null),
}));
vi.mock("../review-surface-roads", () => ({
  hostArtifactContentBuilder: () => async () => ({ kind: "none" }),
}));
vi.mock("@/lib/authz/enforce", () => ({ can: vi.fn(() => false) }));
vi.mock("@cinatra-ai/agents/artifact-open-review-read", () => ({
  isArtifactUnderOpenReview: h.isArtifactUnderOpenReview,
}));
vi.mock("../renderer-resolution", () => ({ resolveArtifactDisplayMount: h.resolveArtifactDisplayMount }));
vi.mock("../artifact-display-mount", () => ({
  ArtifactDisplayMountPoint: (props: (typeof h.mounted)[number]) => {
    h.mounted.push(props);
    return <div data-testid="artifact-display-mount" />;
  },
}));
vi.mock("@/components/page-header", () => ({
  PageHeader: ({ title, actions }: { title?: string; actions?: ReactNode }) => (
    <header data-page-header={title}>{actions}</header>
  ),
}));
vi.mock("../read-denied-panel", () => ({ ArtifactReadDeniedPanel: () => <div data-testid="read-denied" /> }));

import ArtifactDetailPage from "../page";

const LEDGER = "@acme/ledger-artifact:ledger";
const UNLISTED = "@acme/unlisted-artifact:row";
const SOURCE = "https://source.example/ledgers/1";
const IDENTITY = { kind: "extension", extension: "@acme/ledger-artifact" };

function row(objectType: string): void {
  h.readArtifactForDetail.mockReturnValue({
    kind: "ok",
    artifact: {
      artifactId: "ledger-1",
      latestRepresentationRevisionId: null,
      objectType,
      artifactType: objectType,
      title: "Ledger",
      mime: "text/markdown",
      size: 128,
      originKind: "upload",
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
      ownerLevel: "organization",
      visibility: "organization",
      ownerId: null,
      organizationId: "org-1",
      projectId: null,
      eligibleExtensions: [],
      primaryExtension: "@acme/ledger-artifact",
      effectiveIdentity: IDENTITY,
      presentationIdentity: IDENTITY,
      presentationSuggestions: [],
      sourceUrl: SOURCE,
    },
  });
}

async function renderPage(): Promise<string> {
  return renderToStaticMarkup(
    (await ArtifactDetailPage({ params: Promise.resolve({ id: "ledger-1" }) })) as ReactElement,
  );
}

/** Nothing of the row is drawn: no display is resolved or mounted, and its
 *  reviews are not read. */
function expectNothingDrawn(): void {
  expect(h.mounted).toHaveLength(0);
  expect(h.resolveArtifactDisplayMount).not.toHaveBeenCalled();
  expect(h.isArtifactUnderOpenReview).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  h.readAccess.mockReset();
  h.mounted.length = 0;
  h.resolveArtifactDisplayMount.mockResolvedValue({
    dispatch: "semantic",
    kind: "build-map",
    slot: "detail",
    packageName: "@acme/ledger-artifact",
    generatedKey: "k",
  });
  row(LEDGER);
});

describe("the artifact page of a row whose type declares a record kind", () => {
  // red-first-expect: to be '/ledgers/ledger-1'
  it("mounts the display of an admitted record, with the record's own address", async () => {
    h.readAccess.mockResolvedValue({ access: "ok", pointer: { canonicalHref: "/ledgers/ledger-1" } });
    const html = await renderPage();
    expect(h.mounted).toHaveLength(1);
    expect(h.mounted[0]?.props?.artifact?.sourceUrl).toBe("/ledgers/ledger-1");
    expect(html).not.toContain(SOURCE);
  });

  // red-first-expect: to contain 'data-testid="read-denied"'
  it("draws the refusal and no artifact for a reader the record refuses", async () => {
    h.readAccess.mockResolvedValue({ access: "denied" });
    expect(await renderPage()).toContain('data-testid="read-denied"');
    expectNothingDrawn();
  });

  // red-first-expect: instead of rejecting
  it("is not found and draws no artifact where the record is not found", async () => {
    h.readAccess.mockResolvedValue({ access: "not-found" });
    await expect(renderPage()).rejects.toThrow("NOT_FOUND");
    expectNothingDrawn();
  });

  // red-first-expect: instead of rejecting
  it("draws no artifact where the record's access check cannot be read", async () => {
    h.readAccess.mockRejectedValue(new Error("store down"));
    await expect(renderPage()).rejects.toThrow("store down");
    expectNothingDrawn();
  });

  // red-first-expect: instead of rejecting
  it("draws no artifact where the declared kind is not on core's list", async () => {
    row(UNLISTED);
    await expect(renderPage()).rejects.toMatchObject({ name: "ArtifactTypeReadGateError" });
    expectNothingDrawn();
  });
});
