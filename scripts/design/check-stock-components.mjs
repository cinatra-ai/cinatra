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
// AN EXCEPTION is a registry component with a few changed texts. The list
// EXCEPTIONS names each text with its reason. The rest of the file is compared
// as always.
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
// The check reads a second directory too: the package `@cinatra-ai/sdk-ui`
// holds its own files of some components (see COPY_DIR_REL). Each of them is
// the registry component with relative import paths.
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
 * The components that have a registry name and stay the application's own.
 * The list is empty since the combobox and calendar step (decided on
 * 2026-12-16, cinatra#5902): the two components are the registry files, with
 * the libraries `@base-ui/react` and `react-day-picker`. No component enters
 * the list without an owner decision.
 */
export const OWN = {};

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
 * of a community registry, replaces it, or when it becomes a composite of
 * registry components. No file enters the list: a new component comes from a
 * registry, or it is a composite. The list is empty since the toolbar step.
 */
export const NOT_REGISTRY = {};

/**
 * The composites of the directory: a component that joins registry components
 * and adds behaviour. A composite stays in the directory when extensions
 * import it from there. It draws with stock classes only: no value in square
 * brackets, and no colour or font of the application. So a theme reaches a
 * composite as it reaches a registry component.
 */
export const COMPOSITES = {
  "date-picker": "the registry calendar in the registry popover, opened from the registry button; the registry holds no date picker",
  "paginated-table": "the registry table and the registry pagination, with the page logic",
  "status-pill": "the registry badge with a lucide icon, one stock variant for each state",
  toolbar: "the registry button, separator, input group and badge in one control bar; the registry holds no toolbar",
};

/**
 * The second directory of component files. An extension that brings its own
 * React cannot import a host file, so the package `@cinatra-ai/sdk-ui` holds
 * its own files of the components it draws with. Each file there with the
 * name of a registry component is that registry component: the body is the
 * body of the baseline, and the import paths are relative.
 */
export const COPY_DIR_REL = "packages/sdk-ui/src/ui";

/** The files of the second directory that are not registry components. */
export const COPY_NOT_REGISTRY = {
  "download-link": "the registry button with a download action; the registry holds no such component",
};

/**
 * The findings on the second directory: a file with a registry name that is
 * not the registry component, a file that is neither a registry component nor
 * an entry of the list, and a list entry that names no file.
 */
export function copyFindings(baseline, files, readCopy, notRegistry = COPY_NOT_REGISTRY) {
  const out = [];
  const known = baseline.components ?? {};
  for (const name of files) {
    if (Object.hasOwn(notRegistry, name)) {
      if (Object.hasOwn(known, name)) out.push(`${name}: the list COPY_NOT_REGISTRY names a registry component; remove the entry`);
      continue;
    }
    if (!Object.hasOwn(known, name)) {
      out.push(`${name}: ${COPY_DIR_REL} holds a file that is not a registry component; take the component from a registry, or put the composite outside the directory`);
      continue;
    }
    if (stateOf(withoutException(name, readCopy(name)), known[name].body) !== "same") {
      out.push(`${name}: the file of ${COPY_DIR_REL} is different from the registry component`);
    }
  }
  for (const name of Object.keys(notRegistry)) {
    if (!files.includes(name)) out.push(`${name}: the list COPY_NOT_REGISTRY names a file that ${COPY_DIR_REL} does not hold; remove the entry`);
  }
  return out;
}

/** The registry components of the second directory, as repository paths. */
export function stockCopyPaths(files, notRegistry = COPY_NOT_REGISTRY) {
  return files.filter((name) => !Object.hasOwn(notRegistry, name)).map((name) => `${COPY_DIR_REL}/${name}.tsx`);
}

/** The colours of stock shadcn, and the colour words of Tailwind that name no palette. */
const STOCK_COLOURS = /^(background|foreground|card|card-foreground|popover|popover-foreground|primary|primary-foreground|secondary|secondary-foreground|muted|muted-foreground|accent|accent-foreground|destructive|border|input|ring|sidebar(-[a-z-]+)?|chart-[1-5]|transparent|current|inherit|white|black)$/;
const NOT_A_COLOUR = /^(\d|px$|[trblxyse]$|[trblxyse]-|xs$|sm$|base$|lg$|xl$|\dxl$|left$|center$|right$|justify$|start$|end$|wrap$|nowrap$|balance$|pretty$|ellipsis$|clip$|none$|solid$|dashed$|dotted$|double$|hidden$|collapse$|separate$|spacing|offset|inset|opacity|clip-|cover$|contain$|auto$|fixed$|local$|scroll$|repeat|no-repeat$|linear|radial|conic|gradient|blend|origin|bottom|top|\[)/;

/**
 * The findings on a composite: each class in its quoted texts that a theme
 * cannot reach through the stock tokens.
 */
export function compositeFindings(name, source) {
  const out = [];
  const texts = [...bodySourceOf(source).matchAll(/"([^"]*)"/g)].map((text) => text[1]);
  for (const token of new Set(texts.flatMap((text) => text.split(/\s+/)).filter(Boolean))) {
    const utility = token.split(":").at(-1).replace(/^!|!$/g, "");
    if (/-\[[^\]]+\]/.test(utility)) {
      out.push(`${name}: the class ${token} holds a value in square brackets; a composite draws with stock classes only`);
      continue;
    }
    if (/^font-(?!sans$|mono$|serif$|thin$|extralight$|light$|normal$|medium$|semibold$|bold$|extrabold$|black$)/.test(utility)) {
      out.push(`${name}: the class ${token} names a font of the application`);
      continue;
    }
    const colour = /^(?:bg|text|border|ring|outline|fill|stroke|divide|decoration|caret|accent|shadow|from|via|to)-([a-z0-9-]+?)(?:\/[0-9]+)?$/.exec(utility)?.[1];
    if (colour && !NOT_A_COLOUR.test(colour) && !STOCK_COLOURS.test(colour)) {
      out.push(`${name}: the class ${token} names a colour that stock shadcn does not have`);
    }
  }
  return out;
}

/** A source without its comments and import statements. */
function bodySourceOf(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1")
    .replace(/^import\s[\s\S]*?from\s+["'][^"']+["'];?[ \t]*$/gm, "")
    .replace(/^["']use client["'];?$/gm, "");
}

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
export function directoryFindings(baseline, files, notRegistry = NOT_REGISTRY, composites = COMPOSITES) {
  const out = [];
  const known = baseline.components ?? {};
  for (const name of files) {
    if (Object.hasOwn(known, name) || Object.hasOwn(notRegistry, name) || Object.hasOwn(composites, name)) continue;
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

/**
 * The components of a community source. The registry holds no such component
 * (the registry attachment draws a file, not a drop area), so the file is the
 * community file. `origin` names the file at one commit. `adapt` holds the
 * text that the application's form changes: the stock button exports no type
 * for its props.
 */
export const COMMUNITY = {
  dropzone: {
    origin: "https://github.com/janglad/shadcn-dropzone/blob/e920219ab54bd537d59a3fb00be0382f567d27b4/components/dropzone.tsx",
    name: "janglad/shadcn-dropzone",
    adapt: [
      [
        'import { Button, ButtonProps } from "./ui/button";',
        'import { Button } from "@/components/ui/button";\n\ntype ButtonProps = React.ComponentProps<typeof Button>;',
      ],
    ],
  },
};

/**
 * The exceptions: a component that is the registry component apart from the
 * texts that this list names. The check puts the registry text back in the
 * place of each changed text and then compares the file as it compares each
 * other one, so nothing else in the file can differ. No exception enters the
 * list without an owner decision.
 */
export const EXCEPTIONS = {
  avatar: {
    reason: "the owner's rule: initials look the same in every size",
    // The letters are 14/32 of the width of the avatar in every size, as in the
    // default size of the registry. The registry draws 12/24, 14/32 and 14/40.
    changes: [
      { registry: '"group/avatar relative flex', ours: '"@container group/avatar relative flex' },
      {
        registry: "bg-muted text-sm text-muted-foreground group-data-[size=sm]/avatar:text-xs",
        // eslint-disable-next-line no-restricted-syntax -- the changed text of the part, compared here and not drawn
        ours: "bg-muted text-[43.75cqi] leading-none text-muted-foreground",
      },
    ],
  },
};

/** A component file with the registry text in the place of each change that the list names. */
export function withoutException(name, source, exceptions = EXCEPTIONS) {
  if (source === null || !Object.hasOwn(exceptions, name)) return source;
  return exceptions[name].changes.reduce((text, { registry, ours }) => text.replace(ours, registry), source);
}

/** The findings on the list: a change that a file does not hold exactly once, and an entry for no component. */
export function exceptionFindings(baseline, readers, exceptions = EXCEPTIONS) {
  const out = [];
  for (const [name, { changes }] of Object.entries(exceptions)) {
    if (!Object.hasOwn(baseline.components ?? {}, name)) out.push(`${name}: the list EXCEPTIONS names no registry component; remove the entry`);
    for (const [dir, read] of Object.entries(readers)) {
      const source = read(name);
      if (source === null) continue;
      for (const { ours } of changes) {
        if (source.split(ours).length !== 2) out.push(`${name}: the file of ${dir} does not hold the text of the list EXCEPTIONS once: ${ours}`);
      }
    }
  }
  return out;
}

const ICON_LIBRARY_PROPS = /\s+(tabler|hugeicons|phosphor|remixicon)=("[^"]*"|\{[^}]*\})/g;

/** A registry source in the application's form. */
export function transformStock(source, name = "") {
  const icons = new Set();
  let adapted = source;
  for (const [from, to] of COMMUNITY[name]?.adapt ?? []) {
    if (!adapted.includes(from)) throw new Error(`${name}: the community source does not hold the text to adapt`);
    adapted = adapted.replace(from, to);
  }
  let out = adapted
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
  const state = stateOf(withoutException(name, appSource), stockBodyHash);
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
  const other = [
    ...entries.filter(([, c]) => c.style && c.style !== baseline.style).map(([name, c]) => `${name} of ${c.style}`),
    ...entries.filter(([, c]) => c.origin).map(([name]) => `${name} of the community source ${COMMUNITY[name]?.name ?? "unknown"}`),
  ].sort();
  const from = other.length > 0 ? `: ${taken - other.length} of ${baseline.style}, ${other.join(", ")}` : ` of ${baseline.style}`;
  const tail = own.length > 0 ? `; ${own.length} own components have a registry name: ${own.join(", ")}` : "";
  return `${same} of ${taken} components are the standard components${from}${tail}`;
}

const readCopy = (name) => {
  const file = join(ROOT, COPY_DIR_REL, `${name}.tsx`);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
};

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
    process.stdout.write(transformStock(readFileSync(join(stockDir(argv), `${name}.tsx`), "utf8"), name));
    return;
  }
  if (argv.includes("--write")) {
    const dir = stockDir(argv);
    const components = {};
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".tsx")).sort()) {
      const name = file.slice(0, -4);
      const source = readFileSync(join(dir, file), "utf8");
      const body = sha256(bodyOf(transformStock(source, name)));
      components[name] = {
        source: sha256(source),
        body,
        state: recordedStateOf(name, readApp(name), body),
        ...(Object.hasOwn(STYLE_OF, name) ? { style: STYLE_OF[name] } : {}),
        ...(Object.hasOwn(COMMUNITY, name) ? { origin: COMMUNITY[name].origin } : {}),
      };
    }
    const baseline = {
      _doc: "Written by scripts/design/check-stock-components.mjs --write; never hand-edited. For each component of the registry style (`style` on an entry: the component comes from that style, see the list STYLE_OF in the script; `origin` on an entry: the component is a community file, see the list COMMUNITY): the hash of the registry source as read, the hash of its body in the application's form, and whether the application's file has that body (`own`: the application builds the component itself, see the list OWN in the script).",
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
  const copies = uiFiles(readdirSync(join(ROOT, COPY_DIR_REL)));
  const found = [
    ...findings(baseline, readApp),
    ...copyFindings(baseline, copies, readCopy),
    ...exceptionFindings(baseline, { [UI_DIR_REL]: readApp, [COPY_DIR_REL]: readCopy }),
    ...directoryFindings(baseline, uiFiles(readdirSync(join(ROOT, UI_DIR_REL)))),
    ...configFindings(JSON.parse(readFileSync(join(ROOT, CONFIG_REL), "utf8"))),
    ...Object.keys(COMPOSITES).flatMap((name) => compositeFindings(name, readApp(name) ?? "")),
  ];
  if (found.length > 0) {
    for (const finding of found) console.error(`check-stock-components: ${finding}`);
    process.exit(1);
  }
  const open = Object.keys(NOT_REGISTRY).sort();
  const rest = open.length > 0 ? `; ${open.length} files of ${UI_DIR_REL} are not registry components yet: ${open.join(", ")}` : "";
  const copied = `; the ${stockCopyPaths(copies).length} component files of ${COPY_DIR_REL} are standard components too`;
  const excepted = Object.entries(EXCEPTIONS).map(([name, { reason }]) => `; ${name} has an exception: ${reason}`).join("");
  console.log(`check-stock-components: PASS (${summaryOf(baseline)}${rest}${copied}${excepted})`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
