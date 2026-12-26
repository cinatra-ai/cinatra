// @vitest-environment jsdom
//
// Avatar corners in the shared UI package and the owner lists (cinatra#4294).
//
//   pnpm exec vitest run src/components/ui/__tests__/avatar-corners-4294.test.tsx
//
// The drawing (specs/app-components.html, Avatar) gives avatars as "36–40px
// square" boxes, and its four examples draw 8px corners. Before cinatra#4294
// the avatar of the shared UI package drew circles under the retro pack, and
// three owner lists added a circle class of their own: the shared permissions
// panel's member list, the app's resource ownership panel and the app's draft
// permissions form.
//
// The app avatar and the avatar of the shared UI package are the stock shadcn
// file now (cinatra#5902). The stock corner is `rounded-full`, which the
// default pack draws. The retro stylesheet gives that stock class the 8px
// corner of the drawing. Its rule matches the stock run of classes only: a
// call site that sets `rounded-full` itself moves the class out of the run,
// and keeps its circle.
//
// HOW THE CORNER IS READ. jsdom generates no utilities and loads no
// stylesheet. So this file reads two facts: the class list of the real
// rendered element, and the rule of the retro stylesheet for the stock class
// (`retroRemapOnRun`: the declarations and the runs of classes that the rule
// matches). An element has the retro corner when its class list holds a run.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

import {
  Avatar as AppAvatar,
  AvatarFallback as AppAvatarFallback,
  AvatarImage as AppAvatarImage,
} from "@/components/ui/avatar";
import {
  Avatar as SharedAvatar,
  AvatarFallback as SharedAvatarFallback,
  AvatarImage as SharedAvatarImage,
} from "../../../../packages/sdk-ui/src/ui/avatar";
import {
  PermissionsPanel,
  type OwnerView as PanelOwnerView,
} from "../../../../packages/sdk-ui/src/permissions-panel";
import { retroRemapOnRun } from "./retro-stylesheet-rules";
import {
  ResourceOwnershipPanel,
  type OwnerView as AppOwnerView,
} from "@/components/resource-ownership-panel";
import { PermissionsFormDraft } from "@/components/permissions-form-draft";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// The panels' popovers observe their size.
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

const CORNER = {
  root: retroRemapOnRun("avatar", "rounded-full"),
  fallback: retroRemapOnRun("avatar-fallback", "rounded-full"),
  image: retroRemapOnRun("avatar-image", "rounded-full"),
};

/** The retro corner rule of the slot matches the element: its class list holds a stock run. */
function takesRetroCorner(el: Element, slot: keyof typeof CORNER): boolean {
  return CORNER[slot].runs.some((run) => el.className.includes(run));
}

/** The corner utilities of a class list, in order, with any variant prefix kept. */
function cornerClasses(el: Element): string[] {
  return [...el.classList].filter((c) => /(^|:)rounded(-|$)/.test(c));
}

// Only the browser's image readiness is supplied, so the real Radix image
// mounts (the same port as avatar-drawing-conformance.test.tsx).
function loadedImagePort() {
  const image = document.createElement("img");
  Object.defineProperties(image, {
    complete: { get: () => true },
    naturalWidth: { get: () => 36 },
  });
  return image;
}

function slots(container: HTMLElement) {
  return {
    root: container.querySelector('[data-slot="avatar"]') as HTMLElement,
    fallback: container.querySelector('[data-slot="avatar-fallback"]') as HTMLElement | null,
    image: container.querySelector('[data-slot="avatar-image"]') as HTMLElement | null,
  };
}

describe("the retro stylesheet draws the drawing's 8px corners (cinatra#4294)", () => {
  it("gives the stock corner of each slot the corner of the drawing", () => {
    expect(CORNER.root.declarations).toBe("border-radius: 8px;");
    expect(CORNER.fallback.declarations).toBe("border-radius: inherit;");
    expect(CORNER.image.declarations).toBe("border-radius: inherit;");
  });
});

describe("the shared UI package's avatar is the app avatar (cinatra#4294)", () => {
  it("takes the retro corner on the box and on the fallback", () => {
    const { container } = render(
      <SharedAvatar>
        <SharedAvatarFallback>AL</SharedAvatarFallback>
      </SharedAvatar>,
    );
    const { root, fallback } = slots(container);
    expect(fallback).not.toBeNull();
    expect(takesRetroCorner(root, "root")).toBe(true);
    expect(takesRetroCorner(fallback!, "fallback")).toBe(true);
  });

  it("takes the retro corner on the real loaded image", () => {
    vi.stubGlobal("Image", loadedImagePort);
    const { container } = render(
      <SharedAvatar>
        <SharedAvatarImage src="/owner.png" alt="Owner" />
        <SharedAvatarFallback>AL</SharedAvatarFallback>
      </SharedAvatar>,
    );
    const { image } = slots(container);
    expect(image).not.toBeNull();
    expect(takesRetroCorner(image!, "image")).toBe(true);
  });

  it("uses the same corner strings as the app avatar on every slot", () => {
    vi.stubGlobal("Image", loadedImagePort);
    const shared = slots(
      render(
        <SharedAvatar>
          <SharedAvatarFallback>AL</SharedAvatarFallback>
        </SharedAvatar>,
      ).container,
    );
    const app = slots(
      render(
        <AppAvatar>
          <AppAvatarFallback>AL</AppAvatarFallback>
        </AppAvatar>,
      ).container,
    );
    expect(cornerClasses(shared.root)).toEqual(cornerClasses(app.root));
    expect(cornerClasses(shared.root)).toEqual(["rounded-full", "after:rounded-full"]);
    expect(cornerClasses(shared.fallback!)).toEqual(cornerClasses(app.fallback!));
    expect(cornerClasses(shared.fallback!)).toEqual(["rounded-full"]);

    const sharedImage = slots(
      render(
        <SharedAvatar>
          <SharedAvatarImage src="/owner.png" alt="Owner" />
        </SharedAvatar>,
      ).container,
    ).image;
    const appImage = slots(
      render(
        <AppAvatar>
          <AppAvatarImage src="/owner.png" alt="Owner" />
        </AppAvatar>,
      ).container,
    ).image;
    expect(sharedImage).not.toBeNull();
    expect(appImage).not.toBeNull();
    expect(cornerClasses(sharedImage!)).toEqual(cornerClasses(appImage!));
    expect(cornerClasses(sharedImage!)).toEqual(["rounded-full"]);
  });

  it("still lets a caller's own corner class win, so a caller circle would show", () => {
    // The pin that makes the three caller cases below meaningful: a caller's
    // `rounded-full` moves the class to the end of the list and out of the
    // stock run, so the retro rule does not match and the list draws a
    // circle whatever the stylesheet says.
    const { container } = render(
      <SharedAvatar className="rounded-full">
        <SharedAvatarFallback>AL</SharedAvatarFallback>
      </SharedAvatar>,
    );
    const { root } = slots(container);
    expect(cornerClasses(root)).toContain("rounded-full");
    expect(takesRetroCorner(root, "root")).toBe(false);
  });
});

const ADA = { userId: "user-ada", name: "Ada Lovelace", email: "ada@example.com", image: null };
const GRACE = { userId: "user-grace", name: "Grace Hopper", email: "grace@example.com", image: null };

/** Every avatar box in the container, with its fallback: each takes the retro corner and keeps the size the list sets. */
function expectEveryAvatarSquareCornered(container: HTMLElement, expectedCount: number) {
  const roots = [...container.querySelectorAll<HTMLElement>('[data-slot="avatar"]')];
  expect(roots).toHaveLength(expectedCount);
  for (const root of roots) {
    expect(root.classList.contains("h-8")).toBe(true);
    expect(root.classList.contains("w-8")).toBe(true);
    // The list adds no corner class of its own: the stock corner stays in
    // its run, so the retro rule matches.
    expect(cornerClasses(root)).toEqual(["rounded-full", "after:rounded-full"]);
    expect(takesRetroCorner(root, "root")).toBe(true);
    const fallback = root.querySelector<HTMLElement>('[data-slot="avatar-fallback"]');
    expect(fallback).not.toBeNull();
    expect(takesRetroCorner(fallback!, "fallback")).toBe(true);
  }
}

/** The shared permissions panel with ADA as the owner and GRACE as a co-owner. */
function renderSharedPanel(): HTMLElement {
  const owner: PanelOwnerView = ADA;
  const coOwner: PanelOwnerView = GRACE;
  return render(
    <PermissionsPanel
      canEdit
      initialPolicy={{
        runListVisibility: ["owner"],
        runDataVisibility: ["owner"],
        runExecuteVisibility: ["owner"],
        allowRunSharing: true,
      }}
      owner={owner}
      coOwners={[coOwner]}
      availableScopes={{ orgs: [], projects: [], canGrantWorkspace: true }}
      currentUserId={owner.userId}
      allowSharing
      selfRemoveRedirect="/connectors"
      actions={{
        savePolicy: async () => ({ ok: true as const }),
        searchCandidates: async () => ({ ok: true as const, results: [], hasMore: false }),
        addCoOwner: async () => ({ ok: true as const }),
        removeCoOwner: async () => ({ ok: true as const }),
      }}
    />,
  ).container;
}

/** The app's resource ownership panel with the same owner and co-owner. */
function renderOwnershipPanel(): HTMLElement {
  const owner: AppOwnerView = ADA;
  const coOwner: AppOwnerView = GRACE;
  return render(
    <ResourceOwnershipPanel
      resourceType="project"
      resourceId="project-1"
      allowSharing
      canEdit
      resourceOwner={owner}
      coOwners={[coOwner]}
      currentUserId={owner.userId}
      onSearch={async () => ({ ok: true as const, results: [] })}
      onAddCoOwner={async () => ({ ok: true as const })}
      onRemoveCoOwner={async () => ({ ok: true as const })}
    />,
  ).container;
}

/** The sorted class set of each Avatar root in the container, in document order. */
function avatarRootClassSets(container: HTMLElement): string[][] {
  return [...container.querySelectorAll<HTMLElement>('[data-slot="avatar"]')].map((root) =>
    [...new Set(root.classList)].sort(),
  );
}

describe("the owner lists add no circle of their own (cinatra#4294)", () => {
  it("the shared permissions panel's member list (packages/sdk-ui/src/permissions-panel.tsx)", () => {
    expectEveryAvatarSquareCornered(renderSharedPanel(), 2);
  });

  it("the app's resource ownership panel (src/components/resource-ownership-panel.tsx)", () => {
    expectEveryAvatarSquareCornered(renderOwnershipPanel(), 2);
  });

  it("the app's draft permissions form (src/components/permissions-form-draft.tsx)", () => {
    const { container } = render(
      <PermissionsFormDraft
        value={{
          policy: {
            runListVisibility: ["owner"],
            runDataVisibility: ["owner"],
            runExecuteVisibility: ["owner"],
            allowRunSharing: true,
          },
          coOwners: [ADA, GRACE],
        }}
        onChange={() => {}}
        availableScopes={{ orgs: [], projects: [], canGrantWorkspace: true }}
        searchCandidates={async () => ({ ok: true as const, results: [], hasMore: false })}
        showAccess={false}
      />,
    );
    expectEveryAvatarSquareCornered(container, 2);
  });
});

describe("the shared member list and the app's ownership panel draw one Avatar root (cinatra#4294)", () => {
  it("the merged class set of each Avatar root is the same in both lists", () => {
    // Both lists set `h-8 w-8` on the stock avatar and nothing more. Only the
    // root is compared.
    const shared = avatarRootClassSets(renderSharedPanel());
    const app = avatarRootClassSets(renderOwnershipPanel());
    expect(shared).toHaveLength(2);
    expect(app).toHaveLength(2);
    expect(shared).toEqual(app);
    expect(shared[0]).toContain("h-8");
    expect(shared[0]).not.toContain("size-9");
  });
});
