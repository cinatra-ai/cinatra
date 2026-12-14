#!/usr/bin/env node
// The stock components (cinatra#5902): which files of src/components/ui are
// the components of the shadcn registry style, and which still differ.
//
// The baseline scripts/design/baselines/stock-components.json holds, for each
// component of the style, two hashes and one state:
//
//   source  the SHA-256 of the registry source as it was read (the pin);
//   body    the SHA-256 of that source after the transform and the
//           normalisation below;
//   state   `same` when the application's file has the same body, `differs`
//           when it does not.
//
// The check computes the body of each application file and compares it with
// the baseline. The state must be the one the baseline holds, in both
// directions: a component that reaches `same` must be recorded with --write,
// and a component recorded as `same` cannot drift from the registry silently.
// The baseline holds no registry text, so no second copy of a component
// exists in the repository.
//
// THE TRANSFORM turns a registry source into the application's form: `cn`
// comes from "@/lib/utils", a registry component comes from
// "@/components/ui/<name>", and an icon placeholder becomes its lucide icon.
// THE NORMALISATION removes what a formatter decides: comments, the import
// statements, quote style, semicolons, trailing commas and white space.
//
// Usage:
//   node scripts/design/check-stock-components.mjs
//   node scripts/design/check-stock-components.mjs --write --stock-dir <dir>
//   node scripts/design/check-stock-components.mjs --emit <name> --stock-dir <dir>
//
// <dir> holds the registry sources as <name>.tsx (the `content` of
// https://ui.shadcn.com/r/styles/<style>/<name>.json). They are read as text.
//
// Exit codes: 0 pass, 1 findings, 2 internal error.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const BASELINE_REL = "scripts/design/baselines/stock-components.json";
export const UI_DIR_REL = "src/components/ui";
export const STYLE = "radix-rhea";

const ICON_LIBRARY_PROPS = /\s+(tabler|hugeicons|phosphor|remixicon)=("[^"]*"|\{[^}]*\})/g;

/** A registry source in the application's form. */
export function transformStock(source) {
  const icons = new Set();
  let out = source
    .replace(/from\s+(["'])cn\1/g, 'from "@/lib/utils"')
    .replace(/@\/registry\/[a-z0-9-]+\/ui\//g, "@/components/ui/")
    .replace(/^import\s*\{\s*IconPlaceholder\s*\}\s*from\s*["'][^"']+["'];?[ \t]*\n/m, "")
    .replace(/<IconPlaceholder\b([\s\S]*?)\/>/g, (_all, props) => {
      const name = /\slucide=(["'])([A-Za-z0-9]+)\1/.exec(props)?.[2];
      if (!name) throw new Error("an icon placeholder names no lucide icon");
      icons.add(name);
      const rest = props.replace(/\s+lucide=(["'])[A-Za-z0-9]+\1/, "").replace(ICON_LIBRARY_PROPS, "").replace(/\s+/g, " ").trim();
      return rest ? `<${name} ${rest} />` : `<${name} />`;
    });
  if (icons.size > 0) {
    const line = `import { ${[...icons].sort().join(", ")} } from "lucide-react"\n`;
    const lastImport = [...out.matchAll(/^import[\s\S]*?from\s+["'][^"']+["'];?[ \t]*$/gm)].at(-1);
    const at = lastImport ? lastImport.index + lastImport[0].length + 1 : 0;
    out = out.slice(0, at) + line + out.slice(at);
  }
  return out;
}

/** The body of a component file: what stays when a formatter's choices are removed. */
export function bodyOf(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1")
    .replace(/^import\s[\s\S]*?from\s+["'][^"']+["'];?[ \t]*$/gm, "")
    .replace(/^import\s+["'][^"']+["'];?[ \t]*$/gm, "")
    .replace(/'/g, '"')
    .replace(/;/g, "")
    .replace(/\s+/g, "")
    .replace(/,([)\]}])/g, "$1");
}

export const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** `same`, `differs`, or `absent` when the application has no such file. */
export function stateOf(appSource, stockBodyHash) {
  if (appSource === null) return "absent";
  return sha256(bodyOf(appSource)) === stockBodyHash ? "same" : "differs";
}

/** The findings of the check: one sentence per component whose state is not the baseline's. */
export function findings(baseline, readApp) {
  const out = [];
  for (const [name, entry] of Object.entries(baseline.components ?? {})) {
    const state = stateOf(readApp(name), entry.body);
    if (state === entry.state) continue;
    out.push(
      state === "same"
        ? `${name}: the file is the registry component now; record it with --write`
        : `${name}: the baseline says ${entry.state}, the file is ${state === "absent" ? "absent" : "different from the registry component"}`,
    );
  }
  return out;
}

const readApp = (name) => {
  const file = join(ROOT, UI_DIR_REL, `${name}.tsx`);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
};

function stockDir(argv) {
  const at = argv.indexOf("--stock-dir");
  const dir = at !== -1 ? argv[at + 1] : process.env.CINATRA_STOCK_COMPONENTS_DIR;
  if (!dir || !existsSync(dir)) {
    console.error("check-stock-components: --stock-dir <dir> must name the directory of the registry sources");
    process.exit(2);
  }
  return dir;
}

function main(argv) {
  if (argv.includes("--emit")) {
    const name = argv[argv.indexOf("--emit") + 1];
    process.stdout.write(transformStock(readFileSync(join(stockDir(argv), `${name}.tsx`), "utf8")));
    return;
  }
  if (argv.includes("--write")) {
    const dir = stockDir(argv);
    const components = {};
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".tsx")).sort()) {
      const name = file.slice(0, -4);
      const source = readFileSync(join(dir, file), "utf8");
      const body = sha256(bodyOf(transformStock(source)));
      components[name] = { source: sha256(source), body, state: stateOf(readApp(name), body) };
    }
    const baseline = {
      _doc: "Written by scripts/design/check-stock-components.mjs --write; never hand-edited. For each component of the registry style: the hash of the registry source as read, the hash of its body in the application's form, and whether the application's file has that body.",
      style: STYLE,
      registry: `https://ui.shadcn.com/r/styles/${STYLE}/<name>.json`,
      components,
    };
    writeFileSync(join(ROOT, BASELINE_REL), `${JSON.stringify(baseline, null, 2)}\n`);
    const same = Object.values(components).filter((c) => c.state === "same").length;
    console.log(`check-stock-components: wrote ${Object.keys(components).length} components, ${same} the same as the registry`);
    return;
  }
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(join(ROOT, BASELINE_REL), "utf8"));
  } catch (error) {
    console.error(`check-stock-components: cannot read ${BASELINE_REL}: ${error.message}`);
    process.exit(2);
  }
  const found = findings(baseline, readApp);
  if (found.length > 0) {
    for (const finding of found) console.error(`check-stock-components: ${finding}`);
    process.exit(1);
  }
  const all = Object.values(baseline.components);
  const same = all.filter((c) => c.state === "same").length;
  console.log(`check-stock-components: PASS (${same} of ${all.length} components are the registry components of ${baseline.style})`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
