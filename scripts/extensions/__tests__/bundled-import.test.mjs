// The check finds the target of a relative import as the server entry bundler
// does (cinatra#7012). Each made-up package is resolved by both.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, it } from "vitest";

import { bundledImport } from "../../../packages/extensions/check/src/bundled-import.mjs";
import { buildServerEntryPack } from "../build-server-entry.mjs";

const folders = [];
afterAll(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

const manifest = {
  name: "@example/made-up-connector",
  version: "1.0.0",
  cinatra: { serverEntry: "./register" },
  exports: { "./register": "./src/entry.ts" },
};

function contentOf(path, main) {
  if (path.endsWith("package.json")) return JSON.stringify(main);
  if (path.endsWith(".json")) return JSON.stringify({ marker: `MARK:${path}` });
  return `export const marker = "MARK:${path}";\n`;
}

/** The files of a made-up package whose entry names `specifier`. */
function packageOf(specifier, paths, main) {
  return {
    "package.json": JSON.stringify(manifest),
    "src/entry.ts": `export { marker } from "${specifier}";\n`,
    ...Object.fromEntries(paths.map((path) => [path, contentOf(path, main)])),
  };
}

/** The file the bundler takes, read from the marker in its bundle; null when it finds none. */
async function bundlerTakes(files) {
  const root = mkdtempSync(join(tmpdir(), "bundled-import-"));
  folders.push(root);
  const packageDir = join(root, "in");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(packageDir, path)), { recursive: true });
    writeFileSync(join(packageDir, path), text);
  }
  let built;
  try {
    built = await buildServerEntryPack({ packageDir, outDir: join(root, "out") });
  } catch (err) {
    expect(String(err.message)).toContain("Could not resolve");
    return null;
  }
  const marks = readFileSync(join(built.packDir, "register.mjs"), "utf8").match(/MARK:[^"']+/g) ?? [];
  expect(marks).toHaveLength(1);
  return marks[0].slice("MARK:".length);
}

const lib = (...names) => names.map((name) => `src/lib/${name}`);
const register = (...endings) => endings.map((ending) => `src/register${ending}`);

it.each([
  ["./register", register(".ts", ".tsx")],
  ["./register", register(".ts", ".js")],
  ["./register", register(".jsx", ".js")],
  ["./register", [...register(".json"), "src/register/index.ts"]],
  ["./register", register(".mts")],
  ["./register", register(".mjs")],
  ["./register.js", register(".ts", ".tsx")],
  ["./register.js", register(".js", ".ts")],
  ["./register.js", register(".tsx")],
  ["./register.js", register(".js.ts", ".ts")],
  ["./register.js", ["src/register.js/index.ts"]],
  ["./register.jsx", register(".ts", ".tsx")],
  ["./register.mjs", register(".ts", ".mts")],
  ["./register.mjs", register(".ts")],
  ["./register.mjs", register(".mjs", ".mts")],
  ["./register.cjs", register(".ts", ".cts")],
  ["./register.cjs", register(".ts")],
  ["./lib", ["src/lib.ts", ...lib("index.ts")]],
  ["./lib/", ["src/lib.ts", ...lib("index.ts")]],
  ["./lib", lib("index.js", "index.ts")],
  ["./lib", lib("index.jsx", "index.tsx")],
  ["./lib", lib("index.mts")],
  ["./lib", lib("package.json", "main.ts", "index.ts"), { main: "./main.js" }],
  ["./lib", lib("package.json", "index.ts"), { main: "./gone.js" }],
  ["./lib", lib("package.json", "esm.js", "cjs.js"), { module: "./esm.js", main: "./cjs.js" }],
  [".", ["src/index.ts", "src.ts"]],
  ["..", ["index.ts"]],
  ["../register", ["register.ts"]],
])("takes the bundler's file for %s among %j", async (specifier, paths, main) => {
  const files = packageOf(specifier, paths, main);
  const tree = { isFile: (path) => Object.hasOwn(files, path), readText: (path) => files[path] };
  expect(bundledImport(tree, "src/entry.ts", specifier)).toBe(await bundlerTakes(files));
}, 60_000);
