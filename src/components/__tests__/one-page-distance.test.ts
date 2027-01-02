import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

/** A class in two: its variants (`sm:`, `max-[640px]:`, `has-[[data-x]]:`) and what it sets. A colon in brackets ends no variant. */
function split(name: string): { variants: string[]; sets: string } {
  const parts = name.match(/(?:\[(?:[^[\]]|\[[^[\]]*\])*\]|\((?:[^()]|\([^()]*\))*\)|[^:])+/g) ?? [];
  return { variants: parts.slice(0, -1), sets: parts.at(-1) ?? "" };
}
/** A class that says a distance at the side, also none (`lg:px-0`), with or without variants. */
const saysSide = (name: string) => /^!?-?(?:p|px|pl|pr|ps|pe|m|mx|ml|mr|ms|me)-(?!auto\b)/.test(split(name).sets);
/** The same, but more than none. */
const isSide = (name: string) => saysSide(name) && !/^!?-?[a-z]+-0(?![.\d])/.test(split(name).sets);
/** The same, already on a phone: no variant that begins at 640px or wider. */
const isSideOnPhone = (name: string) => isSide(name) && !split(name).variants.some((one) => /^(?:sm|md|lg|xl|2xl|@.+|min-\[(?:6[4-9]|[7-9]\d|\d{3,})\dpx\])$/.test(one));
const isCentredColumn = ({ classes }: ClassList) => classes.includes("mx-auto") && classes.some((name) => /^max-w-/.test(name));

type Definition = { file: string; node: ts.Node };

/** Each component of the sources: by its name in its file, and the ones that another file can take, by name. */
function components() {
  const inFile = new Map<string, Map<string, ts.Node>>();
  const shared = new Map<string, Definition[]>();
  for (const file of sources) {
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    const own = new Map<string, ts.Node>();
    const members: Array<[name: string, value: string]> = [];
    const exported = new Set<string>();
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body) own.set(node.name.text, node.body);
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) own.set(node.name.text, node.initializer);
      // `ClientsPage: clientsPage` hands a component on in an object.
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && ts.isIdentifier(node.initializer)) members.push([node.name.text, node.initializer.text]);
      if (ts.isExportSpecifier(node)) exported.add((node.propertyName ?? node.name).text);
      const statement = ts.isVariableDeclaration(node) ? node.parent.parent : node;
      if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && node.name && ts.canHaveModifiers(statement)) {
        if (ts.getModifiers(statement)?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) exported.add(node.name.getText(source));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    inFile.set(file, own);
    for (const [name, value] of [...[...exported].map((one) => [one, one]), ...members]) {
      const node = own.get(value!);
      if (node && /^[A-Z]/.test(name!)) shared.set(name!, [...(shared.get(name!) ?? []), { file, node }]);
    }
  }

  /** The tags that a part of a file draws, also through a constant or a function of the file. */
  const tagsOf = ({ file, node }: Definition): string[] => {
    const own = inFile.get(file)!;
    const tags: string[] = [];
    const seen = new Set<string>();
    const visit = (part: ts.Node): void => {
      const tag = ts.isJsxOpeningLikeElement(part) ? part.tagName.getText() : null;
      if (tag) tags.push(tag);
      const isUse = ts.isIdentifier(part) && !ts.isJsxOpeningLikeElement(part.parent) && !ts.isJsxClosingElement(part.parent) && !ts.isJsxAttribute(part.parent);
      if (isUse && own.has(part.text) && !seen.has(part.text)) {
        seen.add(part.text);
        visit(own.get(part.text)!);
      }
      ts.forEachChild(part, visit);
    };
    visit(node);
    return tags;
  };

  const known = new Map<ts.Node, boolean>();
  const drawsMain = (definition: Definition): boolean => {
    if (!known.has(definition.node)) {
      known.set(definition.node, false);
      known.set(definition.node, tagsOf(definition).some((tag) => isMain(definition.file, tag)));
    }
    return known.get(definition.node)!;
  };
  const isMain = (file: string, tag: string): boolean => {
    if (/^[Mm]ain$/.test(tag)) return true;
    const node = inFile.get(file)!.get(tag);
    return (node ? [{ file, node }] : (shared.get(tag) ?? [])).some(drawsMain);
  };
  return { tagsOf, isMain };
}

/** The uses of `PAGE_GUTTER` in a class list: `Main`, and the parts that stand beside it. */
const GUTTER_USES: Record<string, { uses: number; why: string }> = {
  "packages/sdk-ui/src/main.tsx": { uses: 1, why: "the part itself, for extensions" },
  "src/components/app-shell.tsx": { uses: 2, why: "the top bar, and the title of a page without a header of its own: both stand outside Main" },
  "src/components/extensions/connection-sharing-section.tsx": { uses: 1, why: "the section under the setup page of a connector, outside its Main" },
  "src/components/layout/main.tsx": { uses: 1, why: "the part itself" },
};

/** Files with `mx-auto` and `max-w-*` in one class list inside a `<Main>` of the same file: pages without a sidebar, so without a line to start at. */
const LONE_PAGES: Record<string, { columns: number; why: string }> = {
  "packages/mcp-server/src/index.tsx": { columns: 2, why: "the account and the consent page of a sign-in from another program: no sidebar, no top bar" },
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

  it("is found behind each variant, also one in brackets", () => {
    const onPhone = ["px-4", "!px-4", "-mx-2", "max-[640px]:px-4", "min-[320px]:px-4", "has-[[data-x]]:-mx-8", "data-[state=open]:px-4", "[&>div:first-child]:pl-2", "pl-[calc(1rem-2px)]", "ps-(--gap)"];
    const wider = ["sm:px-8", "min-[900px]:px-4", "data-[state=open]:sm:px-4"];
    const none = ["p-0", "lg:px-0", "max-[640px]:px-0", "has-[[data-x]]:mx-0"];
    const noSide = ["mx-auto", "sm:mx-auto", "gap-4", "pt-0", "has-[.px-4]:gap-2"];
    const all = [...onPhone, ...wider, ...none, ...noSide];
    expect(all.filter(saysSide)).toEqual([...onPhone, ...wider, ...none]);
    expect(all.filter(isSide)).toEqual([...onPhone, ...wider]);
    expect(all.filter(isSideOnPhone)).toEqual(onPhone);
  });

  // These seven files hold no side distance at all, on no element and in no argument of cn(). Not seen: any other part inside Main.
  it.each([
    ["src/components/page-content.tsx", true],
    ["src/components/page-header.tsx", true],
    ["packages/sdk-ui/src/page-content.tsx", true],
    ["packages/sdk-ui/src/page-header.tsx", true],
    // It stands inside PageContent, so it has no column of its own.
    ["src/components/agents-tab-nav.tsx", false],
    ["src/components/metric-api-nav.tsx", true],
    ["packages/agents/src/agent-page-layout.tsx", true],
  ])("is not added again by %s, which stands inside Main (a column of its own: %s)", (file, column) => {
    const lists = classLists(file);
    expect(lists.some((list) => isCentredColumn(list) || list.constants.includes("AGENT_FRAME_MAX_WIDTH"))).toBe(column);
    expect(lists.flatMap(({ classes }) => classes.filter(isSide))).toEqual([]);
    expect(lists.flatMap(({ constants }) => constants)).not.toContain("PAGE_GUTTER");
  });

  // Which variant of the section has the distance is rendered in connection-sharing-section-external-mcp.test.ts.
  it("is on the sharing section where the route draws it under a page with a Main of its own, and only there", () => {
    expect(classLists("src/components/extensions/connection-sharing-section.tsx").flatMap(({ classes }) => classes.filter(isSide))).toEqual([]);
    const route = read("src/app/connectors/[vendor]/[slug]/[subroute]/page.tsx");
    expect(route.match(/variant="under-page"/g)).toHaveLength(1);
    expect(route).toMatch(/\{setupPage\}\s+\{sharingUnderPage\}\s+<\/div>/);
    expect(route.match(/\{sharingUnderPage\}/g)).toHaveLength(1);
  });

  // Not seen: a distance that comes through a constant, a wrapper or a prop (`<Main className={FRAME}>`, `mainClassName`).
  it("is not changed by a class that a page writes on Main, PageHeader or PageContent, also not to none", () => {
    const changed = sources.flatMap((file) =>
      /<(?:Main|PageHeader|PageContent)\b/.test(read(file))
        ? classLists(file)
            .filter(({ tag }) => /^(?:Main|PageHeader|PageContent)$/.test(tag))
            .flatMap(({ tag, classes }) => classes.filter(saysSide).map((name) => `${file} <${tag}> ${name}`))
        : [],
    );
    expect(changed).toEqual([]);
  });

  // Not seen: a narrower width on PageHeader or PageContent (the notifications), from a constant (the setup page of a
  // connector, the agent page), or in a part that another file puts into Main (the scope page of an extension).
  it("is the line where the content starts: no <Main> has a list with mx-auto and max-w-* in its own file", () => {
    const centred = sources.filter((file) => read(file).includes("mx-auto")).flatMap((file) => {
      const count = classLists(file).filter((list) => list.inMain && isCentredColumn(list)).length;
      return count > 0 ? [[file, count]] : [];
    });
    expect(Object.fromEntries(centred)).toEqual(Object.fromEntries(Object.entries(LONE_PAGES).map(([file, { columns }]) => [file, columns])));
  });

  // Followed: each component written between <Main> and </Main>, by its name, into the file that defines it. Not seen: a Main
  // that comes through a prop or as children (`body={<Main>…</Main>}`), and a component that is handed over in a prop.
  it("is there once: no component written inside a <Main> draws a Main of its own", () => {
    const { tagsOf, isMain } = components();
    const nested = sources.flatMap((file) => {
      const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
      const found: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isJsxElement(node) && /^[Mm]ain$/.test(node.openingElement.tagName.getText())) {
          for (const tag of new Set(node.children.flatMap((child) => tagsOf({ file, node: child })))) if (isMain(file, tag)) found.push(`${file}: <${tag}>`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return found;
    });
    expect(nested).toEqual([]);
  }, 60_000);

  it("is the only one on a phone: no other centred column adds room of its own", () => {
    const own = sources.filter((file) => read(file).includes("mx-auto") && classLists(file).some((list) => isCentredColumn(list) && list.classes.some(isSideOnPhone)));
    expect(own.sort()).toEqual(Object.keys(OWN_COLUMN).sort());
  });
});
