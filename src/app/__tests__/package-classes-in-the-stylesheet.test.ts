// The product stylesheet, compiled as the application build compiles it, has the rules for the classes that only a
// package under extensions/ uses. The test compiles a copy of the sheet in a folder with the repository's own
// .gitignore and one made-up package, so it reads and changes nothing under the real extensions/.

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, expect, it } from "vitest";

const load = createRequire(resolve("package.json"));
const tailwind = load("@tailwindcss/postcss");
const postcss = createRequire(load.resolve("@tailwindcss/postcss"))("postcss");

let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("has a rule for a class that only the src of a package uses, and reads no node_modules of a package", async () => {
  root = mkdtempSync(join(tmpdir(), "package-classes-"));
  mkdirSync(join(root, ".git"));
  cpSync(resolve(".gitignore"), join(root, ".gitignore"));
  cpSync(resolve("packages/design/src"), join(root, "packages/design/src"), { recursive: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
  const sheet = join(root, "src/app/globals.css");
  mkdirSync(join(root, "src/app"), { recursive: true });
  cpSync(resolve("src/app/globals.css"), sheet);
  writeFileSync(join(root, "src/app/page.tsx"), 'export const page = <main className="max-h-[71vh]" />;\n');
  for (const [folder, name] of [["src", "max-h-[73vh]"], ["node_modules/made-up/src", "max-h-[77vh]"]]) {
    const pack = join(root, "extensions/example/made-up-artifact", folder);
    mkdirSync(pack, { recursive: true });
    writeFileSync(join(pack, "view.tsx"), `export const view = <div className="${name}" />;\n`);
  }

  const { css } = await postcss([tailwind({ base: root })]).process(readFileSync(sheet, "utf8"), { from: sheet });

  expect(css).toContain("max-height: 71vh");
  expect(css).toContain("max-height: 73vh");
  expect(css).not.toContain("max-height: 77vh");
});
