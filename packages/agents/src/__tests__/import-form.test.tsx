// @vitest-environment jsdom
/**
 * The Upload Extension screen's FILE tab (cinatra#3204 leg 3 — criteria 1, 4, 5,
 * 11, 17, and the screen half of CELL1 / CELL5).
 *
 * REPLACES the agent-only state-machine test this file used to hold. That test
 * asserted a form that no longer exists: a name-override field, an "Upload
 * (.zip)" button, an agent-shaped preview and a run-visibility checkbox picker.
 * Preserving it would have meant preserving the agent-only road, which is the
 * bug this issue fixes.
 *
 * The REAL dropzone, the REAL archive reader and the REAL store install panel
 * render; only the server actions, the router and the toast are mocked — so the
 * assertion "the store's own panel is what is mounted" is made against the real
 * component, not a stand-in.
 */
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createZipBuffer } from "../zip-helpers";

const routerState = vi.hoisted(() => ({ push: vi.fn() as ReturnType<typeof vi.fn> }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: routerState.push }) }));

const actions = vi.hoisted(() => ({
  installSuppliedArchiveAction: vi.fn(async () => ({
    ok: true as const,
    kind: "artifact" as const,
    packageName: "@acme/thing-artifact",
    version: "1.0.0",
    observable: { label: "See it in installed extensions", href: "/configuration/extensions" },
  })),
  // The upload-consent lookup the form makes once a kind is known. Null here:
  // an artifact package is never asked, and this suite is about the kind road.
  readSuppliedUploadConsentPromptAction: vi.fn(async () => null),
}));
vi.mock("../supplied-install-server-actions", () => actions);

// The File tab posts the ZIP to the upload route (cinatra#7230). This stands in
// for it and hands the choices and the file of the request to the mock the tests read.
vi.stubGlobal("fetch", async (_address: string, init: RequestInit) => {
  const header = (init.headers as Record<string, string>)["x-extension-install"]!;
  const upload = actions.installSuppliedArchiveAction as unknown as (choices: unknown) => Promise<unknown>;
  const zipBase64 = Buffer.from(init.body as ArrayBuffer).toString("base64");
  return Response.json(await upload({ ...JSON.parse(decodeURIComponent(header)), zipBase64 }));
});

const toastState = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("@/lib/cinatra-toast", () => ({ toast: toastState }));

import { classifyExtensionTrust, UntrustedInstallRefusedError } from "@/lib/extension-trust";

import { adminFacingSuppliedInstallRefusal } from "../supplied-install-refusal-copy";
import { ImportAgentForm } from "../import-form";

/**
 * The execution boundary's refusal as it reaches the screen: the classifier's
 * verdict words, composed by the refusal the pipeline raises, wrapped by the
 * activator's supplied-row reason token and the dispatcher's non-finalized-row
 * sentence — built from the real chain so a reword upstream fails this suite
 * instead of leaving it testing a message nobody throws.
 */
function trustGateRefusalAsTheServerAnswersIt(packageName: string): string {
  const raw =
    `install of ${packageName} did not finalize the real-integrity pipeline ` +
    `(supplied-install-failed:${new UntrustedInstallRefusedError(
      packageName,
      "1.0.0",
      classifyExtensionTrust({
        packageName,
        registryUrl: "supplied:operator",
        integrityVerified: true,
        persistedTrustDecision: true,
        trustedActivationHosts: [],
        allowMarketplaceBootstrapTrust: false,
      }).reason,
      "install",
    ).message}) — the package is not anchorable; the placeholder install row was ` +
    `rolled back so a re-install re-runs the pipeline.`;
  return adminFacingSuppliedInstallRefusal(raw) ?? raw;
}

const INSTALL_SCOPE = {
  installTargets: [
    { value: "workspace", label: "Workspace: All", level: "workspace" as const, id: "org-1", disabled: false },
    { value: "admin", label: "Workspace: Admins only", level: "admin" as const, id: "org-1", disabled: false },
    { value: "org:org-1", label: "Acme", level: "organization" as const, id: "org-1", disabled: false },
  ],
  ownerEntityNames: { "org:org-1": "Acme" },
  activeOrgId: "org-1",
  availability: { state: "ready" as const, defaultValue: "workspace" },
};

function zipFile(entries: { name: string; content: string }[], fileName = "fixture.zip"): File {
  const buf = createZipBuffer(entries);
  return new File([new Uint8Array(buf)], fileName, { type: "application/zip" });
}

function artifactZip(): File {
  return zipFile([
    {
      name: "package.json",
      content: JSON.stringify({
        name: "@acme/thing-artifact",
        version: "1.0.0",
        cinatra: { kind: "artifact" },
      }),
    },
    { name: "cinatra/artifact.json", content: JSON.stringify({ accepts: [] }) },
  ]);
}

function agentZip(): File {
  return zipFile([
    {
      name: "package.json",
      content: JSON.stringify({
        name: "@acme/thing-agent",
        version: "1.0.0",
        cinatra: { kind: "agent" },
      }),
    },
    {
      name: "cinatra/oas.json",
      content: JSON.stringify({
        component_type: "Flow",
        agentspec_version: "26.1.0",
        name: "Thing Agent",
      }),
    },
  ], "agent.zip");
}

function skillZip(): File {
  return zipFile([
    {
      name: "package.json",
      content: JSON.stringify({
        name: "@acme/thing-skill",
        version: "1.0.0",
        cinatra: { kind: "skill" },
      }),
    },
    {
      name: "skills/one/SKILL.md",
      content: "---\nname: one\ndescription: One skill.\n---\nbody",
    },
  ], "skill.zip");
}

function workflowZip(): File {
  return zipFile([
    {
      name: "package.json",
      content: JSON.stringify({
        name: "@acme/retired",
        version: "1.0.0",
        cinatra: { kind: "workflow" },
      }),
    },
  ], "retired.zip");
}

function fileInput(): HTMLInputElement {
  const input = document.querySelector('input[type="file"]');
  if (!input) throw new Error("file input not rendered");
  return input as HTMLInputElement;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the File tab takes any kind and asks for its scope", () => {
  it("shows the picker and no scope panel before a package is supplied", () => {
    render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
    expect(screen.getByText("Select an extension package")).toBeTruthy();
    expect(screen.queryByTestId("upload-install-scope")).toBeNull();
  });

  it("reads an ARTIFACT package and mounts the store's own install panel (criteria 1, 11)", async () => {
    render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(fileInput(), { target: { files: [artifactZip()] } });

    await waitFor(() => {
      expect(screen.getByTestId("upload-resolved-kind").textContent).toBe("Artifact");
    });
    expect(screen.getByText("@acme/thing-artifact")).toBeTruthy();
    // The STORE's panel, by its own stable hooks — not a second implementation.
    const panel = screen.getByTestId("extension-install-panel-body");
    expect(panel.getAttribute("data-availability")).toBe("ready");
    expect(screen.getByTestId("extension-install-panel-picker")).toBeTruthy();
    expect(screen.getByTestId("extension-install-panel-submit")).toBeTruthy();
    expect(screen.getByTestId("extension-install-panel-cancel")).toBeTruthy();
  });

  it("refuses a retired-kind archive through the toast surface, with no panel (criterion 1, CELL5)", async () => {
    render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(fileInput(), { target: { files: [workflowZip()] } });

    await waitFor(() => {
      expect(toastState.error).toHaveBeenCalled();
    });
    expect(String(toastState.error.mock.calls[0]?.[0])).toMatch(/retired extension kind/);
    expect(screen.queryByTestId("upload-install-scope")).toBeNull();
    expect(actions.installSuppliedArchiveAction).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // "Errors are a toast, never inline" is a rule about WHERE, and a refusal
  // drawn in two places breaks it just as surely as one drawn in the wrong
  // place. The drop handler already sends the refusal to the toast surface; the
  // file card must not repeat it, so the assertion is made on the card AND on
  // the whole document: exactly one copy of that sentence exists on the screen,
  // and it is not in the card.
  // -------------------------------------------------------------------------
  it("draws the refusal on the toast surface ONLY — the file card never repeats it", async () => {
    render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(fileInput(), { target: { files: [workflowZip()] } });

    await waitFor(() => {
      expect(toastState.error).toHaveBeenCalled();
    });
    const refusal = String(toastState.error.mock.calls[0]?.[0]);
    expect(refusal).toMatch(/retired extension kind/);

    // The card is still there (the file was selected and it failed) — it just
    // says nothing about why.
    const card = screen.getByText("retired.zip").closest("li");
    expect(card).toBeTruthy();
    expect(card?.textContent ?? "").not.toContain("retired extension kind");
    expect(document.body.textContent ?? "").not.toContain(refusal);
  });

  it("asks the scope question ONCE — the run-visibility picker is gone (criterion 17)", async () => {
    render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(fileInput(), { target: { files: [artifactZip()] } });
    await waitFor(() => {
      expect(screen.getByTestId("upload-install-scope")).toBeTruthy();
    });
    expect(screen.queryByText(/Choose which scopes can access the uploaded extension/)).toBeNull();
    expect(screen.queryByText(/Configure access & ownership/)).toBeNull();
    expect(screen.queryByLabelText(/Name override/)).toBeNull();
  });

  it("Cancel discards the selection and returns to the picker", async () => {
    render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(fileInput(), { target: { files: [artifactZip()] } });
    await waitFor(() => {
      expect(screen.getByTestId("upload-install-scope")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("extension-install-panel-cancel"));
    await waitFor(() => {
      expect(screen.getByText("Select an extension package")).toBeTruthy();
    });
    expect(screen.queryByTestId("upload-install-scope")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// WHERE A COMPLETED INSTALL TAKES THE OPERATOR (cinatra#3204 criterion 21).
//
// Every kind's install ends somewhere the kind can actually be SEEN, and the
// screen goes there. Asserted per kind because the three kinds are listed on
// three different surfaces and a single artifact-shaped test proves nothing
// about the other two.
// ---------------------------------------------------------------------------
describe("a completed install navigates to where the kind lives", () => {
  const CASES = [
    {
      kind: "agent" as const,
      zip: agentZip,
      packageName: "@acme/thing-agent",
      label: "See it in the agents list",
      href: "/agents",
    },
    {
      kind: "skill" as const,
      zip: skillZip,
      packageName: "@acme/thing-skill",
      label: "See it in the skills catalog",
      href: "/skills",
    },
    {
      kind: "artifact" as const,
      zip: artifactZip,
      packageName: "@acme/thing-artifact",
      label: "See it in installed extensions",
      href: "/configuration/extensions",
    },
  ];

  for (const testCase of CASES) {
    it(`a ${testCase.kind} package lands on ${testCase.href}`, async () => {
      actions.installSuppliedArchiveAction.mockResolvedValueOnce({
        ok: true,
        kind: testCase.kind,
        packageName: testCase.packageName,
        version: "1.0.0",
        observable: { label: testCase.label, href: testCase.href },
      } as never);

      render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
      fireEvent.change(fileInput(), { target: { files: [testCase.zip()] } });
      await waitFor(() => {
        expect(screen.getByTestId("extension-install-panel-submit")).toBeTruthy();
      });
      fireEvent.click(screen.getByTestId("extension-install-panel-submit"));

      await waitFor(() => {
        expect(routerState.push).toHaveBeenCalledWith(testCase.href);
      });
      expect(toastState.error).not.toHaveBeenCalled();
    });
  }

  // -------------------------------------------------------------------------
  // A REFUSAL OF THE EXECUTION BOUNDARY'S PATH, AS THE SCREEN DRAWS IT. The
  // toast is the only surface it appears on, and what appears there is one short
  // sentence: a paragraph of install-chain diagnostics grows the toast until the
  // admin reads nothing at all.
  // -------------------------------------------------------------------------
  it("draws the execution boundary's refusal as ONE short sentence, and only on the toast", async () => {
    actions.installSuppliedArchiveAction.mockResolvedValueOnce({
      ok: false,
      error: trustGateRefusalAsTheServerAnswersIt("@acme/thing-agent"),
    } as never);
    render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(fileInput(), { target: { files: [agentZip()] } });
    await waitFor(() => {
      expect(screen.getByTestId("extension-install-panel-submit")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("extension-install-panel-submit"));

    await waitFor(() => {
      expect(toastState.error).toHaveBeenCalled();
    });
    const shown = String(toastState.error.mock.calls[0]?.[0]);
    expect(shown.length).toBeLessThan(160);
    expect(shown).not.toMatch(/supplied-install-failed/);
    expect(shown).not.toMatch(/install-op journal|host-port grant|materialized bytes/i);
    expect(shown).not.toMatch(/activation host/i);
    expect(shown.match(/[.!?]/g) ?? []).toHaveLength(1);

    // The toast surface and nowhere else: the card never repeats it, and the
    // panel is exactly as the admin left it.
    expect(document.body.textContent ?? "").not.toContain(shown);
    expect(routerState.push).not.toHaveBeenCalled();
    expect(screen.getByTestId("extension-install-panel-picker")).toBeTruthy();
  });

  it("a refusal toasts and never navigates — the panel keeps the selection", async () => {
    actions.installSuppliedArchiveAction.mockResolvedValueOnce({
      ok: false,
      error: "nope",
    } as never);
    render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(fileInput(), { target: { files: [agentZip()] } });
    await waitFor(() => {
      expect(screen.getByTestId("extension-install-panel-submit")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("extension-install-panel-submit"));
    await waitFor(() => {
      expect(toastState.error).toHaveBeenCalledWith("nope");
    });
    expect(routerState.push).not.toHaveBeenCalled();
    expect(screen.getByTestId("extension-install-panel-picker")).toBeTruthy();
  });
});

// cinatra#5567: the server asks whether the installed version is to be replaced;
// the screen puts the question, sends the answer with what the person was shown,
// and stays as it is when nothing was installed.
describe("another version of an installed extension", () => {
  const ASK = {
    ok: false,
    stage: "replace",
    error: "asked",
    question: { installedVersion: "1.0.0", uploadedVersion: "1.1.0", contentDigest: "d".repeat(64) },
  };
  const REPLACED = {
    ok: true,
    kind: "agent",
    packageName: "@acme/thing-agent",
    version: "1.1.0",
    replacedVersion: "1.0.0",
    observable: { label: "See it in the agents list", href: "/agents" },
  };
  const sent = (call: number) =>
    (actions.installSuppliedArchiveAction.mock.calls as unknown as Record<string, unknown>[][])[call]?.[0];

  async function uploadAnswered(...answers: unknown[]) {
    for (const answer of answers) {
      actions.installSuppliedArchiveAction.mockResolvedValueOnce(answer as never);
    }
    const file = agentZip();
    render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(fileInput(), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByTestId("extension-install-panel-submit")).toBeTruthy());
    fireEvent.click(screen.getByTestId("extension-install-panel-submit"));
    await waitFor(() => expect(actions.installSuppliedArchiveAction).toHaveBeenCalled());
    return Buffer.from(await file.arrayBuffer()).toString("base64");
  }
  const asks = (title: string) =>
    waitFor(() => expect(screen.queryByRole("alertdialog")?.textContent ?? "").toContain(title));

  // red-first-expect: to contain 'Replace version 1.0.0 with 1.1.0?'
  it("asks, and replaces it with the version and the file the person was shown", async () => {
    const chosen = await uploadAnswered(ASK, REPLACED);
    await asks("Replace version 1.0.0 with 1.1.0?");
    expect(sent(0)).toHaveProperty("zipBase64", chosen);
    expect(toastState.error).not.toHaveBeenCalled();
    expect(sent(0)).not.toHaveProperty("replace");

    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(routerState.push).toHaveBeenCalledWith("/agents"));
    expect(sent(1)).toEqual({
      ...sent(0),
      replace: { installedVersion: "1.0.0", contentDigest: "d".repeat(64) },
    });
    expect(toastState.success).toHaveBeenCalledWith(
      "Replaced @acme/thing-agent 1.0.0 with 1.1.0 — see it in the agents list",
    );
  });

  // red-first-expect: to contain 'Replace version 1.0.0 with 1.1.0?'
  it("Cancel installs nothing and keeps the panel", async () => {
    await uploadAnswered(ASK);
    await asks("Replace version 1.0.0 with 1.1.0?");
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(actions.installSuppliedArchiveAction).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("extension-install-panel-picker")).toBeTruthy();
  });

  // red-first-expect: to contain 'Replace version 1.0.0 with 1.1.0?'
  it("a failed replacement closes the question, says why on the toast, and keeps the panel", async () => {
    await uploadAnswered(ASK, { ok: false, error: "version 1.0.0 stays installed." });
    await asks("Replace version 1.0.0 with 1.1.0?");
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(toastState.error).toHaveBeenCalledWith("version 1.0.0 stays installed."));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(routerState.push).not.toHaveBeenCalled();
    expect(screen.getByTestId("extension-install-panel-picker")).toBeTruthy();
  });

  // red-first-expect: to contain 'Replace version 1.0.0 with 1.1.0?'
  it("asks again when the installed version changed in between", async () => {
    await uploadAnswered(ASK, { ...ASK, question: { ...ASK.question, installedVersion: "1.0.5" } });
    await asks("Replace version 1.0.0 with 1.1.0?");
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    await asks("Replace version 1.0.5 with 1.1.0?");
    expect(routerState.push).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// THE FILE AND ITS LIMIT (cinatra#7230). The ZIP goes to the upload route as it
// is, and a file over 50 MB is refused when it is chosen.
// ---------------------------------------------------------------------------
describe("the chosen file and the limit", () => {
  const LIMIT = 52_428_800;
  const SENTENCE = "The file is larger than the 50 MB limit.";
  const sized = (file: File, size: number) => Object.defineProperty(file, "size", { value: size });

  it("refuses a larger file on the toast, without reading or sending it", async () => {
    const file = sized(artifactZip(), LIMIT + 1);
    const read = vi.spyOn(file, "arrayBuffer");
    render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(fileInput(), { target: { files: [file] } });

    await waitFor(() => expect(toastState.error).toHaveBeenCalledWith(SENTENCE));
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByTestId("upload-install-scope")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain(SENTENCE);
  });

  it("takes a file of exactly the limit", async () => {
    render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
    fireEvent.change(fileInput(), { target: { files: [sized(artifactZip(), LIMIT)] } });
    await waitFor(() => expect(screen.getByTestId("upload-install-scope")).toBeTruthy());
    expect(toastState.error).not.toHaveBeenCalled();
  });

  async function install(answer: Response) {
    const fetched = vi.fn(async (_address: string, _init: RequestInit) => answer);
    const before = globalThis.fetch;
    vi.stubGlobal("fetch", fetched);
    try {
      const file = artifactZip();
      render(<ImportAgentForm installScope={INSTALL_SCOPE} />);
      fireEvent.change(fileInput(), { target: { files: [file] } });
      await waitFor(() => expect(screen.getByTestId("extension-install-panel-submit")).toBeTruthy());
      fireEvent.click(screen.getByTestId("extension-install-panel-submit"));
      await waitFor(() => expect(toastState.error).toHaveBeenCalled());
      return { fetched, file };
    } finally {
      vi.stubGlobal("fetch", before);
    }
  }

  it("posts the file's own bytes to the upload route, and toasts the route's 413", async () => {
    const { fetched, file } = await install(Response.json({ ok: false, error: SENTENCE }, { status: 413 }));

    expect(toastState.error.mock.calls).toEqual([[SENTENCE]]);
    expect(fetched).toHaveBeenCalledTimes(1);
    const [address, init] = fetched.mock.calls[0]!;
    expect([address, init.method]).toEqual(["/api/extensions/upload", "POST"]);
    expect(Object.keys(init.headers as object)).toEqual(["content-type", "x-extension-install"]);
    expect(new Uint8Array(init.body as ArrayBuffer)).toEqual(new Uint8Array(await file.arrayBuffer()));
  });

  it("says the install did not happen for any other refusal of the route", async () => {
    await install(Response.json({ ok: false, error: "Unauthorized" }, { status: 401 }));
    expect(String(toastState.error.mock.calls[0]?.[0])).toMatch(/Couldn.t install/);
    expect(routerState.push).not.toHaveBeenCalled();
  });
});
