// One token source gate (cinatra#4726): the parser and the two checks, on
// synthetic stylesheets and tables, plus a live smoke of the working tree.
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";

import {
  checkMapping,
  checkOneOwner,
  declarationsByScope,
  flattenUiJson,
  parseMappingTable,
  runChecks,
} from "../check-token-source.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const PKG_TOKENS = `/* a comment with a brace: text-page-title-{sm,md,lg} */
:root {
  --background: #f1f1ed;
  --accent: #364e81;
  --primary: var(--accent);
}
.cinatra {
  --logo-color: #7a2e3a;
}
.dark {
  --background: oklch(0.129 0.042 264.695);
}
`;
const PKG_THEME = `@theme inline {
  --color-background: var(--background);
  --font-sans: var(--font-inter), ui-sans-serif;
}
`;

describe("declarationsByScope", () => {
  it("reads the four scopes, a comment with a brace notwithstanding", () => {
    const d = declarationsByScope(PKG_TOKENS + PKG_THEME);
    expect(Object.keys(d[":root"])).toEqual(["--background", "--accent", "--primary"]);
    expect(d[".cinatra"]["--logo-color"]).toBe("#7a2e3a");
    expect(d[".dark"]["--background"]).toBe("oklch(0.129 0.042 264.695)");
    expect(d["@theme inline"]["--color-background"]).toBe("var(--background)");
  });

  it("does not count a descendant rule as the scope", () => {
    const d = declarationsByScope(".dark .badge {\n  --x: 1;\n}\n");
    expect(d[".dark"]).toBeUndefined();
  });
});

describe("checkOneOwner", () => {
  it("passes when the package owns every scope and the host declares nothing", () => {
    const findings = checkOneOwner({
      "packages/design/src/tokens.css": PKG_TOKENS,
      "packages/design/src/theme.css": PKG_THEME,
      "src/app/globals.css": ".cinatra body {\n  font-family: var(--font-sans);\n}\n",
    });
    expect(findings).toEqual([]);
  });

  it("fails on a second declaration of the same property in the same scope", () => {
    const findings = checkOneOwner({
      "packages/design/src/tokens.css": PKG_TOKENS,
      "packages/design/src/theme.css": PKG_THEME,
      "src/app/globals.css": ":root {\n  --background: #ffffff;\n}\n",
    });
    expect(findings.map((f) => f.check).sort()).toEqual(["duplicate", "owner"]);
    expect(findings.find((f) => f.check === "duplicate").message).toContain("`:root --background`");
  });

  it("fails on a host-only token too: the host owns no scope", () => {
    const findings = checkOneOwner({
      "packages/design/src/tokens.css": PKG_TOKENS,
      "packages/design/src/theme.css": PKG_THEME,
      "src/app/globals.css": "@theme inline {\n  --color-new: var(--new);\n}\n",
    });
    expect(findings).toHaveLength(1);
    expect(findings[0].check).toBe("owner");
    expect(findings[0].message).toContain("packages/design/src/theme.css");
  });
});

const README = `# x

### Mapping to the design repository's \`tokens/ui.json\`

Prose.

| ui.json | package token | status | note |
|---|---|---|---|
| \`surface.paper\` | \`--background\` | same | ground |
| \`ink.blue\` | \`--primary\` | same | |
| \`accent.burgundy\` | \`--logo-color\` | same | |
| \`accent.rust\` | (none) | none | |
| \`font.font-sans\` | \`--font-sans\` | approved | Inter, not Archivo |

## Next
`;

describe("parseMappingTable", () => {
  it("reads the rows under the heading that names tokens/ui.json", () => {
    const rows = parseMappingTable(README);
    expect(rows).toHaveLength(5);
    expect(rows[0]).toEqual({ key: "surface.paper", token: "--background", status: "same", note: "ground" });
    expect(rows[3].status).toBe("none");
  });

  it("throws when the heading is missing", () => {
    expect(() => parseMappingTable("# nothing\n")).toThrow(/tokens\/ui.json/);
  });
});

describe("checkMapping", () => {
  const pkg = declarationsByScope(PKG_TOKENS + PKG_THEME);
  const rows = parseMappingTable(README);
  const ui = {
    meta: { version: "0.1.0" },
    surface: { paper: "#F1F1ED" },
    ink: { blue: "#364e81" },
    accent: { burgundy: "#7a2e3a", rust: "#b0613a" },
    font: { "font-sans": '"Archivo", ui-sans-serif' },
  };

  it("flattens ui.json to group.key and leaves meta out", () => {
    expect(flattenUiJson(ui)["surface.paper"]).toBe("#F1F1ED");
    expect(Object.keys(flattenUiJson(ui))).not.toContain("meta.version");
  });

  it("passes when every same row matches, case and whitespace aside, and var() chains are followed", () => {
    expect(checkMapping(rows, pkg, ui)).toEqual([]);
  });

  it("without ui.json it still fails on a row that names a token the package lacks", () => {
    const bad = [...rows, { key: "ink.ink", token: "--foreground", status: "same", note: "" }];
    const findings = checkMapping(bad, pkg, undefined);
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("--foreground");
  });

  it("fails on a value that drifted", () => {
    const drifted = { ...ui, surface: { paper: "#ffffff" } };
    const findings = checkMapping(rows, pkg, drifted);
    expect(findings).toHaveLength(1);
    expect(findings[0].check).toBe("drift");
    expect(findings[0].message).toContain("#ffffff");
  });

  it("fails on a ui.json token with no row, and on a row with no ui.json token", () => {
    const more = { ...ui, ink: { blue: "#364e81", muted: "#5a6477" } };
    expect(checkMapping(rows, pkg, more).map((f) => f.message)).toEqual([
      expect.stringContaining("`ink.muted`"),
    ]);
    const less = { ...ui, accent: { rust: "#b0613a" } };
    expect(checkMapping(rows, pkg, less).map((f) => f.message)).toEqual([
      expect.stringContaining("`accent.burgundy` has a row"),
    ]);
  });

  it("does not compare an approved or a none row", () => {
    const other = { ...ui, font: { "font-sans": "Comic Sans" }, accent: { ...ui.accent, rust: "#000000" } };
    expect(checkMapping(rows, pkg, other)).toEqual([]);
  });
});

describe("the working tree", () => {
  it("passes the gate with the table alone", () => {
    const { findings, rows, uiChecked } = runChecks({ repoRoot: REPO_ROOT });
    expect(findings).toEqual([]);
    expect(rows).toBeGreaterThan(40);
    expect(uiChecked).toBe(false);
  });
});
