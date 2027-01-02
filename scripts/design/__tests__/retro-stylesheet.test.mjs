// The retro stylesheet (cinatra#5902, decision B): the form of its rules.
// The pictures of `/design-fixtures` hold the result; this file holds the method.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COPY_DIR_REL, COPY_NOT_REGISTRY } from "../check-stock-components.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");

// The stock component files: the directory of the host, and the files of the
// package `@cinatra-ai/sdk-ui` that are registry components
// (`check-stock-components` holds both equal to the registry).
const isStockFile = (file) =>
  file.startsWith("src/components/ui/") ||
  (file.startsWith(`${COPY_DIR_REL}/`) && !Object.hasOwn(COPY_NOT_REGISTRY, file.slice(COPY_DIR_REL.length + 1, -4)));

// A tree without the stylesheet reads as an empty one, so each test fails on
// its own assertion there.
const STYLESHEET = "packages/design/src/retro.css";
const CSS = (existsSync(join(REPO_ROOT, STYLESHEET)) ? read(STYLESHEET) : "").replace(/\/\*[\s\S]*?\*\//g, "");

/** The top-level `@layer <name> { ... }` blocks of the stylesheet. */
function layers(css) {
  const found = [];
  const open = /@layer\s+([a-z]+)\s*\{/g;
  let match;
  while ((match = open.exec(css))) {
    let depth = 1;
    let at = open.lastIndex;
    while (depth > 0 && at < css.length) {
      if (css[at] === "{") depth += 1;
      if (css[at] === "}") depth -= 1;
      at += 1;
    }
    found.push({ name: match[1], body: css.slice(open.lastIndex, at - 1), end: at });
    open.lastIndex = at;
  }
  return found;
}

/** The rules of one layer body: selector list and declarations. */
function rules(body) {
  return [...body.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((rule) => ({
    selector: rule[1].trim().replace(/\s+/g, " "),
    declarations: rule[2].trim(),
  }));
}

/** The parts of a selector list: split at the commas outside every bracket. */
function splitTop(selector) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let at = 0; at < selector.length; at += 1) {
    // An escaped character is a part of a class name (`\,`, `\(`).
    if (selector[at] === "\\") at += 1;
    else if (selector[at] === "(") depth += 1;
    else if (selector[at] === ")") depth -= 1;
    else if (selector[at] === "," && depth === 0) {
      parts.push(selector.slice(from, at).trim());
      from = at + 1;
    }
  }
  parts.push(selector.slice(from).trim());
  return parts;
}

const LAYERS = layers(CSS);
const layerBody = (name) => LAYERS.find((layer) => layer.name === name)?.body ?? "";
/** The text of the stylesheet outside every layer. */
const OUTSIDE = LAYERS.reduce((rest, layer) => rest.replace(layer.body, ""), CSS).replace(/@layer\s+[a-z]+\s*\{\s*\}/g, "");
/** The HOST rules: the rules outside every layer (cinatra#5875). */
const hostRules = () => rules(OUTSIDE);
// A HOST rule names the retro pack first: the retro root, the retro root at
// zero specificity, or the light-mode list: a light frame inside the document
// (the review island) and the light root.
const HOST_SCOPE = /^(?:\[data-theme="retro"\] |:where\(\[data-theme="retro"\]\) |:is\(:where\(\[data-theme="retro"\]\) \[data-mode="light"\], :where\(:root\[data-theme="retro"\]:not\(\[data-mode="dark"\]\)\)\) )/;
// A REMAP selector: `:where(<keys>).<stock class><state>`, optionally followed
// by one descendant (the icon of a button, the heading that cmdk draws in a group) or by `::after` (the hairline of an avatar). A key is the retro scope, then a
// slot or the marker class of a component, then an optional `:is()` / `:not()`
// condition on that element. A slot may name its one child without a slot
// (` > span`, the dot of a radio button), or the child of that child
// (` > div > div`, the caret of an OTP slot). A slot may also name a cell of
// its grid (` td`, ` th`): the day picker library draws the cells of the
// calendar, and they have no slot.
const KEY = String.raw`\[data-theme="retro"\] (?:\[data-slot="[a-z-]+"\] )?(?:\[data-slot="[a-z-]+"\](?:(?: > (?:span|div|button)){0,2}| t[dh])|\.group\\/[a-z-]+)(?::(?:is|not)\((?:[^()]|\([^()]*\))*\))*`;
const REMAP = new RegExp(String.raw`^:where\(((?:${KEY}(?:, )?)+)\)\.((?:[a-z0-9_-]|\\.)+)((?::[a-z-]+(?:\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?|\[[a-z-]+="[a-z0-9]+"\])*)(::after| a(?::not\(\[class\*="[a-z-]+"\]\))?(?::hover)?| p:not\(:last-child\)| svg:not\(\[class\*="size-"\]\)| :is\(svg:not\(\[class\*="text-"\]\), svg:not\(\[class\*="text-"\]\) \*\)| > svg| > \[data-slot="[a-z-]+"\]| tr(?::nth-child\(even\))?| \[cmdk-group-heading\])?$`);

// A STATE rule: the retro scope at zero specificity, one key (a slot, a list
// of slots, or the marker class of a component), then states and `:where()`
// conditions. It names no stock class.
const STATE_KEY = String.raw`(?:\[data-slot="[a-z-]+"\]|:is\(\[data-slot="[a-z-]+"\](?:, \[data-slot="[a-z-]+"\])*\)|\.group\\/[a-z-]+)`;
const STATE = new RegExp(String.raw`^:where\(\[data-theme="retro"\]\) ${STATE_KEY}((?::[a-z-]+)*)((?::where\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))+)$`);
const isState = (rule) => rule.selector.startsWith(':where([data-theme="retro"]) ');
/** The REMAP rules and the STATE rules of the utilities layer. */
const remapRules = () => rules(layerBody("utilities")).filter((rule) => !isState(rule));
const stateRules = () => rules(layerBody("utilities")).filter(isState);

/** The component file and the JSX name that a key of a REMAP rule stands for. */
/** The stock runs of classes that the keys of a REMAP rule name (`[class*="..."]`). */
function runsOf(keys) {
  return [...keys.matchAll(/\[class\*="([^"]+ [^"]+)"\]/g)].map((run) => run[1]);
}

/**
 * True when the classes of the run stand in the stock class list in the order
 * of the run, next to each other or not. The last part of a run may be the
 * start of a class (`[` for an arbitrary variant).
 */
function holdsInOrder(list, run) {
  const stock = list.split(/\s+/);
  const parts = run.split(" ");
  let from = 0;
  return parts.every((part, index) => {
    const last = index === parts.length - 1;
    const at = stock.findIndex((name, position) => position >= from && (name === part || (last && name.startsWith(part))));
    from = at + 1;
    return at !== -1;
  });
}

/** The rule on the retro root itself: values for the theme, no drawing. */
const isPack = (rule) => rule.selector.trim() === '[data-theme="retro"]';

const COMPONENTS = {
  '[data-slot="input"]': { file: "input", tags: ["Input"] },
  '[data-slot="textarea"]': { file: "textarea", tags: ["Textarea"] },
  '[data-slot="skeleton"]': { file: "skeleton", tags: ["Skeleton"] },
  ".group\\/button": { file: "button", tags: ["Button"] },
  '[data-slot="card"]': { file: "card", tags: ["Card"] },
  '[data-slot="card-header"]': { file: "card", tags: ["CardHeader"] },
  '[data-slot="card-title"]': { file: "card", tags: ["CardTitle"] },
  '[data-slot="card-footer"]': { file: "card", tags: ["CardFooter"] },
  '[data-slot="empty"]': { file: "empty", tags: ["Empty"] },
  '[data-slot="empty-icon"]': { file: "empty", tags: ["EmptyMedia"] },
  '[data-slot="empty-title"]': { file: "empty", tags: ["EmptyTitle"] },
  '[data-slot="empty-description"]': { file: "empty", tags: ["EmptyDescription"] },
  '[data-slot="empty-content"]': { file: "empty", tags: ["EmptyContent"] },
  '[data-slot="breadcrumb-list"]': { file: "breadcrumb", tags: ["BreadcrumbList"] },
  '[data-slot="breadcrumb-item"]': { file: "breadcrumb", tags: ["BreadcrumbItem"] },
  '[data-slot="breadcrumb-page"]': { file: "breadcrumb", tags: ["BreadcrumbPage"] },
  '[data-slot="breadcrumb-separator"]': { file: "breadcrumb", tags: ["BreadcrumbSeparator"] },
  '[data-slot="table-header"]': { file: "table", tags: ["TableHeader"] },
  '[data-slot="table-body"]': { file: "table", tags: ["TableBody"] },
  '[data-slot="table-head"]': { file: "table", tags: ["TableHead"] },
  '[data-slot="checkbox"]': { file: "checkbox", tags: ["Checkbox"] },
  '[data-slot="switch"]': { file: "switch", tags: ["Switch"] },
  '[data-slot="switch-thumb"]': { file: "switch", tags: ["Switch"] },
  '[data-slot="radio-group"]': { file: "radio-group", tags: ["RadioGroup"] },
  '[data-slot="radio-group-item"]': { file: "radio-group", tags: ["RadioGroupItem"] },
  // The dot of a radio button is the one child of the indicator. It has no slot.
  '[data-slot="radio-group-indicator"]': { file: "radio-group", tags: ["RadioGroupItem"] },
  '[data-slot="input-group"]': { file: "input-group", tags: ["InputGroup"] },
  // A button of an input group takes the classes of the input group file.
  '[data-slot="input-group"] .group\\/button': { file: "input-group", tags: ["InputGroupButton"] },
  '[data-slot="avatar"]': { file: "avatar", tags: ["Avatar"] },
  '[data-slot="avatar-image"]': { file: "avatar", tags: ["AvatarImage"] },
  '[data-slot="avatar-fallback"]': { file: "avatar", tags: ["AvatarFallback"] },
  '[data-slot="avatar-group-count"]': { file: "avatar", tags: ["AvatarGroupCount"] },
  '[data-slot="alert"]': { file: "alert", tags: ["Alert", "StatusAlert"] },
  '[data-slot="alert-title"]': { file: "alert", tags: ["AlertTitle"] },
  '[data-slot="badge"]': { file: "badge", tags: ["Badge", "StatusBadge"] },
  '[data-slot="tooltip-content"]': { file: "tooltip", tags: ["TooltipContent"] },
  '[data-slot="pagination-content"]': { file: "pagination", tags: ["PaginationContent"] },
  '[data-slot="pagination-link"]': { file: "button", tags: ["PaginationLink", "PaginationPrevious", "PaginationNext"] },
  '[data-slot="alert-description"]': { file: "alert", tags: ["AlertDescription"] },
  '[data-slot="label"]': { file: "label", tags: ["Label"] },
  // A form label and a field label render the label: its classes are theirs.
  '[data-slot="form-label"]': { file: "label", tags: ["FormLabel"] },
  // A field label holds the classes of the label and its own.
  '[data-slot="field-label"]': { file: ["label", "field"], tags: ["FieldLabel"] },
  '[data-slot="field-set"]': { file: "field", tags: ["FieldSet"] },
  '[data-slot="field-legend"]': { file: "field", tags: ["FieldLegend"] },
  '[data-slot="field-group"]': { file: "field", tags: ["FieldGroup"] },
  '[data-slot="field"]': { file: "field", tags: ["Field"] },
  '[data-slot="field-content"]': { file: "field", tags: ["FieldContent"] },
  '[data-slot="field-description"]': { file: "field", tags: ["FieldDescription"] },
  // The status pill is a composite of the badge: its classes are the badge's.
  '[data-slot="status-pill"]': { file: ["badge", "status-pill"], tags: ["StatusPill"] },
  '[data-slot="status-pill-dot"]': { file: "status-pill", tags: [] },
  // The caption of the paginated table: no call site reaches its classes.
  '[data-slot="table-pagination"]': { file: "paginated-table", tags: [] },
  '[data-slot="toolbar"]': { file: "toolbar", tags: ["Toolbar"] },
  '[data-slot="toolbar-child"]': { file: "toolbar", tags: ["ToolbarChild"] },
  '[data-slot="toolbar-separator"]': { file: ["separator", "toolbar"], tags: ["ToolbarSeparator"] },
  '[data-slot="toolbar-button"]': { file: ["button", "toolbar"], tags: ["ToolbarButton"] },
  '[data-slot="toolbar-search"] [data-slot="input-group"]': { file: ["input-group", "toolbar"], tags: [] },
  '[data-slot="toolbar-search"] [data-slot="input-group-control"]': { file: ["input", "input-group"], tags: ["ToolbarSearchInput"] },
  '[data-slot="toolbar-count"]': { file: ["badge", "toolbar"], tags: ["ToolbarCount"] },
  '[data-slot="form-description"]': { file: "form", tags: ["FormDescription"] },
  '[data-slot="form-message"]': { file: "form", tags: ["FormMessage"] },
  // An item of a toggle group takes the toggle classes too.
  ".group\\/toggle": { file: "toggle", tags: ["Toggle", "ToggleGroupItem"] },
  '[data-slot="popover-content"]': { file: "popover", tags: ["PopoverContent", "BoundedPopoverContent"] },
  '[data-slot="popover-header"]': { file: "popover", tags: ["PopoverHeader"] },
  '[data-slot="popover-title"]': { file: "popover", tags: ["PopoverTitle"] },
  '[data-slot="scroll-area-scrollbar"]': { file: "scroll-area", tags: ["ScrollBar"] },
  '[data-slot="sheet-overlay"]': { file: "sheet", tags: ["SheetOverlay"] },
  '[data-slot="sheet-content"]': { file: "sheet", tags: ["SheetContent"] },
  '[data-slot="sheet-content"] > button': { file: "sheet", tags: ["SheetContent"] },
  '[data-slot="sheet-header"]': { file: "sheet", tags: ["SheetHeader"] },
  '[data-slot="sheet-footer"]': { file: "sheet", tags: ["SheetFooter"] },
  '[data-slot="dropdown-menu-content"]': { file: "dropdown-menu", tags: ["DropdownMenuContent","BoundedDropdownMenuContent"] },
  '[data-slot="dropdown-menu-sub-content"]': { file: "dropdown-menu", tags: ["DropdownMenuSubContent"] },
  '[data-slot="dropdown-menu-item"]': { file: "dropdown-menu", tags: ["DropdownMenuItem"] },
  '[data-slot="dropdown-menu-checkbox-item"]': { file: "dropdown-menu", tags: ["DropdownMenuCheckboxItem"] },
  '[data-slot="dropdown-menu-radio-item"]': { file: "dropdown-menu", tags: ["DropdownMenuRadioItem"] },
  '[data-slot="dropdown-menu-sub-trigger"]': { file: "dropdown-menu", tags: ["DropdownMenuSubTrigger"] },
  '[data-slot="dropdown-menu-label"]': { file: "dropdown-menu", tags: ["DropdownMenuLabel"] },
  '[data-slot="dropdown-menu-separator"]': { file: "dropdown-menu", tags: ["DropdownMenuSeparator"] },
  '[data-slot="select-trigger"]': { file: "select", tags: ["SelectTrigger"] },
  '[data-slot="select-content"]': { file: "select", tags: ["SelectContent","BoundedSelectContent"] },
  '[data-slot="select-label"]': { file: "select", tags: ["SelectLabel"] },
  '[data-slot="select-item"]': { file: "select", tags: ["SelectItem"] },
  '[data-slot="select-group"]': { file: "select", tags: ["SelectGroup"] },
  '[data-slot="select-content"] > div': { file: "select", tags: ["SelectContent"] },
  '[data-slot="select-item"] > span': { file: "select", tags: ["SelectItem"] },
  '[data-slot="select-trigger"] > svg': { file: "select", tags: ["SelectTrigger"] },
  '[data-slot="tabs-list"]': { file: "tabs", tags: ["TabsList", "TabsListRow"] },
  '[data-slot="tabs-trigger"]': { file: "tabs", tags: ["TabsTrigger"] },
  '[data-slot="tabs-content"]': { file: "tabs", tags: ["TabsContent"] },
  '[data-slot="alert-dialog-overlay"]': { file: "alert-dialog", tags: ["AlertDialogOverlay"] },
  '[data-slot="alert-dialog-content"]': { file: "alert-dialog", tags: ["AlertDialogContent"] },
  '[data-slot="alert-dialog-header"]': { file: "alert-dialog", tags: ["AlertDialogHeader"] },
  '[data-slot="alert-dialog-title"]': { file: "alert-dialog", tags: ["AlertDialogTitle"] },
  '[data-slot="alert-dialog-description"]': { file: "alert-dialog", tags: ["AlertDialogDescription"] },
  '[data-slot="command"]': { file: "command", tags: ["Command"] },
  // The dialog of a command menu takes its corner class from the command file.
  '[data-slot="dialog-content"]': { file: ["dialog", "command"], tags: ["DialogContent", "CommandDialog"] },
  '[data-slot="dialog-overlay"]': { file: "dialog", tags: ["DialogOverlay"] },
  '[data-slot="dialog-header"]': { file: "dialog", tags: ["DialogHeader"] },
  '[data-slot="dialog-title"]': { file: "dialog", tags: ["DialogTitle"] },
  '[data-slot="dialog-description"]': { file: "dialog", tags: ["DialogDescription"] },
  // The close button of a dialog is a button: it takes classes of both files.
  // A call site cannot set a class on it.
  '[data-slot="dialog-close"]': { file: ["dialog", "button"], tags: [] },
  // The search field of a command menu is an input group.
  '[data-slot="command-input-wrapper"] [data-slot="input-group"]': { file: "input-group", tags: ["InputGroup"] },
  '[data-slot="command-group"]': { file: "command", tags: ["CommandGroup"] },
  '[data-slot="command-separator"]': { file: "command", tags: ["CommandSeparator"] },
  '[data-slot="command-item"]': { file: "command", tags: ["CommandItem"] },
  '[data-slot="sidebar-wrapper"]': { file: "sidebar", tags: ["SidebarProvider"] },
  '[data-slot="sidebar-header"]': { file: "sidebar", tags: ["SidebarHeader"] },
  '[data-slot="sidebar-content"]': { file: "sidebar", tags: ["SidebarContent"] },
  '[data-slot="sidebar-menu"]': { file: "sidebar", tags: ["SidebarMenu"] },
  '[data-slot="sidebar-group-label"]': { file: "sidebar", tags: ["SidebarGroupLabel"] },
  '[data-slot="sidebar-menu-button"]': { file: "sidebar", tags: ["SidebarMenuButton"] },
  '[data-slot="sidebar-menu-sub-button"]': { file: "sidebar", tags: ["SidebarMenuSubButton"] },
  '[data-slot="sidebar-group-action"]': { file: "sidebar", tags: ["SidebarGroupAction"] },
  '[data-slot="sidebar-menu-action"]': { file: "sidebar", tags: ["SidebarMenuAction"] },
  '[data-slot="sidebar-menu-badge"]': { file: "sidebar", tags: ["SidebarMenuBadge"] },
  '[data-slot="sidebar-menu-skeleton"]': { file: "sidebar", tags: ["SidebarMenuSkeleton"] },
  '[data-slot="input-otp-slot"]': { file: "input-otp", tags: ["InputOTPSlot"] },
  '[data-slot="input-otp-group"]': { file: "input-otp", tags: ["InputOTPGroup"] },
  '[data-slot="input-otp-separator"]': { file: "input-otp", tags: ["InputOTPSeparator"] },
  '[data-slot="native-select"]': { file: "native-select", tags: ["NativeSelect"] },
  '[data-slot="native-select-icon"]': { file: "native-select", tags: ["NativeSelect"] },
  '[data-slot="accordion"]': { file: "accordion", tags: ["Accordion"] },
  '[data-slot="accordion-item"]': { file: "accordion", tags: ["AccordionItem"] },
  '[data-slot="accordion-trigger"]': { file: "accordion", tags: ["AccordionTrigger"] },
  '[data-slot="accordion-content"]': { file: "accordion", tags: ["AccordionContent"] },
  '[data-slot="accordion-trigger-icon"]': { file: "accordion", tags: ["AccordionTrigger"] },
  '[data-slot="accordion-content"] > div': { file: "accordion", tags: ["AccordionContent"] },
  '[data-slot="toggle-group"]': { file: "toggle-group", tags: ["ToggleGroup", "SegmentedToggleGroup"] },
  '[data-slot="toggle-group-item"]': { file: "toggle-group", tags: ["ToggleGroupItem"] },
  '[data-slot="combobox-content"]': { file: "combobox", tags: ["ComboboxContent"] },
  '[data-slot="combobox-item"]': { file: "combobox", tags: ["ComboboxItem"] },
  '[data-slot="calendar"]': { file: "calendar", tags: ["Calendar"] },
  // A day of the calendar is a button: it holds the classes of both files.
  '[data-slot="calendar"] .group\\/button': { file: ["button", "calendar"], tags: [] },
};

/** Each quoted text of the stock file, or files, of one target. */
function classListsOf(target) {
  return [target.file].flat().flatMap((file) => [...read(`src/components/ui/${file}.tsx`).matchAll(/"([^"]*)"/g)].map((text) => text[1]));
}

/** The components, sizes and variants that one REMAP rule is for. */
function targetsOf(keys) {
  return keys.split(/, (?=\[data-theme)/).map((key) => {
    const [, within = "", name] = /\[data-theme="retro"\] (\[data-slot="[a-z-]+"\] )?(\[data-slot="[a-z-]+"\]|\.group\\\/[a-z-]+)/.exec(key);
    // A key of two parts may stand for a component of its own (the button of an input group).
    const component = COMPONENTS[`${within}${name}`] ?? COMPONENTS[name];
    if (!component) throw new Error(`no component is known for the key ${name}`);
    return {
      ...component,
      sizes: [...key.matchAll(/\[data-size="([a-z-]+)"\]/g)].map((size) => size[1]),
      variants: [...key.matchAll(/\[data-variant="([a-z-]+)"\]/g)].map((variant) => variant[1]),
    };
  });
}

/** Each production `.tsx` file under the two source roots. */
function sourceFiles(dir = REPO_ROOT, rel = "") {
  const found = [];
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!rel && !["src", "packages"].includes(entry.name)) continue;
      if (["node_modules", "__tests__", ".next", "dist"].includes(entry.name)) continue;
      found.push(...sourceFiles(dir, path));
    } else if (entry.name.endsWith(".tsx") && !/\.(test|spec)\.tsx$/.test(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

/** The opening tags of one component in a source text. */
function openingTags(source, tag) {
  const tags = [];
  const open = new RegExp(`<${tag}\\b`, "g");
  let match;
  while ((match = open.exec(source))) {
    let depth = 0;
    let at = open.lastIndex;
    for (; at < source.length; at += 1) {
      if (source[at] === "{") depth += 1;
      else if (source[at] === "}") depth -= 1;
      else if (source[at] === ">" && depth === 0 && source[at - 1] !== "=") break;
    }
    tags.push(source.slice(match.index, at));
  }
  return tags;
}

describe("the retro stylesheet", () => {
  it("holds rules in the base layer and the utilities layer, and the HOST rules after them", () => {
    expect(LAYERS.map((layer) => layer.name).sort()).toEqual(["base", "utilities"]);
    // Outside the layers there are rules only: no at-rule, no other text.
    expect(OUTSIDE.replace(/([^{}]+)\{([^{}]*)\}/g, "").trim()).toBe("");
    expect(OUTSIDE).not.toContain("@");
    // Each HOST rule comes after the last layer.
    const tail = CSS.slice(Math.max(...LAYERS.map((layer) => layer.end)));
    expect(rules(tail).length).toBe(hostRules().length);
  });

  it("a HOST rule matches under the retro pack only and draws a value, no token, with no `!important`", () => {
    // The host stylesheet held these rules outside every layer. They keep that
    // place here, so they win against each utility as they did there.
    expect(hostRules().length).toBeGreaterThan(0);
    for (const rule of hostRules()) {
      for (const part of splitTop(rule.selector)) {
        expect(part, `${part} matches outside the retro pack`).toMatch(HOST_SCOPE);
      }
      expect(rule.declarations, `${rule.selector} draws with !important`).not.toContain("!important");
      // A custom property is a value of the PACK rule, in the base layer.
      expect(rule.declarations, `${rule.selector} sets a custom property`).not.toMatch(/(?:^|;)\s*--/);
    }
  });

  it("the host stylesheet names no pack: its retro rules are the HOST rules", () => {
    // The light-mode typography, the control grounds, the sidebar brand and
    // the seams of the card, the table and the badge (cinatra#5875).
    const host = read("src/app/globals.css").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(host).not.toContain("data-theme");
    const selectors = hostRules().map((rule) => rule.selector).join("\n");
    for (const key of [
      " h2",
      " h3",
      ".sidebar-brand",
      '[data-slot="sidebar-header"] a',
      '[data-slot="sidebar-rail"]',
      '[data-slot="card"]',
      '[data-slot="table-cell"][class~="p-2"]',
      '[data-slot="table-head"][class~="px-2"]',
      '[data-slot="badge"][data-variant="secondary"]',
    ]) {
      expect(selectors, `no HOST rule for ${key}`).toContain(key);
    }
  });

  it("matches under the retro pack only", () => {
    for (const layer of LAYERS) {
      for (const rule of rules(layer.body)) {
        if (isPack(rule)) continue;
        for (const part of splitTop(rule.selector)) {
          // The stock toaster has no slot. The attributes of the toast library
          // (`data-sonner-toaster`, `data-sonner-toast`) are its key.
          expect(part, `${part} matches outside the retro pack`).toMatch(/^(?:(:where\()?\[data-theme="retro"\] |:where\(\[data-theme="retro"\]\) (?::is\()?)(\[data-slot="|\.group\\\/|\[data-sonner-toast(?:er)?\])/);
        }
      }
    }
  });

  it("a PACK rule sets values on the retro root and draws nothing", () => {
    // The one rule that names no slot. It holds custom properties only: a
    // value that the theme reads (the radius scale). A property that draws
    // (a colour, a border) on the root is not a PACK rule.
    const pack = LAYERS.flatMap((layer) => rules(layer.body).map((rule) => ({ ...rule, layer: layer.name }))).filter(isPack);
    expect(pack.length).toBe(1);
    for (const rule of pack) {
      expect(rule.layer).toBe("base");
      const names = rule.declarations.split(";").map((line) => line.split(":")[0].trim()).filter(Boolean);
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) expect(name, `${name} is not a custom property`).toMatch(/^--[a-z0-9-]+$/);
    }
  });

  it("the theme reads the radius scale of the retro pack and falls back to the stock scale", () => {
    // Each step from sm to 4xl (lg is `--radius` in both scales) holds the
    // stock term and the retro term. The fallback is 0: outside the retro
    // pack the stock shadcn scale holds, with no declaration in a pack block.
    const theme = read("packages/design/src/theme.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const stock = { sm: "0.6", md: "0.8", xl: "1.4", "2xl": "1.8", "3xl": "2.2", "4xl": "2.6" };
    const retro = { sm: "(var(--radius) - 4px)", md: "(var(--radius) - 2px)", xl: "(var(--radius) + 4px)", "2xl": "1rem", "3xl": "1.5rem", "4xl": "2rem" };
    for (const step of Object.keys(stock)) {
      const value = new RegExp(String.raw`--radius-${step}:\s*([^;]+);`).exec(theme)?.[1];
      expect(value, `--radius-${step}`).toBe(
        `calc(var(--radius) * ${stock[step]} * (1 - var(--retro-radius-scale, 0)) + ${retro[step]} * var(--retro-radius-scale, 0))`,
      );
    }
    expect(/--radius-lg:\s*([^;]+);/.exec(theme)?.[1]).toBe("var(--radius)");
    expect(CSS).toMatch(/\[data-theme="retro"\]\s*\{\s*--retro-radius-scale:\s*1;[^}]*\}/);
  });

  it("a small label has capitals, tracking and the mono face in the retro pack only (cinatra#7115)", () => {
    // Each value reads a property of the PACK rule. Its fallback is the label
    // of the default theme, so a pack that sets nothing draws that one.
    const theme = read("packages/design/src/theme.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const lanes = [...theme.matchAll(/--(tracking-(?:kicker|kicker-wide|page-label|badge|picker-prefix)|text-badge-2xs--letter-spacing):\s*([^;]+);/g)];
    expect(lanes).toHaveLength(6);
    for (const [, name, value] of lanes) expect(value, `--${name} holds without the retro pack`).toContain("* var(--retro-label-scale, 0)");
    expect(theme).toMatch(/text-transform:\s*var\(--retro-label-case, none\)/);
    expect(theme).toMatch(/font-family:\s*var\(--retro-label-font, var\(--font-sans\)\)/);
    expect(theme).toMatch(/font-weight:\s*calc\(500 \+ \(--value\(integer\) - 500\) \* var\(--retro-label-scale, 0\)\)/);
    expect(theme).toMatch(/letter-spacing:\s*calc\(--value\(--tracking-\*\) \* var\(--retro-label-scale, 0\)\)/);
    const pack = LAYERS.flatMap((layer) => rules(layer.body)).find(isPack).declarations;
    for (const value of ["--retro-label-scale: 1;", "--retro-label-case: uppercase;", "--retro-label-font: var(--font-mono);"]) expect(pack).toContain(value);
  });

  it("a REMAP rule is one stock class on a slot, at the specificity of that class", () => {
    const remap = remapRules();
    expect(remap.length).toBeGreaterThan(0);
    for (const rule of remap) {
      expect(rule.selector, `${rule.selector} is not a REMAP rule`).toMatch(REMAP);
    }
  });

  it("a REMAP rule names a class that the stock component holds", () => {
    const remap = remapRules();
    for (const rule of remap) {
      const [, keys, escaped] = REMAP.exec(rule.selector);
      const stockClass = escaped.replace(/\\(.)/g, "$1");
      for (const target of targetsOf(keys)) {
        const classes = classListsOf(target).flatMap((list) => list.split(/\s+/));
        expect(classes, `${target.file}.tsx does not hold ${stockClass}`).toContain(stockClass);
      }
    }
  });

  it("no call site sets a class that a REMAP rule gives a retro value", () => {
    // A call site that sets the same class as the stock class keeps that
    // class, so the REMAP rule would also change the call site's value under
    // the retro pack. Such a call site writes the value in the bracket form
    // (`px-[0.75rem]`), which the rule does not match, or drops the class.
    const remap = remapRules();
    const wanted = [];
    for (const rule of remap) {
      const [, keys, escaped] = REMAP.exec(rule.selector);
      const stockClass = escaped.replace(/\\(.)/g, "$1");
      // A rule that matches the stock run of classes does not match a call
      // site that sets the class itself: the test below holds the run.
      if (runsOf(keys).some((run) => run.split(" ").includes(stockClass))) continue;
      for (const target of targetsOf(keys)) wanted.push({ ...target, stockClass });
    }
    const found = [];
    for (const file of sourceFiles()) {
      if (isStockFile(file)) continue;
      const source = read(file);
      for (const tag of new Set(wanted.flatMap((rule) => rule.tags))) {
        if (!source.includes(`<${tag}`)) continue;
        for (const text of openingTags(source, tag)) {
          const className = /className=(?:"([^"]*)"|\{((?:[^{}]|\{[^{}]*\})*)\})/.exec(text);
          if (!className) continue;
          const tokens = new Set((className[1] ?? className[2]).split(/[\s"'`]+/));
          const size = /\bsize="([a-z-]+)"/.exec(text)?.[1] ?? (/\bsize=\{/.test(text) ? null : "default");
          const variant = /\bvariant="([a-z-]+)"/.exec(text)?.[1] ?? (/\bvariant=\{/.test(text) ? null : "default");
          for (const rule of wanted) {
            if (!rule.tags.includes(tag) || !tokens.has(rule.stockClass)) continue;
            if (rule.sizes.length > 0 && size !== null && !rule.sizes.includes(size)) continue;
            if (rule.variants.length > 0 && variant !== null && !rule.variants.includes(variant)) continue;
            found.push(`${file}: <${tag}> sets ${rule.stockClass}`);
          }
        }
      }
    }
    expect([...new Set(found)]).toEqual([]);
  });

  it("a REMAP rule for a class that call sites set matches the stock run of classes", () => {
    // tailwind-merge keeps the last of two equal classes, so a class that a
    // call site sets moves to the end of the list. The stock run (the class
    // with its neighbours, in the order of the stock file) is then gone, and
    // the rule does not match. The run must be a part of one class list of
    // the stock file, and it must hold the class of the rule. A call site can
    // also take the neighbours away (its own alignment class replaces the
    // stock one), so a run may name classes that stand in this order in the
    // stock list with other classes between them.
    const withRun = remapRules().filter((rule) => runsOf(REMAP.exec(rule.selector)[1]).length > 0);
    expect(withRun.length).toBeGreaterThan(0);
    for (const rule of withRun) {
      const [, keys, escaped] = REMAP.exec(rule.selector);
      const stockClass = escaped.replace(/\\(.)/g, "$1");
      for (const target of targetsOf(keys)) {
        const lists = classListsOf(target);
        for (const run of runsOf(keys)) {
          expect(run.split(" "), `${run} does not hold ${stockClass}`).toContain(stockClass);
          expect(run.split(" ").length, `${run} names no neighbour`).toBeGreaterThan(1);
          expect(lists.some((list) => list.includes(run) || holdsInOrder(list, run)), `${target.file}.tsx holds no class list with the run ${run}`).toBe(true);
        }
      }
    }
  });

  it("a STATE rule names no stock class and sits one step below a variant class", () => {
    const state = stateRules();
    expect(state.length).toBeGreaterThan(0);
    for (const rule of state) {
      expect(rule.selector, `${rule.selector} is not a STATE rule`).toMatch(STATE);
      // Specificity: one for the key, one for each state outside `:where()`.
      // A variant class of a call site has one more, so it wins.
      const [, states] = STATE.exec(rule.selector);
      expect((states.match(/:/g) ?? []).length).toBeLessThanOrEqual(1);
    }
    // Each STATE rule comes after each REMAP rule: at the same specificity it
    // wins against the REMAP rule of the resting state.
    const all = rules(layerBody("utilities"));
    expect(all.findIndex(isState)).toBeGreaterThan(all.findLastIndex((rule) => !isState(rule)));
  });

  it("a default button that sets its own ground sets its hover ground too", () => {
    // The stock default button changes its ground on hover. A call site that
    // replaces the ground and not the hover ground shows the primary colour
    // on hover, in each pack.
    const found = [];
    for (const file of sourceFiles()) {
      if (isStockFile(file)) continue;
      const source = read(file);
      if (!source.includes("<Button")) continue;
      for (const text of openingTags(source, "Button")) {
        if (/\bvariant=/.test(text) && !/\bvariant="default"/.test(text)) continue;
        const className = /className=(?:"([^"]*)"|\{((?:[^{}]|\{[^{}]*\})*)\})/.exec(text);
        if (!className) continue;
        const tokens = (className[1] ?? className[2]).split(/[\s"'`]+/);
        if (tokens.some((token) => /^bg-/.test(token)) && !tokens.some((token) => /^hover:bg-/.test(token))) {
          found.push(`${file}: ${tokens.filter((token) => /^bg-/.test(token)).join(" ")}`);
        }
      }
    }
    expect(found).toEqual([]);
  });

  it("an ADDITIVE rule holds no class, so every utility wins against it", () => {
    const additive = rules(layerBody("base"));
    expect(additive.length).toBeGreaterThan(0);
    for (const rule of additive) {
      // The marker class of a component (`group/button`) is a key, not a utility.
      // The dark qualifier names the mode of the page, not a utility.
      const bare = rule.selector.replace(':is(.dark *, [data-mode="dark"] *)', "");
      expect(bare.replace(/\.group\\\/[a-z-]+/g, "")).not.toMatch(/\.[a-z]/);
      expect(rule.selector).not.toContain(":where(");
    }
  });

  it("an ADDITIVE rule that draws with `!important` is a rule for a toast", () => {
    // The toast library adds its stylesheet at run time, outside every layer:
    // a rule in a layer wins against it only with `!important`. No other
    // ADDITIVE rule draws with it, so a utility wins against each of them. A
    // custom property is a value, not a drawing, and is not counted here.
    const strong = [];
    for (const rule of rules(layerBody("base"))) {
      for (const line of rule.declarations.split(";")) {
        if (!line.includes("!important") || /^\s*--/.test(line)) continue;
        strong.push(rule.selector.trim());
      }
    }
    expect(strong.length).toBeGreaterThan(0);
    for (const selector of strong) {
      expect(selector, `${selector} draws with !important`).toMatch(/^\[data-theme="retro"\] \[data-sonner-toast\]/);
    }
  });

  it("the layer of an ADDITIVE rule comes before the utilities layer of the host", () => {
    // The first appearance of a layer sets its place in the order. The host
    // loads the base layer, then the utilities layer, and its components layer
    // starts after both: a rule there wins against a utility of a call site.
    const host = read("src/app/globals.css");
    const base = host.indexOf("layer(base)");
    const utilities = host.indexOf("layer(utilities)");
    expect(base).toBeGreaterThan(-1);
    expect(utilities).toBeGreaterThan(base);
    expect(host.indexOf("@layer components")).toBeGreaterThan(utilities);
    // No layer statement sets another order.
    expect(host).not.toMatch(/@layer\s+[a-z]+\s*,/);
    expect(rules(layerBody("base")).length).toBeGreaterThan(0);
    expect(LAYERS.map((layer) => layer.name)).not.toContain("components");
  });

  it("holds no colour literal: each colour comes from a token", () => {
    expect(CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\b(?:rgb|hsl|oklch)a?\(/);
  });

  it("the host and the design package both load it, after the theme layer", () => {
    const host = read("src/app/globals.css");
    expect(host.indexOf("packages/design/src/retro.css")).toBeGreaterThan(host.indexOf("packages/design/src/theme.css"));
    expect(read("packages/design/src/index.css")).toContain('@import "./retro.css";');
    expect(JSON.parse(read("packages/design/package.json")).exports["./retro.css"]).toBe("./src/retro.css");
  });
});
