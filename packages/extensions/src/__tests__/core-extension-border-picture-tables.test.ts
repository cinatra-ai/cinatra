// cinatra#7997: core holds no table that gives an extension a picture. The border check
// (scripts/ci/core-extension-border-gate.mjs, rule `extension-picture-table-in-core`) reads the tables
// of core product code; docs/internals/contracts/core-extension-border.md states what it reads. Every
// case first asserts that the rule exists, so on a tree without it a case fails by assertion.

import { beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type Finding = { rule: string; file: string; line: number; detail: string };
type Entry = { rule: string; key: string; reason: string };
type Names = Map<string, string[]>;
type Gate = {
  KNOWN_RULES: Set<string>;
  FLOOR_FILE: string;
  extensionPictureNames: (packs: Iterable<string>, manifests: Map<string, unknown>) => Names;
  scanExtensionPictureTables: (input: { file: string; text: string; names: Names }) => Finding[];
  scanRepository: (input: Record<string, unknown>) => { findings: Finding[] };
  checkFloorAgainstBase: (input: { repoRoot: string; env: Record<string, string> }) => { ok: boolean; growth: string[] };
};
type FloorFixture = {
  makeFloorRepo: (input: { base: Record<string, unknown>; head: Record<string, unknown> }) => { root: string; cleanup: () => void };
  PULL_REQUEST_RUN: Record<string, string>;
};

const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
const load = (...parts: string[]) => import(pathToFileURL(path.join(REPO_ROOT, "scripts", ...parts)).href);
const gate = (await load("ci", "core-extension-border-gate.mjs")) as unknown as Gate;
const floor = (await load("audit", "__tests__", "floor-base-fixture.mjs")) as unknown as FloorFixture;

const RULE = "extension-picture-table-in-core";
const SVG = '<svg viewBox="0 0 24 24"><path d="M1 1h22v22H1z" /></svg>';

// Three made-up vendors' connectors, one of them without the usual ending; one whose name is a common word; two agents.
const PACKS = [
  ...["@example-org/quillpress-connector", "@example-org/inkwell-connector", "@example-vendor/pennant", "@example-vendor/lantern-artifact", "@example-org/email-connector"],
  ...["@example-org/planner-agent", "@example-vendor/writer"],
];
const MANIFESTS = new Map<string, unknown>([
  ["@example-org/quillpress-connector", { cinatra: { kind: "connector", displayName: "QuillPress", slug: "quill-site", pairedBrand: "Quill" } }],
  ["@example-org/inkwell-connector", { cinatra: { kind: "connector", displayName: "Inkwell Cloud", llmProvider: { provider: "inkcloud" } } }],
  ["@example-vendor/pennant", { cinatra: { kind: "connector", displayName: "Pennant Cloud" } }],
  ["@example-vendor/lantern-artifact", { cinatra: { kind: "connector", displayName: "Lantern Cloud", slug: "lantern-site" } }],
  ["@example-vendor/writer", { cinatra: { kind: "agent", displayName: "Writer" } }],
  ["@example-org/email-connector", { cinatra: { kind: "connector", displayName: "Email" } }],
  ["@example-org/planner-agent", { cinatra: { kind: "agent", displayName: "Planner" } }],
]);
const scan = (text: string, file = "src/components/tile.tsx") =>
  gate.scanExtensionPictureTables({ file, text, names: gate.extensionPictureNames(PACKS, MANIFESTS) }).map((f) => `${f.line} ${f.detail}`);

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), "the gate has the rule extension-picture-table-in-core").toBe(true);
});

describe("core/extension border — a table that gives an extension a picture", () => {
  it("refuses a Map from the name of a connector to its mark", () => {
    expect(scan(`const ICONS = new Map([\n  ["quillpress", ${SVG}],\n  ["Inkwell Cloud", ${SVG}],\n]);`)).toEqual([
      "2 quillpress (pair)",
      "3 Inkwell Cloud (pair)",
    ]);
  });

  it("refuses an object keyed by the name, under each name a connector has", () => {
    for (const name of ["@example-org/quillpress-connector", "quillpress-connector", "quillpress", "quill-site", "QuillPress", "Quill", "quill", "inkcloud", "@example-vendor/pennant", "pennant", "Pennant Cloud", "lantern-artifact", "lantern", "Lantern Cloud", "lantern-site"]) {
      expect(scan(`const LOGOS: Record<string, string> = { "${name}": "/marks/one.svg" };`)).toEqual([`1 ${name} (object key)`]);
    }
  });

  it("refuses a list of records that hold the name beside the picture", () => {
    expect(scan(`const LOGOS = [{ name: "QuillPress", logo: "/marks/one.png?v=2" }, { id: "inkwell", icon: ${SVG} }];`)).toEqual([
      "1 QuillPress (record)",
      "1 inkwell (record)",
    ]);
  });

  it("refuses a row that refers to its picture by name", () => {
    expect(scan('function InkwellLogo() {\n  return <svg />;\n}\nconst MARKS = { "Inkwell Cloud": InkwellLogo };')).toEqual(["4 Inkwell Cloud (object key)"]);
    expect(scan('import { Globe } from "lucide-react";\nconst TILES = [{ name: "QuillPress", icon: Globe }];')).toEqual(["2 QuillPress (record)"]);
    expect(scan('const blueSquare = <svg />;\nconst MARKS = new Map([["quill-site", blueSquare]]);')).toEqual(["2 quill-site (pair)"]);
  });

  // One row per form: what the file holds before the table, the value beside the name, and whether it is a picture.
  const FORMS: [string, string, string, boolean][] = [
    ["JSX", "", "<svg />", true],
    ["a function in the row that returns JSX", "", "() => <svg />", true],
    ["a function in the row that returns text", "", '() => "Quill"', false],
    ["a method that returns JSX", "", "{ icon() { return <svg />; } }", true],
    ["a getter that returns JSX", "", "{ get icon() { return <svg />; } }", true],
    ["an image address in a nested object", "", "{ label: 'Site', logo: 'data:image/svg+xml;base64,AA==' }", true],
    ["an address of a page in a nested object", "", "{ label: 'Site', href: '/connectors/svg' }", false],
    ["SVG path data", "", '"M1 1h22v22H1z"', true],
    ["SVG path data in a nested object", "", '{ label: "Site", d: "M1 1h22v22H1z" }', true],
    ["SVG path data in a constant", 'const QUILL = "M1 1h22v22H1z";', "QUILL", true],
    ["a picture in an array", "", "[<svg />]", true],
    ["a condition", "", "dark ? <svg /> : null", true],
    ["the other branch of a condition", "", "dark ? null : <svg />", true],
    ["a picture after &&", "", "enabled && <svg />", true],
    ["a picture after ||", "", "custom || <svg />", true],
    ["a picture after ??", "", "custom ?? <svg />", true],
    ["an imported image file", 'import mark from "./quill.svg";', "mark", true],
    ["an imported image in a file where a function uses the name again", 'import mark from "./quill.svg";\nconst f = (mark: string) => mark;', "mark", true],
    ["a component imported from a file that the tree does not hold", 'import { QuillLogo } from "./quill-logo";', "QuillLogo", false],
    ["a property of a constant of the file", "const marks = { site: <svg />, name: 'Desk' } as const;", "marks.site", true],
    ["a property in brackets", "const marks = { 'a site': <svg /> };", 'marks["a site"]', true],
    ["a property of the same constant that holds text", "const marks = { site: <svg />, name: 'Desk' };", "marks.name", false],
    ["a property that the constant does not hold", "const marks = { site: <svg /> };", "marks.other", false],
    ["a property under a name of the program", "const marks = { site: <svg /> };\nconst kind = 'site';", "marks[kind]", false],
    ["a property of a property", "const marks = { sites: { desk: <svg /> } };", "marks.sites.desk", true],
    ["a shorthand property", "const site = <svg />;\nconst marks = { site };", "marks.site", true],
    ["a property that names a component", "function Site() { return <svg />; }\nconst marks = { site: Site };", "marks.site", true],
    ["a property that is a method", "const marks = { site() { return <svg />; } };", "marks.site", true],
    ["two properties of one constant, the second a picture", "const marks = { name: 'Desk', site: <svg /> };", "[marks.name, marks.site]", true],
    ["a property that leads back to itself", "const marks = { site: marks.site };", "marks.site", false],
    ["a property of a variable that is no constant", "let marks = { site: <svg /> };", "marks.site", false],
    ["a property of an object with a spread", "const all = { site: <svg /> };\nconst marks = { ...all };", "marks.site", false],
    ["a name taken out of an object", "const marks = { site: <svg /> };\nconst { site } = marks;", "site", false],
    ["a class of the file", "class QuillLogo { render() { return <svg />; } }", "QuillLogo", false],
    ["an icon of a whole icon package", 'import * as Icons from "lucide-react";', "Icons.Globe", true],
    ["the address of an imported image", 'import mark from "./quill.svg";', "mark.src", true],
    ["the width of an imported image", 'import mark from "./quill.svg";', "mark.width", false],
    ["the name that an icon carries", 'import { Globe } from "lucide-react";', "Globe.displayName", false],
    ["an icon made by a call of an icon package", 'import { createLucideIcon } from "lucide-react";', 'createLucideIcon("Quill", [])', true],
    ["such an icon in a constant", 'import { createLucideIcon } from "lucide-react";\nconst Quill = createLucideIcon("Quill", []);', "Quill", true],
    ["an element made by a call", 'import { createElement } from "react";', 'createElement("svg")', true],
    ["an element made by a call of the whole of React", 'import * as React from "react";', 'React.createElement("svg")', true],
    ["an element made by a call of the default export of React", 'import React from "react";', 'React.createElement("svg")', true],
    ["another value of React", 'import React, { useId } from "react";', "[useId(), React.version, React]", false],
    ["a function of that name from another package", 'import { createElement } from "made-up";', 'createElement("svg")', false],
    ["a call of a component of the file", "function mark() { return <svg />; }", "mark()", true],
    ["a call of a function that returns text", 'function label() { return "Quill"; }', "label()", false],
    ["an awaited call of a function that returns an image address", 'export async function mark() { return "/marks/quill.svg"; }', "await mark()", true],
    ["an awaited call after ??", 'export async function mark() { return "/marks/quill.svg"; }', "given ?? (await mark())", true],
    ["an awaited call in a constant", 'export async function load() { return "/marks/quill.svg"; }\nconst mark = await load();', "mark", true],
    ["an awaited call of a function that returns text", 'export async function label() { return "Quill"; }', "await label()", false],
    ["an awaited picture that is only compared", 'export async function mark() { return "/marks/quill.svg"; }', "(await mark()) !== undefined", false],
    ["the address that an awaited call gives", 'import mark from "./quill.svg";\nexport async function read() { return mark; }', '(await read()).src', true],
    ["the width that an awaited call gives", 'import mark from "./quill.svg";\nexport async function read() { return mark; }', '(await read()).width', false],
    ["the address of a constant that holds an awaited call", 'import mark from "./quill.svg";\nexport async function read() { return mark; }\nconst m = await read();', 'm.src', true],
    ["the width of a constant that holds an awaited call", 'import mark from "./quill.svg";\nexport async function read() { return mark; }\nconst m = await read();', 'm.width', false],
    ["the address that a call gives", 'import mark from "./quill.svg";\nfunction read() { return mark; }', 'read().src', true],
    ["the width that a call gives", 'import mark from "./quill.svg";\nfunction read() { return mark; }', 'read().width', false],
    ["the address that a call of an arrow function gives", 'import mark from "./quill.svg";\nconst read = () => mark;', 'read()?.src', true],
    ["a property of the object that a call gives", "function marks() { if (dark) return { site: 'Desk' }; return { site: <svg />, name: 'Desk' }; }", 'marks().site', true],
    ["a property without a picture of the object that a call gives", "function marks() { return { site: <svg />, name: 'Desk' }; }", 'marks().name', false],
    ["a property of what a method gives", 'const all = { marks() { return { site: <svg /> }; } };', 'all.marks().site', true],
    ["a property of what a getter gives", 'const all = { get marks() { return { site: <svg /> }; } };', 'all.marks.site', true],
    ["the width of a choice", 'import mark from "./quill.svg";\nimport light from "./light.svg";', '(dark ? mark : light).width', false],
    ["a property of a function that is not called", 'import mark from "./quill.svg";\nfunction read() { return mark; }', 'read.src', false],
    ["a property of what an icon package makes", 'import { createLucideIcon } from "lucide-react";', 'createLucideIcon("Quill", []).src', false],
    ["a call that leads back to itself", 'function read() { return read().site; }', 'read().site', false],
    ["a call that only takes a picture", "", "count(<svg />)", false],
    ["a component behind memo", 'import { memo } from "react";\nconst Quill = memo(function Quill() { return <svg />; });', "Quill", true],
    ["a component of the file behind memo", 'import * as React from "react";\nfunction Mark() { return <svg />; }\nconst Quill = React.memo(Mark);', "Quill", true],
    ["a component behind forwardRef", 'import { forwardRef } from "react";\nconst Quill = forwardRef<SVGSVGElement, Props>((props, ref) => <svg ref={ref} />);', "Quill", true],
    ["a component behind memo and forwardRef", 'import React from "react";', "React.memo(React.forwardRef(() => <svg />))", true],
    ["a function behind memo that draws nothing", 'import { memo } from "react";', "memo(() => null)", false],
    ["a picture behind useMemo", 'import { useMemo } from "react";', "useMemo(() => { if (dark) return null; return <svg />; }, [dark])", true],
    ["a text behind useMemo", 'import { useMemo } from "react";', 'useMemo(() => "Quill", [])', false],
    ["a picture that useMemo only depends on", 'import { useMemo } from "react";\nimport mark from "./quill.svg";', 'useMemo(() => "Quill", [mark])', false],
    ["memo of another package", 'import { memo } from "made-up";', "memo(() => <svg />)", false],
    ["memo itself", 'import { memo } from "react";', "memo", false],
    ["a component that is loaded later", 'import { lazy } from "react";\nconst Quill = lazy(() => import("./quill"));', "Quill", true],
    ["such a component of Next.js", 'import dynamic from "next/dynamic";\nconst Quill = dynamic(() => import("./quill").then((m) => m.Quill), { ssr: false });', "Quill", true],
    ["a function named dynamic from another package", 'import dynamic from "made-up";', 'dynamic(() => import("./quill"))', false],
    ["a component of the file", "function QuillLogo() { return <svg />; }", "QuillLogo", true],
    ["an overloaded component of the file", "function QuillLogo(a: string): unknown;\nfunction QuillLogo(a?: unknown) { return <svg />; }", "QuillLogo", true],
    ["a component of the file written as a constant", "const QuillLogo = () => <svg />;", "QuillLogo", true],
    ["a constant of the file that holds JSX", "const mark = <svg />;", "mark", true],
    ["a constant of the file that holds an image address", 'const mark = "/marks/quill.svg" as const;', "mark", true],
    ["a constant of the file that holds a record with a picture", 'const QUILL = { label: "Site", logo: "/marks/quill.svg" };', "QUILL", true],
    ["a constant that names a component", "const Logo = () => <svg />;\nconst Mark = Logo;", "Mark", true],
    ["a name for a picture in a condition", "const mark = <svg />;", "dark ? mark : null", true],
    ["an icon of an icon package", 'import { Globe } from "lucide-react";', "Globe", true],
    ["an icon of an entry of an icon package", 'import { FaPen } from "react-icons/fa6";', "FaPen", true],
    ["the default export of an icon's own module", 'import SiQuill from "@icons-pack/react-simple-icons/icons/SiQuill.mjs";', "SiQuill", true],
    ["a value of any other package", 'import { QuillSchema } from "zod";', "QuillSchema", false],
    ["a variable that is no constant", "let mark = <svg />;", "mark", false],
    ["a constant that holds text", 'const QuillLogo = "Quill";', "QuillLogo", false],
    ["a function that returns text", 'function QuillLogo() { return "Quill"; }', "QuillLogo", false],
    ["a name that nothing in the file declares", "", "QuillLogo", false],
    ["two constants that name each other", "const a = b;\nconst b = a;", "a", false],
    ["a picture after &&", "const mark = <svg />;", "shown && mark", true],
    ["an image address after &&", "", 'shown && "/marks/quill.svg"', true],
    ["a constant with a picture before &&", 'const banner = shown ? "/header.png" : null;', 'banner && "text-background"', false],
    ["an imported image before &&", 'import banner from "./header.png";', 'banner && "text-background"', false],
    ["a constant that holds such a condition", 'const banner = "/header.png";\nconst tone = banner && "text-background";', "tone", false],
    ["a picture on both sides of &&", 'const mark = <svg />;', "mark && mark", true],
    ["a name for a picture before ||", "const mark = <svg />;", 'mark || "Quill"', true],
    ["an imported image in a file where a parameter has its name", 'import mark from "./quill.svg";\nconst rows = (mark: string) => ({ inkwell: mark });', "mark", true],
  ];
  it.each(FORMS)("reads %s", (_form, before, value, picture) => {
    const at = before.split("\n").length + 1;
    expect(scan(`${before}\nconst T = { quillpress: ${value} };`)).toEqual(picture ? [`${at} quillpress (object key)`] : []);
    expect(scan(`${before}\nconst T = [{ name: "quillpress", value: ${value} }];`)).toEqual(picture ? [`${at} quillpress (record)`] : []);
    expect(scan(`${before}\nconst T = [["quillpress", ${value}]];`)).toEqual(picture ? [`${at} quillpress (pair)`] : []);
  });

  // One row per form: the element or the code, and what the rule says of it.
  const ELEMENTS: [string, string, string[]][] = [
    ["an address of an image", '<Tile name="QuillPress" logo="/marks/one.svg" />', ["1 QuillPress (JSX properties)"]],
    ["an element", '<Tile logo={<svg />} name={"quillpress"} />', ["1 quillpress (JSX properties)"]],
    ["the picture of the name itself", '<img alt="Inkwell Cloud" src="/marks/one.png" />', ["1 Inkwell Cloud (JSX properties)"]],
    ["no picture", '<Tile name="QuillPress" href="/connectors" open />', []],
    ["a picture for another name", '<Tile name="Quill presses" logo="/marks/one.svg" />', []],
    ["a picture on another element", '<><Tile name="QuillPress" /><img src="/marks/one.svg" /></>', []],
    ["properties that a spread brings", '<Tile name="QuillPress" {...{ logo: <svg /> }} />', []],
    ["a common word", '<Tile name="Email" logo={<svg />} />', []],
  ];
  it.each(ELEMENTS)("reads a name in a JSX element beside %s", (_form, element, found) => {
    expect(scan(`const T = ${element};`)).toEqual(found);
  });

  const CONDITIONS: [string, string, string[]][] = [
    ["a choice", 'const T = name === "QuillPress" ? <svg /> : null;', ["1 QuillPress (condition)"]],
    ["a choice with the name on the left", 'const T = "QuillPress" == name ? "/marks/one.svg" : null;', ["1 QuillPress (condition)"]],
    ["&&", 'const T = name === "QuillPress" && <svg />;', ["1 QuillPress (condition)"]],
    ["one of two names", 'const T = (name === "QuillPress" || name === "Pennant Cloud") ? <svg /> : null;', ["1 QuillPress (condition)", "1 Pennant Cloud (condition)"]],
    ["a name and something else", 'const T = on && name === "QuillPress" ? <svg /> : null;', ["1 QuillPress (condition)"]],
    ["an if", 'function mark(name) {\n  if (name === "QuillPress") return <svg />;\n  return null;\n}', ["2 QuillPress (condition)"]],
    ["an if with a block", 'function mark(name) {\n  if (name === "QuillPress") {\n    return "/marks/one.svg";\n  }\n}', ["2 QuillPress (condition)"]],
    ["the picture for every other name", 'const T = name === "QuillPress" ? null : <svg />;', []],
    ["a name that is not asked for", 'const T = name !== "QuillPress" ? <svg /> : null;', []],
    ["a text", 'const T = name === "QuillPress" ? "Quill" : <svg />;', []],
    ["a short name, which the vendor rules read", 'const T = name === "quillpress" ? <svg /> : null;', []],
    ["a picture that is only asked for, in an if", 'import mark from "./quill.svg";\nfunction f(name) { if (name === "QuillPress" && mark.blurDataURL) return "available"; }', []],
    ["a picture that is only asked for, in a choice", 'import mark from "./quill.svg";\nconst T = on || (name === "QuillPress" && mark) ? "available" : null;', []],
    ["a picture that is only asked for, before &&", 'import mark from "./quill.svg";\nconst T = name === "QuillPress" && mark && "available";', []],
    ["a picture that is only asked for, after !", 'import mark from "./quill.svg";\nconst T = !(name === "QuillPress" && mark);', []],
    ["a picture that is only asked for, in Boolean", 'import mark from "./quill.svg";\nconst T = Boolean(name === "QuillPress" && mark);', []],
    ["a choice that is only asked for", 'import mark from "./quill.svg";\nconst T = (name === "QuillPress" ? mark : null) ? "available" : null;', []],
    ["a picture in a choice that is only asked for", 'import mark from "./quill.svg";\nconst T = (on ? name === "QuillPress" && mark : null) ? "available" : null;', []],
    ["a choice that is only compared with ===", 'import mark from "./quill.svg";\nfunction f(name) { if ((name === "QuillPress" ? mark.blurDataURL : other) === undefined) return "missing"; }', []],
    ["a choice that is only compared with !==", 'import mark from "./quill.svg";\nfunction f(name) { if ((name === "QuillPress" ? mark.blurDataURL : other) !== undefined) return "missing"; }', []],
    ["a choice that is only compared with ==", 'import mark from "./quill.svg";\nfunction f(name) { if ((name === "QuillPress" ? mark.blurDataURL : other) == undefined) return "missing"; }', []],
    ["a choice that is only compared with !=", 'import mark from "./quill.svg";\nfunction f(name) { if ((name === "QuillPress" ? mark.blurDataURL : other) != undefined) return "missing"; }', []],
    ["a choice that is only compared, on the right", 'import mark from "./quill.svg";\nconst T = undefined !== (name === "QuillPress" ? mark.src : null);', []],
    ["a choice whose type is asked for", 'import mark from "./quill.svg";\nconst T = typeof (name === "QuillPress" ? mark.src : null) === "string";', []],
    ["an awaited choice that is only compared", 'import mark from "./quill.svg";\nasync function f(name) { return (await (name === "QuillPress" ? mark.src : null)) !== null; }', []],
    ["a picture that is only asked for, in a while", 'import mark from "./quill.svg";\nfunction f(name) { while (name === "QuillPress" && mark.src) next(); }', []],
    ["a picture that is only asked for, in a do", 'import mark from "./quill.svg";\nfunction f(name) { do next(); while (name === "QuillPress" && mark.src); }', []],
    ["a picture that is only asked for, in a for", 'import mark from "./quill.svg";\nfunction f(name) { for (; name === "QuillPress" && mark.src; ) next(); }', []],
    // Here and in "asked for and given" the condition that is only asked starts on line 3, and the one that gives the picture on line 2.
    ["a picture that is compared and given", 'import mark from "./quill.svg";\nconst T = (\n  name === "QuillPress" ? mark.src : null) !== null && name === "QuillPress" ? mark.src : null;', ["2 QuillPress (condition)"]],
    ["an awaited picture in a choice", 'export async function load() { return "/marks/quill.svg"; }\nexport const T = name === "QuillPress" ? await load() : null;', ["2 QuillPress (condition)"]],
    ["an awaited choice", 'import mark from "./quill.svg";\nexport const T = await (name === "QuillPress" ? mark : null);', ["2 QuillPress (condition)"]],
    ["a picture in the body of a for", 'import mark from "./quill.svg";\nfunction f(name) { for (;;) { if (name === "QuillPress") return mark; } }', ["2 QuillPress (condition)"]],
    ["the width of a choice", 'import mark from "./quill.svg";\nconst T = (name === "QuillPress" ? mark : other).width;', []],
    ["the width after &&", 'import mark from "./quill.svg";\nconst T = (name === "QuillPress" && mark).width;', []],
    ["a property of a choice that holds no picture", 'const T = (name === "QuillPress" ? { icon: <svg />, label: "Desk" } : other).label;', []],
    ["a property of a choice that is empty for the name", 'const T = (name === "QuillPress" ? { icon: null, banner: <svg /> } : { icon: <svg /> }).icon;', []],
    ["a property of an awaited choice that is empty for the name", 'export const T = (await (name === "QuillPress" ? { icon: null, banner: <svg /> } : { icon: <svg /> })).icon;', []],
    ["a property in brackets of a choice that is empty for the name", 'const T = (name === "QuillPress" ? { icon: null, banner: <svg /> } : { icon: <svg /> })["icon"];', []],
    ["a picture in the start of a for", 'import mark from "./quill.svg";\nfor (let x = name === "QuillPress" && mark; ; ) next(x);', ["2 QuillPress (condition)"]],
    ["a picture that is asked for and given", 'import mark from "./quill.svg";\nconst T = (\n  name === "QuillPress" && mark) ? mark : null;', ["2 QuillPress (condition)"]],
    ["a picture before ||", 'const T = (name === "QuillPress" && <svg />) || other;', ["1 QuillPress (condition)"]],
    ["a picture after another condition", 'const T = on && (name === "QuillPress" && <svg />);', ["1 QuillPress (condition)"]],
    ["a picture in the answer of an if", 'function f(name) { if (on) return name === "QuillPress" && <svg />; }', ["1 QuillPress (condition)"]],
    ["a picture put into a variable", 'function f(name) {\n  let icon = null;\n  if (name === "QuillPress") {\n    icon = <svg />;\n  }\n  return icon;\n}', ["3 QuillPress (condition)"]],
    ["a picture put into a variable, without a block", 'let icon;\nif (name === "QuillPress") icon = "/marks/one.svg";', ["2 QuillPress (condition)"]],
    ["a component put into a variable", 'import { Globe } from "lucide-react";\nlet Icon;\nif (name === "QuillPress") Icon = Globe;', ["3 QuillPress (condition)"]],
    ["a picture put into a variable in an else if", 'let icon;\nif (on) icon = null;\nelse if (name === "QuillPress") icon ??= <svg />;', ["3 QuillPress (condition)"]],
    ["a picture put into a variable that is still empty", 'if (name === "QuillPress") icon ||= <svg />;', ["1 QuillPress (condition)"]],
    ["a picture handed to a call behind void", 'if (name === "QuillPress") void save(<svg />);', ["1 QuillPress (condition)"]],
    ["a picture put into a property", 'if (name === "QuillPress") row.icon = <svg />;', ["1 QuillPress (condition)"]],
    ["a picture put into a variable by an inner if", 'if (name === "QuillPress") { if (dark) icon = <svg />; }', ["1 QuillPress (condition)"]],
    ["a picture put into a variable for every other name", 'if (name === "QuillPress") icon = null; else icon = <svg />;', []],
    ["a text put into a variable", 'if (name === "QuillPress") label = "Quill";', []],
    ["what a comparison with a picture gives, put into a variable", 'import mark from "./quill.svg";\nif (name === "QuillPress") ready = mark.src !== undefined;', []],
    ["a picture handed to a list", 'if (name === "QuillPress") rows.push({ key: "site", icon: <svg /> });', ["1 QuillPress (condition)"]],
    ["a list of pictures spread into a call", 'const icons = [<svg />];\nif (name === "QuillPress") rows.push(...icons);', ["2 QuillPress (condition)"]],
    ["a chosen list of pictures spread into a call after a text", 'if (name === "QuillPress") rows.push("Quill", ...(dark ? [{ icon: <svg /> }] : []));', ["1 QuillPress (condition)"]],
    ["a list of pictures spread into a list", 'const icons = [<svg />];\nif (name === "QuillPress") rows = [...rows, ...icons];', ["2 QuillPress (condition)"]],
    ["a list of texts spread into a call", 'const labels = ["Quill", "Press"];\nif (name === "QuillPress") rows.push(...labels);', []],
    ["a list of functions written in the if, spread into a call", 'if (name === "QuillPress") rows.push(...[() => <svg />]);', []],
    ["a picture handed to a setter", 'if (name === "QuillPress") { setIcon(<svg />); }', ["1 QuillPress (condition)"]],
    ["a picture handed to an awaited call", 'import mark from "./quill.svg";\nasync function f(name) { if (name === "QuillPress") await save(name, mark.src); }', ["2 QuillPress (condition)"]],
    ["a text handed to a call", 'if (name === "QuillPress") rows.push("Quill");', []],
    ["a picture that a call only asks for", 'import mark from "./quill.svg";\nfunction f(name) { if (name === "QuillPress") { if (isLoaded(mark.src)) return "ready"; } }', []],
    ["a picture that is only logged", 'import mark from "./quill.svg";\nif (name === "QuillPress") console.debug(mark.src);', []],
    ["a function that gives a picture, in an object handed to a call", 'if (name === "QuillPress") register({ render: () => <svg /> });', []],
    ["a method that gives a picture, in an object handed to a call", 'if (name === "QuillPress") register({ render() { return <svg />; } });', []],
    ["a function that gives a picture, put into a property", 'if (name === "QuillPress") row.render = () => <svg />;', []],
    ["a picture beside such a function", 'if (name === "QuillPress") register({ render: () => null, icon: <svg /> });', ["1 QuillPress (condition)"]],
    ["a component of the file in an object handed to a call", 'function Mark() { return <svg />; }\nif (name === "QuillPress") register({ icon: Mark });', ["2 QuillPress (condition)"]],
    ["a picture put into a variable by a function in the block", 'if (name === "QuillPress") { on(() => { icon = <svg />; }); }', []],
    ["a function that only stands in the block", 'function f(name) { if (name === "QuillPress") { run(() => { return <svg />; }); } }', []],
  ];
  it.each(CONDITIONS)("reads a display name in a condition: %s", (_form, code, found) => {
    expect(scan(code)).toEqual(found);
  });

  it("follows a name by the scopes of its file", () => {
    const mark = "const mark = <svg />;\n";
    expect(scan(`${mark}const rows = (mark: string) => [{ name: "quillpress", value: mark }];`)).toEqual([]);
    expect(scan(`${mark}function rows() {\n  const mark = "Quill";\n  return { quillpress: mark };\n}`)).toEqual([]);
    expect(scan(`function rows() {\n  const mark = <svg />;\n  return { quillpress: mark };\n}`)).toEqual(["3 quillpress (object key)"]);
    expect(scan(`${mark}const T = [{ name: "quillpress", mark }];`)).toEqual(["2 quillpress (record)"]);
    expect(scan(`${mark}try { run(); } catch (mark) {\n  log({ name: "quillpress", mark }, { quillpress: mark });\n}`)).toEqual([]);
    expect(scan(`${mark}function rows() {\n  if (on) { var mark = "Quill"; }\n  return { quillpress: mark };\n}`)).toEqual([]);
    expect(scan(`${mark}const f = function mark() {\n  return { quillpress: mark };\n};`)).toEqual([]);
    expect(scan(`${mark}for (const mark of names) use({ quillpress: mark });`)).toEqual([]);
  });

  it("follows a property by the scopes of its file, and never into a parameter", () => {
    const marks = "const marks = { site: <svg /> };\n";
    expect(scan(`${marks}const rows = () => ({ quillpress: marks.site });`)).toEqual(["2 quillpress (object key)"]);
    expect(scan(`${marks}const rows = (marks: Marks) => ({ quillpress: marks.site });`)).toEqual([]);
    expect(scan("const rows = (marks = { site: <svg /> }) => ({ quillpress: marks.site });")).toEqual([]);
    expect(scan(`${marks}function rows() {\n  const marks = { site: "Quill" };\n  return { quillpress: marks.site };\n}`)).toEqual([]);
  });

  it("passes a table that holds no picture, and a picture that no extension's name stands beside", () => {
    expect(scan('import type { QuillMark } from "./marks";\nconst T = { quillpress: "Quill", inkwell: { label: "Ink", href: "/connectors" } };')).toEqual([]);
    expect(scan(`const T = { error: ${SVG}, "quillpress-other": ${SVG}, Quillpresses: ${SVG} };`)).toEqual([]);
    expect(scan(`const T = [{ label: "The QuillPress site", icon: ${SVG} }];`)).toEqual([]);
    expect(scan("const T = connectors.map((c) => ({ name: c.name, logo: c.logo }));")).toEqual([]);
  });

  it("passes a button for the action that a connector shares its name with, not its package name", () => {
    const names = gate.extensionPictureNames(["@example-org/resend-connector"], new Map([["@example-org/resend-connector", { cinatra: { kind: "connector", displayName: "Resend" } }]]));
    const buttons = 'const T = [{ id: "resend", label: "Resend", icon: <svg /> }, { id: "resend-connector", icon: <svg /> }];';
    expect(gate.scanExtensionPictureTables({ file: "src/components/tile.tsx", text: buttons, names }).map((f) => f.detail)).toEqual(["resend-connector (record)"]);
  });

  it("passes a generic icon for a common word and for an agent's short name, not for their package names", () => {
    expect(scan(`const KIND_ICONS = { email: ${SVG}, Email: ${SVG}, planner: ${SVG}, Planner: ${SVG}, writer: ${SVG} };`)).toEqual([]);
    expect(scan(`const T = { "email-connector": ${SVG}, "planner-agent": ${SVG}, "@example-vendor/writer": ${SVG} };`)).toEqual([
      "1 email-connector (object key)",
      "1 planner-agent (object key)",
      "1 @example-vendor/writer (object key)",
    ]);
  });

  /** Whether the rule takes a text for a drawing. */
  const isDrawing = (text: string) => {
    const found = scan(`const T = { quillpress: ${JSON.stringify(text)} };`);
    expect(["", "1 quillpress (object key)"]).toContain(found.join());
    return found.length === 1;
  };

  // One row per reason to pass a text: the text, and the same text with only that fault put right, which is a drawing.
  it.each([
    ["the first command is no move", "h2v3", "M1 1h2v3"],
    ["a move alone draws nothing", "M1 1", "M1 1h2"],
    ["moves and a close draw nothing", "M1 1M2 2z", "M1 1M2 2h1z"],
    ["a move with three numbers", "M1 1 2h3", "M1 1 2 2h3"],
    ["a line with one number", "M1 1l2", "M1 1l2 3"],
    ["a horizontal line without a number", "M1 1h", "M1 1h2"],
    ["a vertical line without a number", "M1 1v", "M1 1v2"],
    ["a cubic curve with three numbers", "M1 1c1 2 3", "M1 1c1 2 3 4 5 6"],
    ["a cubic curve with four numbers", "M1 1c1 2 3 4", "M1 1c1 2 3 4 5 6"],
    ["a smooth cubic curve with two numbers", "M1 1s1 2", "M1 1s1 2 3 4"],
    ["a quadratic curve with two numbers", "M1 1q1 2", "M1 1q1 2 3 4"],
    ["a smooth quadratic curve with one number", "M1 1t2", "M1 1t2 3"],
    ["an arc with six numbers", "M1 1a1 2 0 0 1 5", "M1 1a1 2 0 0 1 5 6"],
    ["a close with a number", "M1 1h2z3", "M1 1h2z"],
    ["the first flag of an arc is a 2", "M1 1a1 2 0 2 1 5 6", "M1 1a1 2 0 1 1 5 6"],
    ["the second flag of an arc is a 2", "M1 1a1 2 0 1 2 5 6", "M1 1a1 2 0 1 1 5 6"],
    ["a comma before the first number", "M,1 1h2", "M1 1h2"],
    ["a comma behind the last number", "M1 1h2,", "M1 1h2"],
    ["a letter that is no command", "M1 1h2p3", "M1 1h2v3"],
    ["a word behind the drawing", "M1 1h2 px", "M1 1h2"],
  ])("passes a text because of one fault: %s", (_fault, text, drawing) => {
    expect({ text: isDrawing(text), drawing: isDrawing(drawing) }).toEqual({ text: false, drawing: true });
  });

  it.each(["M1.2.3 LTS", "M4 Max", "Move 3 files to the folder"])("passes the ordinary text %j", (text) => {
    expect(isDrawing(text)).toBe(false);
  });

  it.each([
    ["commas between numbers", "M1,1L2,3"],
    ["an exponent", "M1 1h3e1"],
    ["a plus sign", "M1 1h+2"],
    ["a number that ends in its point", "M1 1h2."],
    ["numbers without a gap", "M1 1l.5.5-1-2"],
    ["arc flags without a gap", "M1 1a2 2 0 012 2"],
    ["a second arc without its letter, its flags without a gap", "M1 1a2 2 0 0 1 2 2 2 2 0 013 3"],
    ["lines behind a move without a letter", "m1 1 2 2"],
    ["space around it", "  M1 1h2\n"],
  ])("reads a drawing written with %s", (_form, text) => {
    expect(isDrawing(text)).toBe(true);
  });

  // Copied from core on the day of this rule; of the two brand drawings the first points, closed.
  it.each([
    ["the status banner, lines behind a move", "m8.5 12.5 2.5 2.5 4.5-5"],
    ["the status banner, a dot", "M12 16h.01"],
    ["the brand mark", "M191.97 93.64 L191.88 91.29 L191.74 88.94 L191.54 86.59Z"],
    ["the brand name", "M81.66 -56.05 L81.99 -56.10 L82.31 -56.16 L82.61 -56.23Z"],
    ["linkedin of the share row", "M4.98 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM3 9h4v12H3V9zm6 0h3.8l0 1.7h.1c.5-1 1.8-2 3.7-2 3.9 0 4.6 2.6 4.6 5.9V21H17v-5c0-1.2 0-2.8-1.7-2.8s-2 1.3-2 2.7V21H9V9z"],
    ["x of the share row", "M17.5 3h3l-6.6 7.5L21.7 21h-6l-4.7-6.1L5.6 21h-3l7-8L2.6 3h6.1l4.3 5.6L17.5 3zm-1 16h1.7L7.6 4.8H5.8L16.5 19z"],
    ["a list action", "M1.7 10s3.05-5.3 8.3-5.3 8.3 5.3 8.3 5.3-3.05 5.3-8.3 5.3S1.7 10 1.7 10Z"],
    ["a plug", "m9 9 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"],
    ["the spinner", "M20.5 12A8.5 8.5 0 0 0 12 3.5"],
    ["the robot's screen", "M-50 0 L-50 76 Q-50 86 -40 86 L40 86 Q50 86 50 76 L50 0 Q50 -8 42 -8 L-42 -8 Q-50 -8 -50 0 Z"],
    ["the robot's hood", "M146 188 C 150 130 176 86 212 72 C 226 66 240 64 252 64 C 262 64 270 70 268 80 L 264 100 C 272 88 288 82 300 82 C 332 82 356 118 362 188 Z"],
  ])("reads a drawing of core: %s", (_name, d) => {
    expect(isDrawing(d)).toBe(true);
  });

  // The share row of the approved design, with made-up drawings: only the name of the file and of the table count.
  const SHARE_FILE = "src/components/svg-icons/share-network-icons.tsx";
  const D = '"M1 1h22v22H1z"';
  it.each([
    ["linkedin in the table", SHARE_FILE, `const SHARE_NETWORK_PATHS: Record<string, string> = { x: ${D}, linkedin: ${D} };`, []],
    ["linkedin in quotes in the table", SHARE_FILE, `const SHARE_NETWORK_PATHS = { "linkedin": ${D} };`, []],
    ["linkedin in the table written as const", SHARE_FILE, `const SHARE_NETWORK_PATHS = { linkedin: ${D} } as const;`, []],
    ["the same table in another file", "src/components/svg-icons/more-icons.tsx", `const SHARE_NETWORK_PATHS = { linkedin: ${D} };`, ["linkedin (object key)"]],
    ["another connector in the table", SHARE_FILE, `const SHARE_NETWORK_PATHS = { linkedin: ${D}, quillpress: ${D} };`, ["quillpress (object key)"]],
    ["linkedin in another table of the file", SHARE_FILE, `const MORE = { linkedin: ${D} };`, ["linkedin (object key)"]],
    ["linkedin in an object inside the table", SHARE_FILE, `const SHARE_NETWORK_PATHS = { more: { linkedin: ${D} } };`, ["linkedin (object key)"]],
    ["linkedin in a table of that name inside a function", SHARE_FILE, `function f() { const SHARE_NETWORK_PATHS = { linkedin: ${D} }; }`, ["linkedin (object key)"]],
    ["linkedin in a property of that name", SHARE_FILE, `const MORE = { SHARE_NETWORK_PATHS: { linkedin: ${D} } };`, ["linkedin (object key)"]],
    ["linkedin in a pair of the file", SHARE_FILE, `const PAIR = ["linkedin", ${D}];`, ["linkedin (pair)"]],
  ])("reads the share row: %s", (_place, file, text, found) => {
    const names = new Map(["linkedin", "quillpress"].map((name) => [name, [`@example-org/${name}-connector`]]));
    expect(gate.scanExtensionPictureTables({ file, text, names }).map((f) => f.detail)).toEqual(found);
  });

  it("does not read declaration files and test helper modules", () => {
    const text = 'export const T = { quillpress: "/marks/one.svg" };';
    expect(scan(text, "packages/chat/src/table.ts")).toHaveLength(1);
    expect(scan(text, "src/types/marks.d.mts")).toEqual([]);
    expect(scan(text, "packages/chat/src/testing.ts")).toEqual([]);
  });
});

describe("core/extension border — the recorded picture tables", () => {
  // That these rows are exactly the product tree's own is what the check itself holds on every run: a new row and a gone one both fail it.
  it("names the issue that removes it on every recorded row", () => {
    const ledger = JSON.parse(readFileSync(path.join(REPO_ROOT, gate.FLOOR_FILE), "utf8")) as { entries: Entry[] };
    const recorded = ledger.entries.filter((e) => e.rule === RULE);
    expect(recorded.length).toBeGreaterThan(0);
    for (const e of recorded) expect(e.reason).toContain("cinatra#4517 removes it");
  });

  /** The rows the whole check finds in a small tree of its own; `manifests` are the pinned packages, `old` one that only the list still names. */
  const run = (manifests: Record<string, Record<string, unknown>>, table: string, options: Record<string, unknown>, files: Record<string, string> = {}) => {
    const root = mkdtempSync(path.join(tmpdir(), "border-picture-tables-"));
    const put = (file: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ schemaVersion: 1, packages: Object.keys(manifests).map((packageName) => ({ packageName })) });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      for (const [name, cinatra] of Object.entries(manifests)) put(`extensions/${name.slice(1)}/package.json`, JSON.stringify({ name, cinatra }));
      put("packages/agents/src/kinds.ts", 'const RENDERER_KIND_TABLE = {\n  "list-picker": { renderer: "x" },\n};\n');
      put("src/tile.tsx", table);
      for (const [file, text] of Object.entries(files)) put(file, text);
      const old = { rule: "pack-slug-in-core", key: "src/old.ts::@cinatra-ai/gone-connector", reason: "a package that no lock pins" };
      put("ledger.json", JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [old] }));
      const input = { repoRoot: root, baselinePath: path.join(root, "ledger.json"), ports: false, coreToolRegistrations: [], singleFamilyKinds: new Map(), ...options };
      return gate.scanRepository(input).findings.filter((f) => f.rule === RULE).map((f) => f.detail);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("reads the names of the pinned packages only, not of one that the list still names", () => {
    const table = `const T = { "quillpress-connector": ${SVG}, "gone-connector": ${SVG} };\n`;
    expect(run({ "@cinatra-ai/quillpress-connector": { kind: "connector" } }, table, { declaredTypeIds: new Map() })).toEqual(["quillpress-connector (object key)"]);
  });

  // One row per form: what the row's file imports, the value beside the name, the other files, and whether it is a picture.
  const MARK = "export const Mark = () => <svg />;";
  const IMPORTS: [string, string, string, Record<string, string>, boolean][] = [
    ["a component", 'import { Mark } from "./marks";', "Mark", { "src/marks.tsx": MARK }, true],
    ["a component under another name", 'import { Mark as Logo } from "./marks";', "Logo", { "src/marks.tsx": MARK }, true],
    ["a component by the path alias of the product", 'import { Mark } from "@/ui/marks";', "Mark", { "src/ui/marks.tsx": MARK }, true],
    ["a component of a workspace package", 'import { Mark } from "@cinatra-ai/marks";', "Mark", { "packages/marks/src/index.tsx": MARK }, true],
    ["the default export of a function", 'import Mark from "./marks";', "Mark", { "src/marks.tsx": "export default function Mark() { return <svg />; }" }, true],
    ["the default export of a value", 'import Mark from "./marks";', "Mark", { "src/marks.tsx": "const mark = <svg />;\nexport default mark;" }, true],
    ["a constant with an image address", 'import { MARK } from "./marks";', "MARK", { "src/marks.ts": 'export const MARK = "/marks/quill.svg";' }, true],
    ["a property of an imported constant", 'import { icons } from "./marks";', "icons.desk", { "src/marks.tsx": 'import { Pen } from "lucide-react";\nexport const icons = { desk: Pen, label: "Desk" } as const;' }, true],
    ["another property of that constant", 'import { icons } from "./marks";', "icons.label", { "src/marks.tsx": 'import { Pen } from "lucide-react";\nexport const icons = { desk: Pen, label: "Desk" } as const;' }, false],
    ["a name of a whole module", 'import * as marks from "./marks";', "marks.Mark", { "src/marks.tsx": MARK }, true],
    ["a name that a module passes on", 'import { Logo } from "./index";', "Logo", { "src/index.ts": 'export { Mark as Logo } from "./marks";', "src/marks.tsx": MARK }, true],
    ["a name that a module passes on with all others", 'import { Mark } from "./index";', "Mark", { "src/index.ts": 'export * from "./other";\nexport * from "./marks";', "src/other.ts": "export const other = 1;", "src/marks.tsx": MARK }, true],
    ["a module that another one passes on whole", 'import { marks } from "./index";', "marks.Mark", { "src/index.ts": 'export * as marks from "./marks";', "src/marks.tsx": MARK }, true],
    ["a name exported apart from its declaration", 'import { Logo } from "./marks";', "Logo", { "src/marks.tsx": "function Mark() { return <svg />; }\nexport { Mark as Logo };" }, true],
    ["an icon that a module passes on", 'import { Pen } from "./marks";', "Pen", { "src/marks.ts": 'export { Pen } from "lucide-react";' }, true],
    ["an icon that a module passes on with all others, beside a file of texts", 'import { Pen } from "./marks";', "Pen", { "src/marks.ts": 'export * from "lucide-react";\nexport * from "./labels";', "src/labels.ts": 'export const LABEL = "Quill";' }, true],
    ["a text of the file beside such a package", 'import { LABEL } from "./marks";', "LABEL", { "src/marks.ts": 'export * from "lucide-react";\nexport * from "./labels";', "src/labels.ts": 'export const LABEL = "Quill";' }, false],
    ["a text beside a file that passes on such a package", 'import { LABEL } from "./marks";', "LABEL", { "src/marks.ts": 'export * from "./icons";\nexport * from "./labels";', "src/icons.ts": 'export * from "lucide-react";', "src/labels.ts": 'export const LABEL = "Quill";' }, false],
    ["an icon of a file that passes on such a package, beside a file of texts", 'import { Pen } from "./marks";', "Pen", { "src/marks.ts": 'export * from "./icons";\nexport * from "./labels";', "src/icons.ts": 'export * from "lucide-react";', "src/labels.ts": 'export const LABEL = "Quill";' }, true],
    ["an icon that such a file passes on by its name", 'import { Pen } from "./marks";', "Pen", { "src/marks.ts": 'export * from "./icons";\nexport * from "./labels";', "src/icons.ts": 'export { Pen } from "lucide-react";', "src/labels.ts": 'export const LABEL = "Quill";' }, true],
    ["a variable of the file beside such a package", 'import { label } from "./marks";', "label", { "src/marks.ts": 'export * from "./labels";\nexport * from "lucide-react";', "src/labels.ts": 'export let label = "Quill";' }, false],
    ["the default export, which such a line does not pass on", 'import Pen from "./marks";', "Pen", { "src/marks.ts": 'export * from "lucide-react";' }, false],
    ["text", 'import { NAME } from "./marks";', "NAME", { "src/marks.ts": 'export const NAME = "Quill";' }, false],
    ["a name that the file does not export", 'import { Mark } from "./marks";', "Mark", { "src/marks.tsx": "const Mark = <svg />;\nexport const other = 1;" }, false],
    ["modules that pass on each other", 'import { Mark } from "./a";', "Mark", { "src/a.ts": 'export * from "./b";', "src/b.ts": 'export * from "./a";' }, false],
    ["constants that name each other", 'import { a } from "./a";', "a", { "src/a.ts": 'import { b } from "./b";\nexport const a = b;', "src/b.ts": 'import { a } from "./a";\nexport const b = a;' }, false],
    ["a component of a test", 'import { Mark } from "./__tests__/marks";', "Mark", { "src/__tests__/marks.tsx": MARK }, false],
    ["a component outside the product code", 'import { Mark } from "../scripts/marks";', "Mark", { "scripts/marks.tsx": MARK }, false],
  ];
  it.each(IMPORTS)("reads %s of another file", (_form, imports, value, files, picture) => {
    const paths = { "@/*": ["./src/*"], "@cinatra-ai/marks": ["./packages/marks/src/index.tsx"] };
    const tsconfig = JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", jsx: "preserve", paths } });
    const table = `${imports}\nconst T = { "quillpress-connector": ${value} };\nconst U = [{ name: "quillpress-connector", icon: ${value} }];\n`;
    const manifests = { "@cinatra-ai/quillpress-connector": { kind: "connector" } };
    expect(run(manifests, table, { declaredTypeIds: new Map() }, { "tsconfig.json": tsconfig, ...files })).toEqual(picture ? ["quillpress-connector (object key)", "quillpress-connector (record)"] : []);
  });

  it("reads the names that the manifests in the tree declare", () => {
    const manifests = {
      "@cinatra-ai/quillpress-connector": { kind: "connector", displayName: "Quill Cloud", slug: "quill-site" },
      "@cinatra-ai/notes-artifact": { kind: "artifact", artifact: { objectTypes: [{ type: "@cinatra-ai/notes:note" }] } },
    };
    const table = `const T = { "Quill Cloud": ${SVG} };\nconst M = new Map([["quill-site", ${SVG}], ["quillpress", ${SVG}]]);\n`;
    expect(run(manifests, table, {})).toEqual(["Quill Cloud (object key)", "quill-site (pair)", "quillpress (pair)"]);
  });

  it("compares the list with the base branch: it may shrink and never grow", () => {
    const e = (name: string) => ({ rule: RULE, key: `src/components/tile.tsx::${name} (pair)`, reason: "a picture row in a fixture ledger" });
    const against = (base: unknown[], head: unknown[]) => {
      const doc = (entries: unknown[]) => ({ [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries } });
      const f = floor.makeFloorRepo({ base: doc(base), head: doc(head) });
      try {
        const { ok, growth } = gate.checkFloorAgainstBase({ repoRoot: f.root, env: floor.PULL_REQUEST_RUN });
        return { ok, growth };
      } finally {
        f.cleanup();
      }
    };
    expect(against([e("quillpress")], [e("quillpress"), e("inkwell")])).toEqual({
      ok: false,
      growth: [`new entry: ${RULE}::src/components/tile.tsx::inkwell (pair)`],
    });
    expect(against([e("quillpress"), e("inkwell")], [e("inkwell")]).ok).toBe(true);
  });
});
