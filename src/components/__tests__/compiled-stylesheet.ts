// The compiled stylesheet of the application, for a test that renders a
// component and reads what its classes set. jsdom lays nothing out and does not
// know Tailwind.
//
// It reads the classes and the inline style of an element. It does not see a
// rule that a stylesheet gives to an element by another selector.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { compile } from "tailwindcss";

let compiled: Awaited<ReturnType<typeof compile>>;

/** Compiles src/app/globals.css. Call it in `beforeAll`. */
export async function compileStylesheet(): Promise<void> {
  const root = process.cwd();
  const stylesheet = path.join(root, "src/app/globals.css");
  const require = createRequire(path.join(root, "package.json"));
  compiled = await compile(readFileSync(stylesheet, "utf8"), {
    base: path.dirname(stylesheet),
    loadStylesheet: async (id, base) => {
      if (!id.startsWith(".") && id !== "tailwindcss") return { path: id, base, content: "" };
      const file = id.startsWith(".") ? path.resolve(base, id) : require.resolve(id, { paths: [base] });
      return { path: file, base: path.dirname(file), content: readFileSync(file, "utf8") };
    },
  });
}

/** The stylesheet with the rules of these classes and of each class before them. */
export function stylesheetWith(classes: string[]): string {
  return compiled.build(classes);
}

/** The rule of one class, with its variants. Empty for a class without a rule. */
export function ruleOf(className: string): string {
  const css = stylesheetWith([className]);
  const at = css.indexOf(`.${className.replace(/[^\w-]/g, "\\$&")} {`);
  if (at < 0) return "";
  let end = css.indexOf("{", at) + 1;
  for (let depth = 1; depth > 0; end += 1) depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0;
  return css.slice(at, end);
}

/**
 * The value that one class gives a property. A colour with an opacity has two
 * values, and the browser takes the last one.
 */
export function valueOf(className: string, property: string): string | undefined {
  return [...ruleOf(className).matchAll(new RegExp(`[\\s;{]${property}:\\s*([^;]+);`, "g"))].at(-1)?.[1];
}

/** The classes of a list that set one of these properties. */
export function classesThatSet(classes: Iterable<string>, properties: RegExp): string[] {
  return [...classes].filter((c) =>
    [...ruleOf(c).matchAll(/[{;}\s]([\w-]+):\s[^;{}]+;/g)].some((m) => properties.test(m[1]!)),
  );
}

/** The properties of the inline style of an element that are in this list. */
export function stylesThatSet(element: Element, properties: RegExp): string[] {
  return [...(element as HTMLElement | SVGElement).style].filter((property) => properties.test(property));
}

/** What changes the drawn size of an element beside its width and its height. */
export const RESIZE = /^(padding.*|border(-[a-z]+)*-width|(min|max)-(width|height|inline-size|block-size)|transform|translate|scale|rotate|zoom|aspect-ratio|clip-path|object-fit)$/;
/** What changes the drawn colour of a logo beside `color`. */
export const TINT = /^(fill|stroke|(fill-|stroke-)?opacity|filter|mix-blend-mode|visibility)$/;
