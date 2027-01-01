import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { PAGE_GUTTER } from "@/components/layout/main";

/**
 * A page has ONE distance from the sidebar: `PAGE_GUTTER`, which `Main` puts on
 * it. Before, `Main` had 16px and the parts inside added their own, so a page
 * stood 36, 48 or 16px from the edge, and pages with a frame of their own 24px.
 */
const root = path.resolve(__dirname, "../../..");
const sources = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "src", "packages"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((file) => file.endsWith(".tsx") && !/__tests__|\.test\.|design-fixtures|\/ui\//.test(file));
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

type ClassList = { tag: string; inMain: boolean; classes: string[]; constants: string[] };

/**
 * The class lists of a file: the class attribute of each element, and each
 * `cn()` and text outside of one (a constant). A list holds its classes, the
 * names of the constants in it, and whether it stands in a `<Main>`.
 */
function classLists(file: string): ClassList[] {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  const lists: ClassList[] = [];
  const add = (root: ts.Node, tag: string, inMain: boolean) => {
    const list: ClassList = { tag, inMain, classes: [], constants: [] };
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
  const visit = (node: ts.Node, inMain: boolean): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isJsxAttribute(node) && /^class(?:Name)?$/.test(node.name.getText(source)) && node.initializer) {
      return add(node.initializer, node.parent.parent.tagName.getText(source), inMain);
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) return add(node, "", inMain);
    if (ts.isCallExpression(node) && node.expression.getText(source) === "cn") return add(node, "", inMain);
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === "Main") {
      visit(node.openingElement, inMain);
      node.children.forEach((child) => visit(child, true));
    } else {
      ts.forEachChild(node, (child) => visit(child, inMain));
    }
  };
  visit(source, false);
  return lists;
}

/** A class that moves the content to the side, with or without a variant (`sm:`). */
const isSide = (name: string) => /^(?:[^\s[\]]+:)*!?-?(?:p|px|pl|pr|ps|pe|mx|ml|mr|ms|me)-(?!auto\b|0\b)/.test(name);
/** The same, already on a phone: no `sm:` or wider in front. */
const isSideOnPhone = (name: string) => isSide(name) && !/(?:^|:)(?:sm|md|lg|xl|2xl|@[^:]+):/.test(name);
const isCentredColumn = ({ classes }: ClassList) => classes.includes("mx-auto") && classes.some((name) => /^max-w-/.test(name));

/** The uses of `PAGE_GUTTER` in a class list: `Main`, and the parts that stand beside it. */
const GUTTER_USES: Record<string, { uses: number; why: string }> = {
  "packages/sdk-ui/src/main.tsx": { uses: 1, why: "the part itself, for extensions" },
  "src/components/app-shell.tsx": { uses: 2, why: "the top bar, and the title of a page without a header of its own: both stand outside Main" },
  "src/components/extensions/connection-sharing-section.tsx": { uses: 1, why: "the section under the setup page of a connector, outside its Main" },
  "src/components/layout/main.tsx": { uses: 1, why: "the part itself" },
};

/** Centred columns with room of their own on a phone, each outside `Main`. */
const OWN_COLUMN: Record<string, string> = {
  "packages/chat/src/chat-messages-view.tsx": "the messages of the chat",
  "packages/chat/src/conversation-column.tsx": "the message field of the chat, in line with the messages",
  "packages/extensions/src/screens/extension-settings-view.tsx": "one centred column of 576px in a <main> of its own",
};

describe("one distance between a page and the sidebar", () => {
  it("is the drawn one: 20px, and 32px from sm on", () => {
    expect(PAGE_GUTTER).toBe("px-5 sm:px-8");
  });

  it("is the same value for extensions", () => {
    expect(read("packages/sdk-ui/src/main.tsx")).toContain(`export const PAGE_GUTTER = "${PAGE_GUTTER}";`);
  });

  it("is written in no other place", () => {
    const written = sources.filter((file) => /(?<![\w-])sm:px-8(?![\w-])/.test(read(file).replace(/^\s*(\/\/|\*|\/\*).*$|\{\/\*[\s\S]*?\*\/\}/gm, "")));
    expect(written.sort()).toEqual(["packages/sdk-ui/src/main.tsx", "src/components/layout/main.tsx"]);
  });

  it("is taken by Main and by the parts beside it only", () => {
    const uses = sources.filter((file) => read(file).includes("PAGE_GUTTER")).flatMap((file) => {
      const count = classLists(file).flatMap((list) => list.constants).filter((name) => name === "PAGE_GUTTER").length;
      return count > 0 ? [[file, count]] : [];
    });
    expect(Object.fromEntries(uses)).toEqual(Object.fromEntries(Object.entries(GUTTER_USES).map(([file, { uses: count }]) => [file, count])));
  });

  it("comes from Main: no page writes a <main> of its own", () => {
    const own = sources.filter((file) => /<main[\s>]/.test(read(file).replace(/^\s*(\/\/|\*|\/\*).*$/gm, "")));
    expect(own.sort()).toEqual(Object.keys(OWN_MAIN).sort());
  });

  // The parts hold no side distance at all, on no element and in no argument of cn().
  it.each([
    "src/components/page-content.tsx",
    "src/components/page-header.tsx",
    "packages/sdk-ui/src/page-content.tsx",
    "packages/sdk-ui/src/page-header.tsx",
    "src/components/agents-tab-nav.tsx",
    "src/components/metric-api-nav.tsx",
    "packages/agents/src/agent-page-layout.tsx",
  ])("is not added again by %s, which stands inside Main", (file) => {
    const lists = classLists(file);
    expect(lists.filter(isCentredColumn).length + lists.filter(({ constants }) => constants.includes("AGENT_FRAME_MAX_WIDTH")).length).toBeGreaterThan(0);
    expect(lists.flatMap(({ classes }) => classes.filter(isSide))).toEqual([]);
    expect(lists.flatMap(({ constants }) => constants)).not.toContain("PAGE_GUTTER");
  });

  it("is on the sharing section only under a page with a Main of its own", () => {
    const route = read("src/app/connectors/[vendor]/[slug]/[subroute]/page.tsx");
    expect(route.match(/variant="under-page"/g)).toHaveLength(1);
    expect(route).toMatch(/\{setupPage\}\s+\{sharingUnderPage\}\s+<\/div>/);
    expect(route.match(/\{sharingUnderPage\}/g)).toHaveLength(1);
  });

  it("is not changed by a page that uses Main, PageHeader or PageContent", () => {
    const changed = sources.flatMap((file) =>
      /<(?:Main|PageHeader|PageContent)\b/.test(read(file))
        ? classLists(file)
            .filter(({ tag }) => /^(?:Main|PageHeader|PageContent)$/.test(tag))
            .flatMap(({ tag, classes }) => classes.filter(isSide).map((name) => `${file} <${tag}> ${name}`))
        : [],
    );
    expect(changed).toEqual([]);
  });

  it("is the line where the content starts: no page centres a narrower column inside Main", () => {
    const centred = sources.filter((file) => read(file).includes("mx-auto") && classLists(file).some((list) => list.inMain && isCentredColumn(list)));
    expect(centred).toEqual([]);
  });

  it("is the only one on a phone: no other centred column adds room of its own", () => {
    const own = sources.filter((file) => read(file).includes("mx-auto") && classLists(file).some((list) => isCentredColumn(list) && list.classes.some(isSideOnPhone)));
    expect(own.sort()).toEqual(Object.keys(OWN_COLUMN).sort());
  });
});
