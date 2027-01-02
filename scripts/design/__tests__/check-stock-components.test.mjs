// The stock components check (cinatra#5902): the transform, the normalisation
// and the two-way ratchet, on synthetic sources, plus a read of the baseline.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import * as check from "../check-stock-components.mjs";
import { BASELINE_REL, COMMUNITY, COMPOSITES, CONFIG_REL, COPY_DIR_REL, COPY_NOT_REGISTRY, NOT_REGISTRY, OWN, STYLE, STYLE_OF, UI_DIR_REL, bodyOf, compositeFindings, configFindings, copyFindings, directoryFindings, uiFiles, findings, recordedStateOf, sha256, stateOf, stockCopyPaths, summaryOf, transformStock } from "../check-stock-components.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const STOCK = `"use client"

import * as React from "react"
import { cn } from "cn"
import { Button } from "@/registry/radix-rhea/ui/button"
import { IconPlaceholder } from "@/app/(create)/components/icon-placeholder"

function Close({ className }: { className?: string }) {
  return (
    <Button className={cn("rounded-4xl", className)}>
      <IconPlaceholder
        lucide="XIcon"
        tabler="IconX"
        hugeicons="Cancel01Icon"
        className="size-4"
      />
    </Button>
  )
}

export { Close }
`;

const APP = `'use client';

// The close control.
import * as React from 'react';
import { XIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

function Close({ className }: { className?: string }) {
  return (
    <Button className={cn('rounded-4xl', className)}>
      <XIcon className="size-4" />
    </Button>
  );
}

export { Close };
`;

describe("the transform", () => {
  it("takes cn and the registry components from the application's paths", () => {
    const out = transformStock(STOCK);
    expect(out).toContain('import { cn } from "@/lib/utils"');
    expect(out).toContain('import { Button } from "@/components/ui/button"');
    expect(out).not.toContain("@/registry/");
  });

  it("turns an icon placeholder into its lucide icon and imports it", () => {
    const out = transformStock(STOCK);
    expect(out).not.toContain("IconPlaceholder");
    expect(out).toContain('<XIcon className="size-4" />');
    expect(out).toContain('import { XIcon } from "lucide-react"');
  });

  it("refuses a placeholder that names no lucide icon", () => {
    expect(() => transformStock('<IconPlaceholder tabler="IconX" />')).toThrow(/names no lucide icon/);
  });
});

describe("the normalisation", () => {
  it("gives a formatted application file the body of the registry source", () => {
    expect(bodyOf(APP)).toBe(bodyOf(transformStock(STOCK)));
  });

  it("keeps a changed class apart", () => {
    expect(bodyOf(APP.replace("rounded-4xl", "rounded-control"))).not.toBe(bodyOf(transformStock(STOCK)));
  });

  it("keeps a URL in a string: `//` after a colon is not a comment", () => {
    expect(bodyOf('const a = "https://example.test/x"')).toBe('consta="https://example.test/x"');
  });
});

describe("the two-way ratchet", () => {
  const body = sha256(bodyOf(transformStock(STOCK)));
  const baseline = (state) => ({ components: { close: { source: "x", body, state } } });

  it("passes when the state is the baseline's", () => {
    expect(findings(baseline("same"), () => APP)).toEqual([]);
    expect(findings(baseline("differs"), () => APP.replace("rounded-4xl", "rounded-control"))).toEqual([]);
  });

  it("names a component that drifts from the registry", () => {
    expect(findings(baseline("same"), () => APP.replace("rounded-4xl", "rounded-control"))).toEqual([
      "close: the baseline says same, the file is different from the registry component",
    ]);
  });

  it("names a component that reached the registry form and is not recorded", () => {
    expect(findings(baseline("differs"), () => APP)).toEqual(["close: the file is the registry component now; record it with --write"]);
  });

  it("names a file that is absent", () => {
    expect(stateOf(null, body)).toBe("absent");
    expect(findings(baseline("same"), () => null)).toEqual(["close: the baseline says same, the file is absent"]);
  });
});

describe("an own component", () => {
  const body = sha256(bodyOf(transformStock(STOCK)));
  const baseline = (state) => ({ style: "radix-rhea", components: { close: { source: "x", body, state } } });
  const own = { close: "the application builds it" };
  const different = () => APP.replace("rounded-4xl", "rounded-control");

  it("records a file that differs as own when the list names it", () => {
    expect(recordedStateOf("close", different(), body, own)).toBe("own");
    expect(recordedStateOf("close", different(), body, {})).toBe("differs");
    expect(findings(baseline("own"), different, own)).toEqual([]);
  });

  it("names a component that the list names and the baseline does not", () => {
    expect(findings(baseline("differs"), different, own)).toEqual([
      "close: the list OWN names the component, the baseline says differs; record it with --write",
    ]);
  });

  it("names a component that the baseline holds as own and the list does not name", () => {
    expect(findings(baseline("own"), different, {})).toEqual([
      "close: the baseline says own, the file is different from the registry component",
    ]);
  });

  it("names an own component that became the registry component, and one that is absent", () => {
    expect(findings(baseline("own"), () => APP, own)).toEqual(["close: the file is the registry component now; record it with --write"]);
    expect(findings(baseline("own"), () => null, own)).toEqual(["close: the baseline says own, the file is absent"]);
  });

  it("leaves the own components out of the count and names them", () => {
    const two = { style: "radix-rhea", components: { a: { state: "same" }, b: { state: "differs" }, c: { state: "own" } } };
    expect(summaryOf(two)).toBe("1 of 2 components are the standard components of radix-rhea; 1 own components have a registry name: c");
    expect(summaryOf({ style: "radix-rhea", components: { a: { state: "same" } } })).toBe("1 of 1 components are the standard components of radix-rhea");
  });
});

describe("a component with an exception", () => {
  // red-first-expect: the list of exceptions
  const exceptions = { avatar: { reason: "a rule", changes: [{ registry: '"text-sm"', ours: '"text-[43.75cqi]"' }] } };
  const stock = '<p className="text-sm" data-a="b" />';
  const ours = '<p className="text-[43.75cqi]" data-a="b" />';
  const baseline = { components: { avatar: { body: check.sha256(check.bodyOf(stock)), state: "same" } } };

  it("is the registry component with the registry text in the place of the changed one", () => {
    expect(typeof check.withoutException, "the list of exceptions").toBe("function");
    expect(check.withoutException("avatar", ours, exceptions)).toBe(stock);
    expect(check.withoutException("button", ours, exceptions)).toBe(ours);
  });

  it("differs when another text is changed too", () => {
    const more = check.withoutException("avatar", ours.replace('"b"', '"c"'), exceptions);
    expect(check.stateOf(more, baseline.components.avatar.body)).toBe("differs");
  });

  it("holds each change once, in both directories, and names a component of the registry", () => {
    const readers = (first, second) => ({ first: () => first, second: () => second });
    expect(check.exceptionFindings(baseline, readers(ours, ours), exceptions)).toEqual([]);
    expect(check.exceptionFindings(baseline, readers(ours, stock), exceptions)).toEqual([
      'avatar: the file of second does not hold the text of the list EXCEPTIONS once: "text-[43.75cqi]"',
    ]);
    expect(check.exceptionFindings({ components: {} }, readers(ours, null), exceptions)).toEqual([
      "avatar: the list EXCEPTIONS names no registry component; remove the entry",
    ]);
  });

  // The letters of the avatar are the same share of the circle in every size, and each text link has one look.
  const NAMES = ["accordion", "alert", "alert-dialog", "avatar", "dialog", "empty", "field"];

  it("is one of the seven with a rule", () => {
    expect(Object.keys(check.EXCEPTIONS ?? {}), "the list of exceptions").toEqual(NAMES);
  });

  it.each(NAMES)("is found with each quote style, in both directories: %s", (name) => {
    expect(typeof check.exceptionFindings, "the list of exceptions").toBe("function");
    const { components } = JSON.parse(readFileSync(join(REPO_ROOT, BASELINE_REL), "utf8"));
    for (const dir of [UI_DIR_REL, COPY_DIR_REL]) {
      const path = join(REPO_ROOT, dir, `${name}.tsx`);
      // The accordion has no copy for the extensions.
      if (name === "accordion" && dir === COPY_DIR_REL) continue;
      const file = readFileSync(path, "utf8");
      for (const [quotes, source] of [["double", file], ["single", file.replaceAll('"', "'")]]) {
        const at = `${dir} with ${quotes} quotes`;
        expect(check.exceptionFindings({ components }, { [dir]: () => source }, { [name]: check.EXCEPTIONS[name] }), at).toEqual([]);
        expect(stateOf(check.withoutException(name, source), components[name].body), at).toBe("same");
      }
    }
  });
});

describe("a community component", () => {
  it("adapts the text that the list names, and fails when the source does not hold it", () => {
    const source = 'import { Button, ButtonProps } from "./ui/button";\nexport const x = 1;\n';
    expect(transformStock(source, "dropzone")).toBe(
      'import { Button } from "@/components/ui/button";\n\ntype ButtonProps = React.ComponentProps<typeof Button>;\nexport const x = 1;\n',
    );
    expect(() => transformStock("export const x = 1;\n", "dropzone")).toThrow("dropzone: the community source does not hold the text to adapt");
    expect(transformStock(source)).toBe(source);
  });

  it("names its source in the summary", () => {
    const one = { style: "radix-rhea", components: { a: { state: "same" }, dropzone: { state: "same", origin: COMMUNITY.dropzone.origin } } };
    expect(summaryOf(one)).toBe("2 of 2 components are the standard components: 1 of radix-rhea, dropzone of the community source janglad/shadcn-dropzone");
  });
});

describe("the directory of the components", () => {
  const baseline = { components: { button: { state: "same" }, calendar: { state: "own" } } };

  it("reads the component files and leaves the tests out", () => {
    expect(uiFiles(["button.tsx", "sonner.test.tsx", "__tests__", "toolbar.tsx"])).toEqual(["button", "toolbar"]);
  });

  it("passes when each file is a registry component or an entry of the list", () => {
    expect(directoryFindings(baseline, ["button", "calendar", "toolbar"], { toolbar: "x" })).toEqual([]);
  });

  it("finds a file that is neither", () => {
    expect(directoryFindings(baseline, ["button", "calendar", "gauge"], {})).toEqual([
      `gauge: ${UI_DIR_REL} holds a file that is not a registry component; take the component from a registry, or put the composite outside the directory`,
    ]);
  });

  it("finds a list entry with no file, and one that names a registry component", () => {
    expect(directoryFindings(baseline, ["button", "calendar"], { toolbar: "x", button: "y" })).toEqual([
      `toolbar: the list NOT_REGISTRY names a file that ${UI_DIR_REL} does not hold; remove the entry`,
      "button: the list NOT_REGISTRY names a registry component; remove the entry",
    ]);
  });

  it("takes a composite as a file of the directory", () => {
    expect(directoryFindings(baseline, ["button", "calendar", "pager"], {}, { pager: "x" })).toEqual([]);
  });

  it("passes a composite that draws with stock classes", () => {
    const source = `import { cn } from "@/lib/utils"
      // a comment with border-line and text-[11px]
      <div data-slot="frame" className="w-full overflow-hidden rounded-md border bg-background" />
      <div className="flex gap-2 border-t px-3 py-2 text-xs text-muted-foreground sm:flex-row text-left border-b-2 ring-offset-2" />
      <a className={cn(off && "pointer-events-none opacity-50 font-mono bg-primary/10 hover:text-destructive")} />`;
    expect(compositeFindings("pager", source)).toEqual([]);
  });

  it("finds a value in square brackets, a font and a colour of the application", () => {
    const source = `<div className="border-t border-line font-display text-[11px] sm:rounded-[7px] bg-surface-strong text-emerald-500" />`;
    expect(compositeFindings("pager", source)).toEqual([
      "pager: the class border-line names a colour that stock shadcn does not have",
      "pager: the class font-display names a font of the application",
      "pager: the class text-[11px] holds a value in square brackets; a composite draws with stock classes only",
      "pager: the class sm:rounded-[7px] holds a value in square brackets; a composite draws with stock classes only",
      "pager: the class bg-surface-strong names a colour that stock shadcn does not have",
      "pager: the class text-emerald-500 names a colour that stock shadcn does not have",
    ]);
  });

  it("finds a registry configuration of another style", () => {
    expect(configFindings({ style: STYLE })).toEqual([]);
    expect(configFindings({ style: "radix-nova" })).toEqual([
      `${CONFIG_REL}: the style is radix-nova, the components are the files of ${STYLE}; a component added with that configuration comes from another style`,
    ]);
  });
});

describe("the second directory of component files", () => {
  const body = `function Button() { return <button className="rounded-2xl" /> }`;
  const baseline = { components: { button: { state: "same", body: sha256(bodyOf(body)) } } };
  const copy = `import { cn } from "../lib/utils"\n\n${body}\n`;

  it("passes a registry component with relative import paths, and an entry of the list", () => {
    expect(copyFindings(baseline, ["button", "link"], () => copy, { link: "x" })).toEqual([]);
  });

  it("finds a file with a registry name that is not the registry component", () => {
    expect(copyFindings(baseline, ["button"], () => copy.replace("rounded-2xl", "rounded-lg"), {})).toEqual([
      `button: the file of ${COPY_DIR_REL} is different from the registry component`,
    ]);
  });

  it("finds a file that is neither, a list entry with no file, and one that names a registry component", () => {
    expect(copyFindings(baseline, ["button", "gauge"], () => copy, { button: "x", link: "y" })).toEqual([
      "button: the list COPY_NOT_REGISTRY names a registry component; remove the entry",
      `gauge: ${COPY_DIR_REL} holds a file that is not a registry component; take the component from a registry, or put the composite outside the directory`,
      `link: the list COPY_NOT_REGISTRY names a file that ${COPY_DIR_REL} does not hold; remove the entry`,
    ]);
  });

  it("names the registry components of the directory as repository paths", () => {
    expect(stockCopyPaths(["button", "link"], { link: "x" })).toEqual([`${COPY_DIR_REL}/button.tsx`]);
  });

  it("holds registry components only in the working tree, apart from the list", () => {
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, BASELINE_REL), "utf8"));
    const files = uiFiles(readdirSync(join(REPO_ROOT, COPY_DIR_REL)));
    expect(copyFindings(baseline, files, (name) => readFileSync(join(REPO_ROOT, COPY_DIR_REL, `${name}.tsx`), "utf8"))).toEqual([]);
    // The list can only become shorter.
    expect(Object.keys(COPY_NOT_REGISTRY).sort()).toEqual(["download-link"]);
  });
});

describe("the baseline in the working tree", () => {
  it("holds the 42 standard components, each with two hashes and a state", () => {
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, BASELINE_REL), "utf8"));
    expect(baseline.style).toBe("radix-rhea");
    const entries = Object.entries(baseline.components);
    expect(entries.length).toBe(42);
    for (const [name, entry] of entries) {
      // A component of another style names that style; each other entry names none.
      expect(entry.style, name).toBe(STYLE_OF[name]);
      // A community component names its file at one commit.
      expect(entry.origin, name).toBe(COMMUNITY[name]?.origin);
      expect(entry.source, name).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.body, name).toMatch(/^[0-9a-f]{64}$/);
      expect(["same", "differs", "own"], name).toContain(entry.state);
      expect(entry.state === "own", name).toBe(Object.hasOwn(OWN, name));
    }
  });

  it("holds no file in the directory that is not a registry component, apart from the list", () => {
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, BASELINE_REL), "utf8"));
    const files = uiFiles(readdirSync(join(REPO_ROOT, UI_DIR_REL)));
    expect(directoryFindings(baseline, files)).toEqual([]);
    // The list can only become shorter.
    expect(Object.keys(NOT_REGISTRY).sort()).toEqual([]);
    for (const name of Object.keys(COMPOSITES)) {
      expect(compositeFindings(name, readFileSync(join(REPO_ROOT, UI_DIR_REL, `${name}.tsx`), "utf8")), name).toEqual([]);
    }
    expect(configFindings(JSON.parse(readFileSync(join(REPO_ROOT, CONFIG_REL), "utf8")))).toEqual([]);
  });

  it("holds each component that the application takes from the registry as the registry component", () => {
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, BASELINE_REL), "utf8"));
    const open = Object.entries(baseline.components).filter(([, entry]) => entry.state === "differs").map(([name]) => name);
    expect(open).toEqual([]);
    expect(summaryOf(baseline)).toBe("42 of 42 components are the standard components: 40 of radix-rhea, dropzone of the community source janglad/shadcn-dropzone, form of new-york-v4");
  });
});
