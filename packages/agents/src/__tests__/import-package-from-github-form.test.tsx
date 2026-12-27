// @vitest-environment jsdom
/**
 * The Upload Extension screen's GITHUB tab (cinatra#3204 leg 3 — criteria 6, 7,
 * 10, 11, 17 — and the fix leg that removed the connection precondition).
 *
 * THE MAINTAINER'S RULING, in their words: "Anyone can download a ZIP of
 * origin/main of a repo or a ZIP of a release — no need to be logged in at
 * GitHub. The user provides that link and Cinatra gets the ZIP."
 *
 * The claims: a public repository link resolves and offers the import with NO
 * GitHub connection anywhere in sight; the resolved repository names the ref and
 * the archive that will be fetched; a link the anonymous download cannot serve
 * is refused on the toast with the road's own reason; the scope question is the
 * store's own panel; and the old public-only visibility claim and the second
 * ownership editor are gone.
 */
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const routerState = vi.hoisted(() => ({ push: vi.fn() as ReturnType<typeof vi.fn> }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: routerState.push }) }));
// next/link -> a plain anchor built without JSX, the same way the sibling
// suites mock it (src/components/extensions/agent-all-card.test.tsx), so the
// rendered href stays assertable without a raw JSX anchor.
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
  } & React.AnchorHTMLAttributes<HTMLAnchorElement>) =>
    React.createElement("a", { href, ...rest }, children),
}));

const actions = vi.hoisted(() => ({
  previewSuppliedRepositoryAction: vi.fn(),
  installSuppliedRepositoryAction: vi.fn(),
}));
vi.mock("../supplied-install-actions", () => actions);

const toastState = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn() }));
vi.mock("@/lib/cinatra-toast", () => ({ toast: toastState }));

import { ImportPackageFromRepositoryForm } from "../upload-repository-link-form";

const INSTALL_SCOPE = {
  installTargets: [
    { value: "workspace", label: "Workspace: All", level: "workspace" as const, id: "org-1", disabled: false },
    { value: "org:org-1", label: "Acme", level: "organization" as const, id: "org-1", disabled: false },
  ],
  ownerEntityNames: { "org:org-1": "Acme" },
  activeOrgId: "org-1",
  availability: { state: "ready" as const, defaultValue: "workspace" },
};

const SHA = "b".repeat(40);

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the GitHub tab asks for a LINK, never for a connection", () => {
  it("offers the import for a public repository link with no GitHub connection", async () => {
    actions.previewSuppliedRepositoryAction.mockResolvedValue({
      ok: true,
      preview: {
        kind: "connector",
        packageName: "@acme/thing-connector",
        version: "2.1.0",
        contentDigest: "a".repeat(64),
        resolvedSha: SHA,
        repo: "acme/thing",
        ref: "main",
        archiveUrl: "https://codeload.github.com/acme/thing/zip/main",
      },
    });
    render(<ImportPackageFromRepositoryForm installScope={INSTALL_SCOPE} />);

    // Nothing gates the form: no precondition alert, and Submit is live as soon
    // as a link is typed.
    expect(screen.queryByTestId("github-upload-precondition")).toBeNull();
    fireEvent.change(screen.getByLabelText("Repository URL"), {
      target: { value: "https://github.com/acme/thing" },
    });
    expect((screen.getByTestId("github-upload-submit") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("github-upload-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("upload-resolved-kind").textContent).toBe("Connector");
    });
    expect(screen.getByTestId("extension-install-panel-body")).toBeTruthy();
    expect(screen.getByTestId("extension-install-panel-submit")).toBeTruthy();
  });

  it("shows the repository, the ref and the archive it will fetch", async () => {
    actions.previewSuppliedRepositoryAction.mockResolvedValue({
      ok: true,
      preview: {
        kind: "skill",
        packageName: "@acme/thing-skill",
        version: "1.0.0",
        contentDigest: "a".repeat(64),
        resolvedSha: SHA,
        repo: "acme/thing",
        ref: "v1.2.3",
        archiveUrl: "https://codeload.github.com/acme/thing/zip/refs/tags/v1.2.3",
      },
    });
    render(<ImportPackageFromRepositoryForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(screen.getByLabelText("Repository URL"), {
      target: { value: "https://github.com/acme/thing/releases/tag/v1.2.3" },
    });
    fireEvent.click(screen.getByTestId("github-upload-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("upload-resolved-source")).toBeTruthy();
    });
    const source = screen.getByTestId("upload-resolved-source").textContent ?? "";
    expect(source).toContain("acme/thing");
    expect(source).toContain("v1.2.3");
    expect(source).toContain("https://codeload.github.com/acme/thing/zip/refs/tags/v1.2.3");
    expect(screen.getByTestId("upload-pinned-sha").textContent).toContain(SHA);
  });

  it("refuses a link the anonymous download cannot serve, naming the reason on the toast", async () => {
    actions.previewSuppliedRepositoryAction.mockResolvedValue({
      ok: false,
      error:
        "GitHub served no archive for acme/private-thing (HTTP 404). This instance downloads the archive anonymously, so a private repository cannot be read.",
    });
    render(<ImportPackageFromRepositoryForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(screen.getByLabelText("Repository URL"), {
      target: { value: "https://github.com/acme/private-thing" },
    });
    fireEvent.click(screen.getByTestId("github-upload-submit"));

    await waitFor(() => {
      expect(toastState.error).toHaveBeenCalledWith(expect.stringContaining("HTTP 404"));
    });
    expect(toastState.error).toHaveBeenCalledWith(
      expect.stringContaining("downloads the archive anonymously"),
    );
    expect(screen.queryByTestId("extension-install-panel-body")).toBeNull();
  });

  it("no longer promises public-only repositories, and asks for ownership only once", () => {
    render(<ImportPackageFromRepositoryForm installScope={INSTALL_SCOPE} />);
    expect(screen.queryByText(/Public github\.com repositories only/)).toBeNull();
    expect(screen.queryByText(/Configure access & ownership/)).toBeNull();
  });
});

/**
 * THE PIN (cinatra#3204): what pressing Install now on the resolved panel
 * sends. The submission carries the LINK the person typed, the branch name the
 * preview proved and the commit it pinned — never the resolved package name,
 * which is not a repository reference and is refused as one.
 */
describe("the resolved panel installs what the person typed, not the name it resolved", () => {
  it("sends the link, the proven branch name and the pinned commit", async () => {
    actions.previewSuppliedRepositoryAction.mockResolvedValue({
      ok: true,
      preview: {
        kind: "skill",
        packageName: "@cinatra-ai/web-research-skill",
        version: "0.1.0",
        contentDigest: "a".repeat(64),
        resolvedSha: SHA,
        repo: "cinatra-ai/web-research-skill",
        ref: "main",
        archiveUrl: "https://codeload.github.com/cinatra-ai/web-research-skill/zip/main",
      },
    });
    actions.installSuppliedRepositoryAction.mockResolvedValue({
      ok: true,
      kind: "skill",
      packageName: "@cinatra-ai/web-research-skill",
      version: "0.1.0",
      observable: { label: "Skills", href: "/configuration/extensions" },
    });

    render(<ImportPackageFromRepositoryForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(screen.getByLabelText("Repository URL"), {
      target: { value: "https://github.com/cinatra-ai/web-research-skill" },
    });
    fireEvent.click(screen.getByTestId("github-upload-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("extension-install-panel-submit")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("extension-install-panel-submit"));

    await waitFor(() => {
      expect(actions.installSuppliedRepositoryAction).toHaveBeenCalled();
    });
    const sent = actions.installSuppliedRepositoryAction.mock.calls[0]?.[0] as {
      repoUrl: string;
      ref: string;
      pin: { resolvedSha: string; contentDigest: string };
    };
    expect(sent.repoUrl).toBe("https://github.com/cinatra-ai/web-research-skill");
    expect(sent.ref).toBe("main");
    expect(sent.pin.resolvedSha).toBe(SHA);
    // The resolved package name is never sent as the thing to install from.
    expect(JSON.stringify(sent)).not.toContain("@cinatra-ai/web-research-skill");
  });

  // red-first-expect: to contain 'Replace version 0.1.0 with 0.2.0?'
  it("asks before it replaces the installed version, and sends the answer with the same link (cinatra#5567)", async () => {
    actions.previewSuppliedRepositoryAction.mockResolvedValue({
      ok: true,
      preview: {
        kind: "skill",
        packageName: "@acme/thing-skill",
        version: "0.2.0",
        contentDigest: "a".repeat(64),
        resolvedSha: SHA,
        repo: "acme/thing-skill",
        ref: "main",
        archiveUrl: "https://codeload.github.com/acme/thing-skill/zip/main",
      },
    });
    actions.installSuppliedRepositoryAction
      .mockResolvedValueOnce({
        ok: false,
        stage: "replace",
        error: "asked",
        question: { installedVersion: "0.1.0", uploadedVersion: "0.2.0", contentDigest: "a".repeat(64) },
      })
      .mockResolvedValueOnce({
        ok: true,
        kind: "skill",
        packageName: "@acme/thing-skill",
        version: "0.2.0",
        replacedVersion: "0.1.0",
        observable: { label: "See it in the skills catalog", href: "/skills" },
      });

    render(<ImportPackageFromRepositoryForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(screen.getByLabelText("Repository URL"), {
      target: { value: "https://github.com/acme/thing-skill" },
    });
    fireEvent.click(screen.getByTestId("github-upload-submit"));
    await waitFor(() => expect(screen.getByTestId("extension-install-panel-submit")).toBeTruthy());
    fireEvent.click(screen.getByTestId("extension-install-panel-submit"));
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")?.textContent ?? "").toContain(
        "Replace version 0.1.0 with 0.2.0?",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));

    await waitFor(() => expect(routerState.push).toHaveBeenCalledWith("/skills"));
    const [first, second] = actions.installSuppliedRepositoryAction.mock.calls.map(([input]) => input);
    expect(second).toEqual({
      ...first,
      replace: { installedVersion: "0.1.0", contentDigest: "a".repeat(64) },
    });
  });
});

describe("the question names what the kind has (cinatra#5567)", () => {
  const question = async (kind: string) => {
    actions.previewSuppliedRepositoryAction.mockResolvedValue({
      ok: true,
      preview: {
        kind,
        packageName: `@acme/thing-${kind}`,
        version: "0.2.0",
        contentDigest: "a".repeat(64),
        resolvedSha: SHA,
        repo: `acme/thing-${kind}`,
        ref: "main",
        archiveUrl: `https://codeload.github.com/acme/thing-${kind}/zip/main`,
      },
    });
    actions.installSuppliedRepositoryAction.mockResolvedValueOnce({
      ok: false,
      stage: "replace",
      error: "asked",
      question: { installedVersion: "0.1.0", uploadedVersion: "0.2.0", contentDigest: "a".repeat(64) },
    });
    render(<ImportPackageFromRepositoryForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(screen.getByLabelText("Repository URL"), {
      target: { value: `https://github.com/acme/thing-${kind}` },
    });
    fireEvent.click(screen.getByTestId("github-upload-submit"));
    await waitFor(() => expect(screen.getByTestId("extension-install-panel-submit")).toBeTruthy());
    fireEvent.click(screen.getByTestId("extension-install-panel-submit"));
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")?.textContent ?? "").toContain(
        "Replace version 0.1.0 with 0.2.0?",
      ),
    );
    return screen.getByRole("alertdialog").textContent ?? "";
  };

  // red-first-expect: to contain 'Replace version 0.1.0 with 0.2.0?'
  it("says that the runs of an agent stay", async () => {
    expect(await question("agent")).toContain(
      "0.1.0 is installed. Who can use it, its settings and its runs stay as they are. If 0.2.0 cannot be installed, 0.1.0 stays installed.",
    );
  });

  for (const kind of ["skill", "connector", "artifact"]) {
    // red-first-expect: to contain 'Replace version 0.1.0 with 0.2.0?'
    it(`speaks of no runs where the kind has none: ${kind}`, async () => {
      const text = await question(kind);
      expect(text).toContain(
        "0.1.0 is installed. Who can use it and its settings stay as they are. If 0.2.0 cannot be installed, 0.1.0 stays installed.",
      );
      expect(text).not.toContain("runs");
    });
  }
});

describe("the resolved package is read whole in a narrow window (cinatra#5567)", () => {
  // red-first-expect: to include 'wrap-anywhere'
  it("wraps the name and the pinned commit instead of cutting them", async () => {
    const preview = {
      kind: "agent" as const,
      packageName: "@acme/thing-agent",
      version: "1.0.0",
      contentDigest: "a".repeat(64),
      resolvedSha: SHA,
      repo: "acme/thing-agent",
      ref: "main",
      archiveUrl: "https://codeload.github.com/acme/thing-agent/zip/main",
    };
    render(
      <ImportPackageFromRepositoryForm installScope={INSTALL_SCOPE} harness={{ initialPreview: preview }} />,
    );
    const name = Array.from(screen.getByTestId("upload-resolved-name").classList);
    const pinned = Array.from(screen.getByTestId("upload-pinned-sha").classList);
    expect(pinned).toContain("wrap-anywhere");
    expect(name).toContain("wrap-anywhere");
    expect(name).not.toContain("truncate");
  });
});

/**
 * THE DRAWN DESCRIPTION OF THE REPOSITORY FIELD (cinatra#3576; design spec
 * Extensions §VIII, the clause headed "The repository field.").
 *
 * The drawing gives that description with an ASCII HYPHEN-MINUS between
 * "artifact package" and "the repository page". The constant below is quoted
 * from the DRAWING and never copied out of the product file: a constant taken
 * from the source would pass on the defect it is meant to catch.
 */
const DRAWN_REPOSITORY_FIELD_DESCRIPTION =
  "A link to a public github.com repository holding an agent, skill, connector or artifact package - the repository page, a branch, a release page, or the archive ZIP link. The archive is downloaded without signing in to GitHub. The package declares its own kind; this instance reads it from the archive.";

/** The attributes the shared description primitive gives its node, and no others. */
const PRIMITIVE_DESCRIPTION_ATTRIBUTES = ["class", "data-slot"];

const EM_DASH = "—";

describe("the repository field's description reads the drawing's sentence", () => {
  it("draws the drawn sentence character for character, with no em dash in it", () => {
    const { container } = render(<ImportPackageFromRepositoryForm installScope={INSTALL_SCOPE} />);

    // The node is found by the shared description primitive's own `data-slot`
    // value and by the sentence's own opening words — never by a line number,
    // and never by the character under repair.
    const descriptions = Array.from(container.querySelectorAll('[data-slot="field-description"]'));
    const description = descriptions.find((node) =>
      (node.textContent ?? "").startsWith("A link to a public github.com repository"),
    );
    expect(description, "the Repository URL field draws its own description").toBeTruthy();
    const text = description!.textContent ?? "";

    // The drawing's sentence, character for character.
    expect(text).toBe(DRAWN_REPOSITORY_FIELD_DESCRIPTION);
    // ...which means not one em dash anywhere in it.
    expect(text).not.toContain(EM_DASH);
    expect(text.split(EM_DASH).length - 1).toBe(0);

    // The drawn node keeps the shape the drawing and the primitive give it: ONE
    // text-only node, holding no child element, carrying exactly the attributes
    // the primitive already gives it and not one of its own.
    expect(description!.children).toHaveLength(0);
    expect(description!.childNodes).toHaveLength(1);
    expect(description!.childNodes[0]!.nodeType).toBe(Node.TEXT_NODE);
    expect(description!.getAttributeNames().slice().sort()).toEqual(
      PRIMITIVE_DESCRIPTION_ATTRIBUTES,
    );
  });
});
