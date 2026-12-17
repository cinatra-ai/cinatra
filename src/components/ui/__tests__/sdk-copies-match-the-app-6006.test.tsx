// The SDK's copies of the components the generic settings form uses draw the
// same as the application's (cinatra#6006).
//
//   pnpm exec vitest run src/components/ui/__tests__/sdk-copies-match-the-app-6006.test.tsx
//
// The application's files are design-registry sources that other projects copy,
// so they cannot import from the SDK, and the SDK cannot import from the
// application. Each side keeps its own file, and this test holds them equal: a
// change to one copy fails here until the other copy has it too.
//
// Not listed, because the SDK has no copy yet: alert, spinner, field,
// input-group (with its textarea), badge and select.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import * as AppCheckbox from "@/components/ui/checkbox";
import * as AppTabs from "@/components/ui/tabs";
import { stripComments } from "../../../../scripts/design/inventory-dark-utilities.mjs";
import * as SdkCheckbox from "../../../../packages/sdk-ui/src/ui/checkbox";
import * as SdkTabs from "../../../../packages/sdk-ui/src/ui/tabs";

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
  // red-first-pin: alert-dialog is the same code in both copies
  // red-first-pin: input is the same code in both copies
  // red-first-pin: label is the same code in both copies
  it.each([
    ["status-pill", "packages/sdk-ui/src/status-pill.tsx"],
    ["empty", "packages/sdk-ui/src/ui/empty.tsx"],
    ["alert-dialog", "packages/sdk-ui/src/ui/alert-dialog.tsx"],
    ["input", "packages/sdk-ui/src/ui/input.tsx"],
    ["label", "packages/sdk-ui/src/ui/label.tsx"],
  ])("%s is the same code in both copies", (name, sdkFile) => {
    expect(existsSync(join(ROOT, sdkFile)), `the SDK has no ${name}`).toBe(true);
    expect(code(sdkFile)).toEqual(code(`src/components/ui/${name}.tsx`));
  });

  // The application's button file also holds the spinner, so the button's own
  // code is compared: from its variants to the end of the component.
  it("the button is the same code in both copies", () => {
    const button = (file: string) => {
      const lines = code(file);
      const start = lines.indexOf("const buttonVariants = cva(");
      const component = lines.indexOf("function Button({");
      const end = lines.indexOf("}", component);
      expect([start, component, end].every((line) => line > 0), `${file} has no button`).toBe(true);
      return lines.slice(start, end + 1);
    };
    expect(button("packages/sdk-ui/src/ui/button.tsx")).toEqual(button("src/components/ui/button.tsx"));
  });
});

// These two SDK files differ in code on purpose: the checkbox file also carries
// a switch, and the tabs file draws its rule without the Separator component.
// So what they draw is compared.
describe("the SDK's copy draws what the application's draws", () => {
  const draw = (element: ReactElement) => renderToStaticMarkup(element);

  // red-first-pin: the checkbox is drawn the same in each state
  it("the checkbox is drawn the same in each state", () => {
    for (const props of [{}, { checked: true }, { disabled: true }, { "aria-invalid": true }]) {
      expect(draw(<SdkCheckbox.Checkbox {...props} />)).toBe(draw(<AppCheckbox.Checkbox {...props} />));
    }
  });

  const tabs = (T: typeof AppTabs | typeof SdkTabs, trailingRule: boolean) =>
    draw(
      <T.Tabs defaultValue="setup">
        <T.TabsListRow trailingRule={trailingRule}>
          <T.TabsTrigger value="setup">Setup</T.TabsTrigger>
          <T.TabsTrigger value="help" disabled>
            Help
          </T.TabsTrigger>
        </T.TabsListRow>
        <T.TabsList>
          <T.TabsTrigger value="plain">Plain</T.TabsTrigger>
        </T.TabsList>
        <T.TabsContent value="setup">Fields</T.TabsContent>
      </T.Tabs>,
    );
  const RULE = /<div[^>]*data-slot="separator"[^>]*><\/div>/;

  // red-first-pin: the tabs are drawn the same around the rule
  it("the tabs are drawn the same around the rule", () => {
    expect(tabs(SdkTabs, false)).toBe(tabs(AppTabs, false));
    expect(tabs(SdkTabs, true).replace(RULE, "<hr>")).toBe(tabs(AppTabs, true).replace(RULE, "<hr>"));
  });

  // red-first-pin: the rule beside the tabs is the same etched line in both copies
  it("the rule beside the tabs is the same etched line in both copies", () => {
    for (const T of [AppTabs, SdkTabs]) {
      const rule = tabs(T, true).match(RULE)?.[0] ?? "";
      for (const part of ["divider-etched", "bg-transparent", "self-end", 'role="none"']) {
        expect(rule).toContain(part);
      }
    }
  });
});
