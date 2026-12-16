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
//           when it does not, `own` when it does not and the list OWN below
//           names the component.
//
// AN OWN COMPONENT has the name of a registry component, and the application
// builds it itself. The list OWN names each one with its reason. An own
// component does not count as open work: the summary counts the components
// that the application takes from the registry, and names the own ones.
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
// A component of the list STYLE_OF comes from the style that the list names.
//
// The check also reads the directory and the registry configuration: each
// file of src/components/ui is a registry component or an entry of the list
// NOT_REGISTRY, and components.json names the style of the baseline.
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

/**
 * The components that have a registry name and stay the application's own
 * (decided on 2026-12-16, cinatra#5902). The registry component of the same
 * name needs a library that the application does not have, and it has a
 * different API. Each own component is built on registry components, and it
 * draws its own parts (the trigger, the day grid) with the application's
 * tokens and with fixed corner sizes. So it is not a stock component: a pack
 * reaches its own parts through the tokens only.
 */
export const OWN = {
  calendar: "built on the registry popover and button; the registry calendar needs react-day-picker",
  combobox: "built on the registry popover and command; the registry combobox needs @base-ui/react",
};

/**
 * The components that the registry holds in another style only. The style
 * Rhea lists `form` with no file: the registry replaced the form component
 * with `field` and does not develop it further. The application still has
 * callers of the form component, so its file is the registry file of the
 * last style that holds one.
 */
export const STYLE_OF = {
  form: "new-york-v4",
};

/**
 * The files of `src/components/ui` that are not registry components yet
 * (cinatra#5902). The goal: each file of that directory is a registry
 * component, so that a theme reaches every component through the stock
 * classes. A file leaves this list when a registry component, or a component
 * of a community registry, replaces it. No file enters the list: a new
 * component comes from a registry, or it is a composite outside the directory.
 */
export const NOT_REGISTRY = {
  dropzone: "the community component janglad/shadcn-dropzone with changed class lines",
  "paginated-table": "a composite of the registry table and the registry pagination",
  "status-pill": "a status label of the application; the registry component is the badge",
  toolbar: "a control bar of the application; the registry holds no toolbar",
};

export const CONFIG_REL = "components.json";

/** The component files of the ui directory: each `.tsx` file that is not a test. */
export function uiFiles(names) {
  return names.filter((name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx")).map((name) => name.slice(0, -4)).sort();
}

/**
 * The findings on the directory: a file that the baseline does not hold and
 * the list does not name, and a list entry that names no file or a registry
 * component.
 */
export function directoryFindings(baseline, files, notRegistry = NOT_REGISTRY) {
  const out = [];
  const known = baseline.components ?? {};
  for (const name of files) {
    if (Object.hasOwn(known, name) || Object.hasOwn(notRegistry, name)) continue;
    out.push(`${name}: ${UI_DIR_REL} holds a file that is not a registry component; take the component from a registry, or put the composite outside the directory`);
  }
  for (const name of Object.keys(notRegistry)) {
    if (!files.includes(name)) out.push(`${name}: the list NOT_REGISTRY names a file that ${UI_DIR_REL} does not hold; remove the entry`);
    else if (Object.hasOwn(known, name)) out.push(`${name}: the list NOT_REGISTRY names a registry component; remove the entry`);
  }
  return out;
}

/** The finding on the registry configuration: its style is the style of the baseline. */
export function configFindings(config, style = STYLE) {
  return config?.style === style ? [] : [`${CONFIG_REL}: the style is ${config?.style ?? "absent"}, the components are the files of ${style}; a component added with that configuration comes from another style`];
}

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

/** The state that the baseline records: a file that differs is `own` when the list names it. */
export function recordedStateOf(name, appSource, stockBodyHash, own = OWN) {
  const state = stateOf(appSource, stockBodyHash);
  return state === "differs" && Object.hasOwn(own, name) ? "own" : state;
}

/** The findings of the check: one sentence per component whose state is not the baseline's. */
export function findings(baseline, readApp, own = OWN) {
  const out = [];
  for (const [name, entry] of Object.entries(baseline.components ?? {})) {
    const state = recordedStateOf(name, readApp(name), entry.body, own);
    if (state === entry.state) continue;
    out.push(
      state === "same"
        ? `${name}: the file is the registry component now; record it with --write`
        : state === "own"
          ? `${name}: the list OWN names the component, the baseline says ${entry.state}; record it with --write`
          : `${name}: the baseline says ${entry.state}, the file is ${state === "absent" ? "absent" : "different from the registry component"}`,
    );
  }
  return out;
}

/** The summary of a baseline: the components taken from the registry, and the own ones. */
export function summaryOf(baseline) {
  const entries = Object.entries(baseline.components ?? {});
  const own = entries.filter(([, c]) => c.state === "own").map(([name]) => name).sort();
  const same = entries.filter(([, c]) => c.state === "same").length;
  const taken = entries.length - own.length;
  const other = entries.filter(([, c]) => c.style && c.style !== baseline.style).map(([name, c]) => `${name} of ${c.style}`).sort();
  const from = other.length > 0 ? ` (${other.join(", ")})` : "";
  const tail = own.length > 0 ? `; ${own.length} own components have a registry name: ${own.join(", ")}` : "";
  return `${same} of ${taken} components are the registry components of ${baseline.style}${from}${tail}`;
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
      components[name] = {
        source: sha256(source),
        body,
        state: recordedStateOf(name, readApp(name), body),
        ...(Object.hasOwn(STYLE_OF, name) ? { style: STYLE_OF[name] } : {}),
      };
    }
    const baseline = {
      _doc: "Written by scripts/design/check-stock-components.mjs --write; never hand-edited. For each component of the registry style (`style` on an entry: the component comes from that style, see the list STYLE_OF in the script): the hash of the registry source as read, the hash of its body in the application's form, and whether the application's file has that body (`own`: the application builds the component itself, see the list OWN in the script).",
      style: STYLE,
      registry: `https://ui.shadcn.com/r/styles/${STYLE}/<name>.json`,
      components,
    };
    writeFileSync(join(ROOT, BASELINE_REL), `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(`check-stock-components: wrote ${Object.keys(components).length} components (${summaryOf(baseline)})`);
    return;
  }
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(join(ROOT, BASELINE_REL), "utf8"));
  } catch (error) {
    console.error(`check-stock-components: cannot read ${BASELINE_REL}: ${error.message}`);
    process.exit(2);
  }
  const found = [
    ...findings(baseline, readApp),
    ...directoryFindings(baseline, uiFiles(readdirSync(join(ROOT, UI_DIR_REL)))),
    ...configFindings(JSON.parse(readFileSync(join(ROOT, CONFIG_REL), "utf8"))),
  ];
  if (found.length > 0) {
    for (const finding of found) console.error(`check-stock-components: ${finding}`);
    process.exit(1);
  }
  const open = Object.keys(NOT_REGISTRY).sort();
  const rest = open.length > 0 ? `; ${open.length} files of ${UI_DIR_REL} are not registry components yet: ${open.join(", ")}` : "";
  console.log(`check-stock-components: PASS (${summaryOf(baseline)}${rest})`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
