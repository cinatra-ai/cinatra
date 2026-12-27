// The SDK draws what the application draws: the button, the status pill and the
// empty state (cinatra#6006).
//
//   pnpm exec vitest run src/components/ui/__tests__/sdk-copies-match-the-app-6006.test.tsx
//
// The application's files are design-registry sources that other projects copy,
// so they cannot import from the SDK, and the SDK cannot import from the
// application. Each side keeps its own file, and this test holds them equal: a
// change to one copy fails here until the other copy has it too. The status pill
// is the application's composite of the stock badge, so the badge is held with it.
//
// Not listed, because the SDK has no copy of it yet: select.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StatusPill as AppPill, type StatusPillStatus } from "@/components/ui/status-pill";
import { Empty as AppEmpty, EmptyContent as AppEmptyContent, EmptyDescription as AppEmptyDescription, EmptyHeader as AppEmptyHeader, EmptyMedia as AppEmptyMedia, EmptyTitle as AppEmptyTitle } from "@/components/ui/empty";
import { stripComments } from "../../../../scripts/design/inventory-dark-utilities.mjs";
import { StatusPill as SdkPill } from "../../../../packages/sdk-ui/src/status-pill";
import { Empty as SdkEmpty, EmptyContent as SdkEmptyContent, EmptyDescription as SdkEmptyDescription, EmptyHeader as SdkEmptyHeader, EmptyMedia as SdkEmptyMedia, EmptyTitle as SdkEmptyTitle } from "../../../../packages/sdk-ui/src/ui/empty";

const ROOT = join(__dirname, "../../../..");

/** The code of a copy: no comments, no blank lines, import paths by file name. */
function code(file: string): string[] {
  return stripComments(readFileSync(join(ROOT, file), "utf8"))
    .replace(/from (["'])(?:@\/|\.{1,2}\/)(?:[\w-]+\/)*([\w-]+)\1/g, 'from "$2"')
    .split("\n")
    .map((line: string) => line.trimEnd())
    .filter(Boolean);
}

describe("the SDK's copy has the application's code", () => {
  it.each([
    ["status-pill", "packages/sdk-ui/src/status-pill.tsx", "src/components/ui/status-pill.tsx"],
    ["badge", "packages/sdk-ui/src/ui/badge.tsx", "src/components/ui/badge.tsx"],
    ["empty", "packages/sdk-ui/src/ui/empty.tsx", "src/components/ui/empty.tsx"],
    ["alert", "packages/sdk-ui/src/ui/alert.tsx", "src/components/ui/alert.tsx"],
    ["spinner", "packages/sdk-ui/src/ui/spinner.tsx", "src/components/ui/spinner.tsx"],
  ])("%s is the same code in both copies", (name, sdkFile, appFile) => {
    expect(existsSync(join(ROOT, sdkFile)), `the SDK has no ${name}`).toBe(true);
    expect(code(sdkFile)).toEqual(code(appFile));
  });

  // The button is the application's since the stock move (cinatra#5921). It is held
  // here so that the pair cannot drift apart again.
  it("the button is the same code in both copies", () => {
    expect(code("packages/sdk-ui/src/ui/button.tsx")).toEqual(code("src/components/ui/button.tsx"));
  });
});

describe("the SDK's copy draws what the application's draws", () => {
  const STATUSES: StatusPillStatus[] = [
    "running", "approved", "hold", "needs-review", "scheduled", "queued",
    "idle", "archived", "withdrawn", "reset", "failed", "declined",
  ];

  it.each(STATUSES)("the status pill draws %s in both glyph forms alike", (status) => {
    for (const glyph of ["icon", "dot"] as const) {
      expect(renderToStaticMarkup(<SdkPill status={status} glyph={glyph} />)).toBe(
        renderToStaticMarkup(<AppPill status={status} glyph={glyph} />),
      );
    }
    expect(renderToStaticMarkup(<SdkPill status={status}>Own label</SdkPill>)).toBe(
      renderToStaticMarkup(<AppPill status={status}>Own label</AppPill>),
    );
  });

  it("the empty state draws the same, with each of its parts", () => {
    const empty = (E: { Empty: typeof AppEmpty; Header: typeof AppEmptyHeader; Media: typeof AppEmptyMedia; Title: typeof AppEmptyTitle; Description: typeof AppEmptyDescription; Content: typeof AppEmptyContent }) => (
      <E.Empty>
        <E.Header>
          <E.Media variant="icon">i</E.Media>
          <E.Title>Nothing here</E.Title>
          <E.Description>Add the first one.</E.Description>
        </E.Header>
        <E.Content>Action</E.Content>
      </E.Empty>
    );
    expect(renderToStaticMarkup(empty({ Empty: SdkEmpty, Header: SdkEmptyHeader, Media: SdkEmptyMedia, Title: SdkEmptyTitle, Description: SdkEmptyDescription, Content: SdkEmptyContent }))).toBe(
      renderToStaticMarkup(empty({ Empty: AppEmpty, Header: AppEmptyHeader, Media: AppEmptyMedia, Title: AppEmptyTitle, Description: AppEmptyDescription, Content: AppEmptyContent })),
    );
  });
});
