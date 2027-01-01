// The SDK draws what the application draws: the button, the status pill, the
// empty state and the select (cinatra#6006).
//
//   pnpm exec vitest run src/components/ui/__tests__/sdk-copies-match-the-app-6006.test.tsx
//
// The application's files are design-registry sources that other projects copy,
// so they cannot import from the SDK, and the SDK cannot import from the
// application. Each side keeps its own file, and this test holds them equal: a
// change to one copy fails here until the other copy has it too. The status pill
// is the application's composite of the stock badge, so the badge is held with it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StatusPill as AppPill, type StatusPillStatus } from "@/components/ui/status-pill";
import { Alert as AppAlert, AlertAction as AppAlertAction, AlertDescription as AppAlertDescription, AlertTitle as AppAlertTitle } from "@/components/ui/alert";
import { Select as AppSelect, SelectGroup as AppSelectGroup, SelectLabel as AppSelectLabel, SelectSeparator as AppSelectSeparator, SelectTrigger as AppSelectTrigger, SelectValue as AppSelectValue } from "@/components/ui/select";
import { Spinner as AppSpinner } from "@/components/ui/spinner";
import { Empty as AppEmpty, EmptyContent as AppEmptyContent, EmptyDescription as AppEmptyDescription, EmptyHeader as AppEmptyHeader, EmptyMedia as AppEmptyMedia, EmptyTitle as AppEmptyTitle } from "@/components/ui/empty";
import { stripComments } from "../../../../scripts/design/inventory-dark-utilities.mjs";
import { StatusPill as SdkPill } from "../../../../packages/sdk-ui/src/status-pill";
import { Alert as SdkAlert, AlertAction as SdkAlertAction, AlertDescription as SdkAlertDescription, AlertTitle as SdkAlertTitle } from "../../../../packages/sdk-ui/src/ui/alert";
import { Select as SdkSelect, SelectGroup as SdkSelectGroup, SelectLabel as SdkSelectLabel, SelectSeparator as SdkSelectSeparator, SelectTrigger as SdkSelectTrigger, SelectValue as SdkSelectValue } from "../../../../packages/sdk-ui/src/ui/select";
import { Spinner as SdkSpinner } from "../../../../packages/sdk-ui/src/ui/spinner";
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
    ["select", "packages/sdk-ui/src/ui/select.tsx", "src/components/ui/select.tsx"],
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

  it.each(["default", "destructive"] as const)("the %s alert draws the same, with each of its parts", (variant) => {
    const alert = (A: { Alert: typeof AppAlert; Title: typeof AppAlertTitle; Description: typeof AppAlertDescription; Action: typeof AppAlertAction }) => (
      <A.Alert variant={variant}>
        <A.Title>Not saved</A.Title>
        <A.Description>Try again.</A.Description>
        <A.Action>Retry</A.Action>
      </A.Alert>
    );
    expect(renderToStaticMarkup(alert({ Alert: SdkAlert, Title: SdkAlertTitle, Description: SdkAlertDescription, Action: SdkAlertAction }))).toBe(
      renderToStaticMarkup(alert({ Alert: AppAlert, Title: AppAlertTitle, Description: AppAlertDescription, Action: AppAlertAction })),
    );
  });

  // The option list opens in a portal, which a static render leaves out. The
  // code comparison above holds it; here are the parts that draw without it.
  it("the select draws the same: its closed field, a group with its label, and the separator", () => {
    const select = (S: { Select: typeof AppSelect; Trigger: typeof AppSelectTrigger; Value: typeof AppSelectValue; Group: typeof AppSelectGroup; Label: typeof AppSelectLabel; Separator: typeof AppSelectSeparator }) => (
      <S.Select>
        <S.Trigger aria-label="Region">
          <S.Value placeholder="Choose one" />
        </S.Trigger>
        <S.Group>
          <S.Label>Europe</S.Label>
        </S.Group>
        <S.Separator />
      </S.Select>
    );
    const drawn = renderToStaticMarkup(select({ Select: SdkSelect, Trigger: SdkSelectTrigger, Value: SdkSelectValue, Group: SdkSelectGroup, Label: SdkSelectLabel, Separator: SdkSelectSeparator }));
    for (const slot of ["select-trigger", "select-group", "select-label", "select-separator"]) expect(drawn).toContain(`data-slot="${slot}"`);
    expect(drawn).toBe(
      renderToStaticMarkup(select({ Select: AppSelect, Trigger: AppSelectTrigger, Value: AppSelectValue, Group: AppSelectGroup, Label: AppSelectLabel, Separator: AppSelectSeparator })),
    );
  });

  it("the spinner draws the same", () => {
    expect(renderToStaticMarkup(<SdkSpinner />)).toBe(renderToStaticMarkup(<AppSpinner />));
  });
});
