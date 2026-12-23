// @vitest-environment jsdom
/**
 * BecomeAVendorCard vendor-scope copy contract (cinatra#348).
 *
 * The "Become a vendor" card on `/configuration/environment?tab=registries`
 * must NOT claim the vendor scope is "the namespace you set during instance
 * setup" (it is frequently auto-generated), must explain what the scope is and
 * when it matters, and must surface where to rename it:
 *
 *   - When the namespace is still editable (`firstPublishedAt === null`), the
 *     card links to the rename flow on the Instance tab
 *     (`/configuration/environment?tab=instance`).
 *   - Once the instance has published under the namespace
 *     (`firstPublishedAt` set → frozen), the card explains the scope is locked
 *     instead of offering a rename link.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// next/link → a plain anchor so the rendered href is assertable in jsdom.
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

// The apply form posts a server action; it is irrelevant to the copy contract.
vi.mock("../vendor-application-actions", () => ({
  applyVendorApplicationAction: vi.fn(),
}));

import { BecomeAVendorCard } from "../become-a-vendor-card";
import { applyVendorApplicationAction } from "../vendor-application-actions";
import type { InstanceIdentity } from "@/lib/instance-identity-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const mountedRoots: Root[] = [];

function makeIdentity(overrides: Partial<InstanceIdentity> = {}): InstanceIdentity {
  return {
    instanceNamespace: "curly-african-blonde",
    instanceDisplayName: "ACME Group",
    firstPublishedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    vendorState: "none",
    ...overrides,
  } as InstanceIdentity;
}

function renderCard(identity: InstanceIdentity): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  act(() => {
    root.render(
      <BecomeAVendorCard
        identity={identity}
        termsVersion="1.0.0"
        termsDigest="sha256:deadbeef"
        termsUrl="https://example.test/terms"
        priorRejectionReason={null}
      />,
    );
  });
  return container;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  for (const root of mountedRoots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  document.body.innerHTML = "";
});

describe("BecomeAVendorCard vendor-scope copy", () => {
  it("never claims the namespace was 'set during instance setup'", () => {
    const container = renderCard(makeIdentity());
    expect(container.textContent ?? "").not.toMatch(/you set during instance setup/i);
  });

  it("shows the scope and explains it matters when publishing to the Marketplace", () => {
    const container = renderCard(makeIdentity());
    const text = container.textContent ?? "";
    // The scope is rendered with the @-prefix.
    expect(text).toContain("@curly-african-blonde");
    // The explanation ties the scope to Marketplace publishing.
    expect(text).toMatch(/publish/i);
    expect(text).toMatch(/marketplace/i);
  });

  it("links to the Instance tab rename flow while the namespace is editable", () => {
    const container = renderCard(makeIdentity({ firstPublishedAt: null }));
    const renameLink = container.querySelector(
      'a[href="/configuration/environment?tab=instance"]',
    );
    expect(renameLink).not.toBeNull();
    // The link is the rename affordance the issue says was missing.
    expect(renameLink?.textContent ?? "").toMatch(/instance/i);
  });

  it("explains the scope is locked (no rename link) once the instance has published under it", () => {
    const container = renderCard(
      makeIdentity({ firstPublishedAt: "2026-02-01T00:00:00.000Z" }),
    );
    const text = container.textContent ?? "";
    expect(text).toMatch(/lock/i);
    // No rename link is offered for a frozen namespace.
    const renameLink = container.querySelector(
      'a[href="/configuration/environment?tab=instance"]',
    );
    expect(renameLink).toBeNull();
  });
});

// Radix Checkbox and Radio measure themselves; jsdom has no ResizeObserver.
if (typeof globalThis.ResizeObserver === "undefined") {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

function openApplyDialog(container: HTMLElement): void {
  const trigger = Array.from(container.querySelectorAll("button")).find(
    (b) => (b.textContent ?? "").trim() === "Apply for vendor status",
  );
  expect(trigger).toBeDefined();
  act(() => {
    trigger!.click();
  });
}

function dialogButton(label: string): HTMLButtonElement {
  const button = Array.from(document.body.querySelectorAll("button")).find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  expect(button).toBeDefined();
  return button as HTMLButtonElement;
}

describe("BecomeAVendorCard trader question (marketplace#354)", () => {
  it("asks 'Do you act as a trader?' with Yes and No, none selected, above the terms checkbox", () => {
    const container = renderCard(makeIdentity());
    openApplyDialog(container);

    const label = Array.from(document.body.querySelectorAll("label")).find((l) =>
      (l.textContent ?? "").includes("Do you act as a trader?"),
    );
    expect(label).toBeDefined();
    expect(label!.textContent ?? "").toContain("*");

    const yes = document.getElementById("vendor-trader-yes");
    const no = document.getElementById("vendor-trader-no");
    expect(yes).not.toBeNull();
    expect(no).not.toBeNull();
    expect(yes!.getAttribute("aria-checked")).toBe("false");
    expect(no!.getAttribute("aria-checked")).toBe("false");

    const terms = document.getElementById("terms-accepted");
    expect(terms).not.toBeNull();
    // The question comes before the terms checkbox in document order.
    expect(
      label!.compareDocumentPosition(terms!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("draws the terms label as one inline sentence beside the checkbox", () => {
    const container = renderCard(makeIdentity());
    openApplyDialog(container);

    // The label is a flex row: sentence, link and full stop must share one
    // child, or each becomes its own column and wraps alone on a narrow screen.
    const label = document.body.querySelector('label[for="terms-accepted"]');
    expect(label).not.toBeNull();
    expect(label!.childNodes).toHaveLength(1);
    const sentence = label!.firstElementChild;
    expect(sentence?.textContent).toBe(
      "I accept the Cinatra Marketplace Vendor Terms (1.0.0).",
    );
    expect(sentence?.querySelector('a[href="https://example.test/terms"]')).not.toBeNull();
  });

  it("refuses to submit without an answer and shows an inline field error", () => {
    const container = renderCard(makeIdentity());
    openApplyDialog(container);

    act(() => {
      document.getElementById("terms-accepted")!.click();
    });
    const submit = dialogButton("Submit application");
    expect(submit.disabled).toBe(false);
    act(() => {
      submit.click();
    });

    const alert = document.body.querySelector('[data-slot="field-error"]');
    expect(alert?.textContent ?? "").toContain(
      "Answer whether you act as a trader.",
    );
    expect(applyVendorApplicationAction).not.toHaveBeenCalled();

    // Picking an answer clears the error.
    act(() => {
      document.getElementById("vendor-trader-no")!.click();
    });
    expect(document.getElementById("vendor-trader-no")!.getAttribute("aria-checked")).toBe("true");
    expect(document.body.querySelector('[data-slot="field-error"]')).toBeNull();
  });
});

describe("BecomeAVendorCard trader question on every submit path", () => {
  it("refuses a form.requestSubmit() without an answer: inline error, no post", () => {
    const container = renderCard(makeIdentity());
    openApplyDialog(container);

    act(() => {
      document.getElementById("terms-accepted")!.click();
    });
    const form = document.body.querySelector("form");
    expect(form).not.toBeNull();
    act(() => {
      form!.requestSubmit();
    });

    const alert = document.body.querySelector('[data-slot="field-error"]');
    expect(alert?.textContent ?? "").toContain(
      "Answer whether you act as a trader.",
    );
    expect(applyVendorApplicationAction).not.toHaveBeenCalled();
  });
});

describe("BecomeAVendorCard trader answer is posted", () => {
  it("posts the chosen answer as is_trader once the question is answered", async () => {
    const container = renderCard(makeIdentity());
    openApplyDialog(container);

    act(() => {
      document.getElementById("terms-accepted")!.click();
    });
    act(() => {
      document.getElementById("vendor-trader-yes")!.click();
    });
    const form = document.body.querySelector("form");
    await act(async () => {
      form!.requestSubmit();
    });

    expect(applyVendorApplicationAction).toHaveBeenCalledTimes(1);
    const posted = vi.mocked(applyVendorApplicationAction).mock.calls[0][0] as FormData;
    expect(posted.get("is_trader")).toBe("yes");
    expect(document.body.querySelector('[data-slot="field-error"]')).toBeNull();
  });
});
