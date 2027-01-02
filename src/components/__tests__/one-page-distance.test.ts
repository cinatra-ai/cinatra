import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { PAGE_GUTTER } from "@/components/layout/main";

/**
 * A page has ONE distance from the sidebar: `PAGE_GUTTER`, which `Main` puts on
 * it. Before, `Main` had 16px and the parts inside added their own, so a page
 * stood 36, 48 or 16px from the edge, and the pages with a frame of their own
 * 20, 32, and from `lg` on 24px.
 */
const root = path.resolve(__dirname, "../../..");
const sources = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "src", "packages"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((file) => file.endsWith(".tsx") && !/__tests__|\.test\.|design-fixtures|\/ui\//.test(file) && existsSync(path.join(root, file)));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

/** Pages that are not in the frame of the application, each with its reason. */
const OWN_MAIN: Record<string, string> = {
  "src/components/layout/main.tsx": "the part itself",
  "packages/sdk-ui/src/main.tsx": "the part itself, for extensions",
  "src/app/embed/assistant/page.tsx": "the chat window on another website: it fills its frame",
  "src/app/setup/layout.tsx": "the first setup: one centred column without a sidebar",
  "packages/chat/src/chat-page.tsx": "the start page of the chat: the message field is centred",
  "packages/extensions/src/screens/extension-settings-view.tsx": "one centred column of 576px",
};

/** The uses of `PAGE_GUTTER` in a class list: `Main`, and the parts that stand beside it. */
const GUTTER_USES: Record<string, { uses: number; why: string }> = {
  "packages/sdk-ui/src/main.tsx": { uses: 1, why: "the part itself, for extensions" },
  "src/components/app-shell.tsx": { uses: 2, why: "the top bar, and the title of a page without a header of its own: both stand outside Main" },
  "src/components/extensions/connection-sharing-section.tsx": { uses: 1, why: "the section under the setup page of a connector, outside its Main" },
  "src/components/layout/main.tsx": { uses: 1, why: "the part itself" },
};

type ClassList = { tag: string; classes: string[]; constants: string[] };

/**
 * The tags of a file and its class lists: the class attribute of each element,
 * and each `cn()` and text outside of one (a constant). A list holds its classes
 * and the names of the constants in it. A comment is no part of either.
 */
function parts(file: string): { tags: string[]; lists: ClassList[] } {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  const tags: string[] = [];
  const lists: ClassList[] = [];
  const add = (root: ts.Node, tag: string) => {
    const list: ClassList = { tag, classes: [], constants: [] };
    const collect = (part: ts.Node): void => {
      if (ts.isStringLiteralLike(part) || ts.isTemplateHead(part) || ts.isTemplateMiddle(part) || ts.isTemplateTail(part)) {
        list.classes.push(...part.text.split(/\s+/).filter(Boolean));
      }
      if (ts.isIdentifier(part)) list.constants.push(part.text);
      ts.forEachChild(part, collect);
    };
    collect(root);
    lists.push(list);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isJsxOpeningLikeElement(node)) tags.push(node.tagName.getText(source));
    if (ts.isJsxAttribute(node) && /^class(?:Name)?$/.test(node.name.getText(source)) && node.initializer) {
      return add(node.initializer, node.parent.parent.tagName.getText(source));
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) return add(node, "");
    if (ts.isCallExpression(node) && node.expression.getText(source) === "cn") return add(node, "");
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { tags, lists };
}

/** What a class sets, without its variants (`sm:`, `has-[[data-x]]:`). A colon in brackets ends no variant. */
const sets = (name: string) => name.match(/(?:\[(?:[^[\]]|\[[^[\]]*\])*\]|\((?:[^()]|\([^()]*\))*\)|[^:])+/g)?.at(-1) ?? "";
/** A class that says a distance at the side, also none (`lg:px-0`), with or without variants. */
const saysSide = (name: string) => /^!?-?(?:p|px|pl|pr|ps|pe|m|mx|ml|mr|ms|me)-(?!auto\b)/.test(sets(name));
/** The same, but more than none. */
const isSide = (name: string) => saysSide(name) && !/^!?-?[a-z]+-0(?![.\d])/.test(sets(name));

// Not seen: a column, a frame or a second Main inside the page.
describe("one distance between a page and the sidebar", () => {
  it("is the drawn one, 20px and 32px from sm on, and the same value for extensions", () => {
    expect(PAGE_GUTTER).toBe("px-5 sm:px-8");
    // Main has no second one beside it.
    for (const file of ["src/components/layout/main.tsx", "packages/sdk-ui/src/main.tsx"]) {
      expect(parts(file).lists.flatMap(({ classes }) => classes.filter(saysSide)), file).toEqual(["px-5", "sm:px-8"]);
    }
    expect(read("packages/sdk-ui/src/main.tsx")).toContain(`export const PAGE_GUTTER = "${PAGE_GUTTER}";`);
  });

  it("is written in the two Main parts only, and taken in the listed places only", () => {
    const written = sources.filter((file) => read(file).includes("sm:px-8") && parts(file).lists.some(({ classes }) => classes.includes("sm:px-8")));
    expect(written.sort()).toEqual(["packages/sdk-ui/src/main.tsx", "src/components/layout/main.tsx"]);

    const uses = sources.filter((file) => read(file).includes("PAGE_GUTTER")).flatMap((file) => {
      const count = parts(file).lists.flatMap((list) => list.constants).filter((name) => name === "PAGE_GUTTER").length;
      return count > 0 ? [[file, count]] : [];
    });
    expect(Object.fromEntries(uses)).toEqual(Object.fromEntries(Object.entries(GUTTER_USES).map(([file, { uses: count }]) => [file, count])));
  });

  it("comes from Main: no file writes a <main> of its own beyond the listed ones", () => {
    const own = sources.filter((file) => read(file).includes("<main") && parts(file).tags.includes("main"));
    expect(own.sort()).toEqual(Object.keys(OWN_MAIN).sort());
  });

  // No element of these files, and no argument of cn() in them, holds a side distance.
  it.each([
    "src/components/page-content.tsx",
    "src/components/page-header.tsx",
    "packages/sdk-ui/src/page-content.tsx",
    "packages/sdk-ui/src/page-header.tsx",
    "src/components/agents-tab-nav.tsx",
    "src/components/metric-api-nav.tsx",
    "packages/agents/src/agent-page-layout.tsx",
  ])("is not added again by %s", (file) => {
    const { lists } = parts(file);
    expect(lists.some(({ classes }) => classes.length > 0)).toBe(true);
    expect(lists.flatMap(({ classes }) => classes.filter(isSide))).toEqual([]);
  });

  // Not seen: a distance that comes through a constant, a wrapper or a prop (`<Main className={FRAME}>`, `mainClassName`).
  it("is not changed by a class that a page writes on Main, PageHeader or PageContent, also not to none", () => {
    const page = /^(?:Main|PageHeader|PageContent)$/;
    const changed = sources
      .filter((file) => /<(?:Main|PageHeader|PageContent)\b/.test(read(file)))
      .flatMap((file) => parts(file).lists.filter(({ tag }) => page.test(tag)).flatMap(({ tag, classes }) => classes.filter(saysSide).map((name) => `${file} <${tag}> ${name}`)));
    expect(changed).toEqual([]);
  });

  it("is found behind each variant, also one in brackets", () => {
    const some = ["px-4", "!px-4", "-mx-2", "sm:px-8", "max-[640px]:px-4", "has-[[data-x]]:-mx-8", "data-[state=open]:sm:px-4", "[&>div:first-child]:pl-2", "pl-[calc(1rem-2px)]", "ps-(--gap)"];
    const none = ["p-0", "lg:px-0", "has-[[data-x]]:mx-0"];
    const noSide = ["mx-auto", "sm:mx-auto", "gap-4", "pt-0", "has-[.px-4]:gap-2"];
    const all = [...some, ...none, ...noSide];
    expect(all.filter(saysSide)).toEqual([...some, ...none]);
    expect(all.filter(isSide)).toEqual(some);
  });
});
