import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { ESLint } from "eslint";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const FIXTURE_DIR = path.join(__dirname, "fixtures");

/**
 * Run ESLint against a single file using the project's flat config.
 * Returns the JSON-formatted result array (one entry per file).
 *
 * `--no-ignore` defeats the `globalIgnores` entry that excludes the fixture
 * directory from `pnpm lint` (the fixtures intentionally violate the
 * boundary rules; default lint must skip them to stay green).
 *
 * `--no-inline-config` mirrors the ui-design-system-gate invocation: the
 * "exemptions are files-glob carve-outs, never inline eslint-disable"
 * contract must hold in this harness exactly as it does in the gate.
 */
function lintFile(file: string): Array<{
  filePath: string;
  messages: Array<{ ruleId: string | null; message: string; severity: number }>;
  errorCount: number;
}> {
  try {
    const stdout = execSync(
      `pnpm exec eslint --no-ignore --no-inline-config --format json "${file}"`,
      {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf-8",
      },
    );
    return JSON.parse(stdout);
  } catch (err) {
    const exec = err as { stdout?: Buffer | string; status?: number };
    const stdout = exec.stdout?.toString() ?? "";
    if (!stdout) {
      throw err;
    }
    return JSON.parse(stdout);
  }
}

function expectViolation(
  result: ReturnType<typeof lintFile>,
  messageSubstring: string,
) {
  const all = result[0];
  expect(all).toBeDefined();
  const matching = all.messages.filter(
    (m) =>
      m.ruleId === "no-restricted-imports" &&
      m.message.includes(messageSubstring),
  );
  expect(
    matching.length,
    `Expected no-restricted-imports rule with message including "${messageSubstring}", got: ${JSON.stringify(all.messages, null, 2)}`,
  ).toBeGreaterThan(0);
}

function expectNoBoundaryViolation(result: ReturnType<typeof lintFile>) {
  const all = result[0];
  expect(all).toBeDefined();
  const boundary = all.messages.filter(
    (m) => m.ruleId === "no-restricted-imports",
  );
  expect(
    boundary,
    `Expected no no-restricted-imports violations, got: ${JSON.stringify(boundary, null, 2)}`,
  ).toEqual([]);
}

// ───── Arbitrary color/type ban helpers (TYPE_BANS, cinatra#803) ─────

const TYPE_BAN_FRAGMENTS = [
  "Arbitrary color value",
  "Manual dark: color override",
  "Arbitrary text-[…] font size",
  "Arbitrary tracking-[…] letter-spacing",
];

function typeBanMessages(result: ReturnType<typeof lintFile>) {
  const all = result[0];
  expect(all).toBeDefined();
  return all.messages.filter(
    (m) =>
      m.ruleId === "no-restricted-syntax" &&
      TYPE_BAN_FRAGMENTS.some((fragment) => m.message.includes(fragment)),
  );
}

function expectTypeBan(
  result: ReturnType<typeof lintFile>,
  messageSubstring: string,
) {
  const matching = typeBanMessages(result).filter((m) =>
    m.message.includes(messageSubstring),
  );
  expect(
    matching.length,
    `Expected a no-restricted-syntax type ban including "${messageSubstring}", got: ${JSON.stringify(result[0]?.messages, null, 2)}`,
  ).toBeGreaterThan(0);
}

function expectNoTypeBans(result: ReturnType<typeof lintFile>) {
  const bans = typeBanMessages(result);
  expect(
    bans,
    `Expected no type-ban violations, got: ${JSON.stringify(bans, null, 2)}`,
  ).toEqual([]);
}

/**
 * Copy a fixture to a repo-relative destination so it is linted under the
 * config layer that owns that zone (the fixtures directory itself sits in
 * the `__tests__` carve-out, where TYPE_BANS intentionally do not apply).
 * Returns the absolute destination path; the caller removes it in afterAll.
 */
function copyFixtureTo(fixture: string, destRelative: string): string {
  const dest = path.join(REPO_ROOT, destRelative);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(FIXTURE_DIR, fixture), dest);
  return dest;
}

describe("sdk-dashboard ESLint import-boundary", () => {
  it("blocks @/* imports from inside sdk-dashboard", () => {
    const r = lintFile(
      path.join(FIXTURE_DIR, "forbidden-cinatra-import.fixture.ts"),
    );
    expectViolation(r, "Cinatra app source");
  });

  it("blocks @cinatra/* imports from inside sdk-dashboard", () => {
    const r = lintFile(
      path.join(FIXTURE_DIR, "forbidden-cinatra-package-import.fixture.ts"),
    );
    expectViolation(r, "Cinatra packages");
  });

  it("blocks better-auth imports from inside sdk-dashboard", () => {
    const r = lintFile(
      path.join(FIXTURE_DIR, "forbidden-better-auth-import.fixture.ts"),
    );
    expectViolation(r, "better-auth");
  });

  it("blocks bullmq imports from inside sdk-dashboard", () => {
    const r = lintFile(
      path.join(FIXTURE_DIR, "forbidden-bullmq-import.fixture.ts"),
    );
    expectViolation(r, "bullmq");
  });

  it("blocks drizzle-cube/* imports outside the adapter directory", () => {
    const r = lintFile(
      path.join(
        FIXTURE_DIR,
        "forbidden-drizzle-cube-outside-adapter.fixture.ts",
      ),
    );
    expectViolation(r, "must live in packages/sdk-dashboard/src/adapters/drizzle-cube/");
  });

  it("blocks drizzle-cube/* imports across the repository", () => {
    // The drizzle-cube ban must apply outside packages/sdk-dashboard/src/** so
    // no other repo path can import drizzle-cube/server. This fixture proves
    // the ban applies everywhere via the Layer 1 config block.
    const r = lintFile(
      path.join(FIXTURE_DIR, "forbidden-drizzle-cube-anywhere.fixture.ts"),
    );
    expectViolation(r, "must live in packages/sdk-dashboard/src/adapters/drizzle-cube/");
  });

  it("blocks drizzle-cube/client/* imports outside the dashboards-components carve-out", () => {
    // The fixture lives under packages/sdk-dashboard/src/__tests__/fixtures/,
    // which is NOT inside the Layer 4 carve-out glob, so the Layer 1
    // client ban still fires. The carve-out message is asserted via
    // eslint.config.mjs CLIENT_BAN.
    const r = lintFile(
      path.join(FIXTURE_DIR, "forbidden-drizzle-cube-client.fixture.ts"),
    );
    expectViolation(r, "shared dashboards client shell");
  });

  it("blocks drizzle-cube/mcp imports outside the adapter directory", () => {
    const r = lintFile(
      path.join(FIXTURE_DIR, "forbidden-drizzle-cube-mcp.fixture.ts"),
    );
    expectViolation(r, "actor context");
  });

  describe("positive control: drizzle-cube/server is allowed inside the adapter", () => {
    const tempInAdapter = path.join(
      REPO_ROOT,
      "packages/sdk-dashboard/src/adapters/drizzle-cube/__boundary-fixture-allowed.fixture.ts",
    );

    beforeAll(() => {
      fs.copyFileSync(
        path.join(FIXTURE_DIR, "allowed-drizzle-cube-in-adapter.fixture.ts"),
        tempInAdapter,
      );
    });

    afterAll(() => {
      if (fs.existsSync(tempInAdapter)) fs.rmSync(tempInAdapter);
    });

    it("does NOT trigger no-restricted-imports for drizzle-cube/server", () => {
      const r = lintFile(tempInAdapter);
      expectNoBoundaryViolation(r);
    });
  });

  describe("positive control: drizzle-cube/mcp is allowed inside the adapter", () => {
    const tempInAdapter = path.join(
      REPO_ROOT,
      "packages/sdk-dashboard/src/adapters/drizzle-cube/__boundary-fixture-mcp-allowed.fixture.ts",
    );

    beforeAll(() => {
      fs.copyFileSync(
        path.join(FIXTURE_DIR, "allowed-drizzle-cube-mcp-in-adapter.fixture.ts"),
        tempInAdapter,
      );
    });

    afterAll(() => {
      if (fs.existsSync(tempInAdapter)) fs.rmSync(tempInAdapter);
    });

    it("does NOT trigger no-restricted-imports for drizzle-cube/mcp", () => {
      const r = lintFile(tempInAdapter);
      expectNoBoundaryViolation(r);
    });
  });

  describe("positive control: drizzle-cube/client is allowed inside packages/dashboards/src/components/", () => {
    // The fixture lives at a permanent path under the Layer 4 carve-out glob
    // `packages/dashboards/src/components/**/*.{ts,tsx}` and is not copied.
    const allowedFixture = path.join(
      REPO_ROOT,
      "packages/dashboards/src/components/__fixtures__/dc-client-allowed.fixture.tsx",
    );

    it("does NOT trigger no-restricted-imports for drizzle-cube/client", () => {
      const r = lintFile(allowedFixture);
      expectNoBoundaryViolation(r);
    });
  });
});

describe("arbitrary color/type className bans (cinatra#803)", () => {
  // Temp copies land in real zone paths (see copyFixtureTo); every path is
  // tracked here and removed in afterAll.
  const tempFiles: string[] = [];
  const EXT_FIXTURE_ROOT = path.join(
    REPO_ROOT,
    "extensions/__eslint-boundary-fixtures__",
  );

  const l1Forbidden = "src/components/__eslint-boundary-type-ban.fixture.tsx";
  const l1LengthBypass =
    "src/components/__eslint-boundary-length-bypass.fixture.tsx";
  const l1BypassForms =
    "src/components/__eslint-boundary-bypass-forms.fixture.tsx";
  const l1NonJsx = "src/lib/__eslint-boundary-type-ban.fixture.ts";
  const l1Allowed = "src/components/__eslint-boundary-type-allowed.fixture.tsx";
  const sdkUiCarveOut =
    "packages/sdk-ui/src/__eslint-boundary-type-carveout.fixture.tsx";
  const extensionCarveOut =
    "extensions/__eslint-boundary-fixtures__/src/type-carveout.fixture.tsx";

  beforeAll(() => {
    tempFiles.push(
      copyFixtureTo("forbidden-arbitrary-type-values.fixture.tsx", l1Forbidden),
      copyFixtureTo("forbidden-text-length-bypass.fixture.tsx", l1LengthBypass),
      copyFixtureTo(
        "forbidden-type-ban-bypass-forms.fixture.tsx",
        l1BypassForms,
      ),
      copyFixtureTo("forbidden-type-values-nonjsx.fixture.ts", l1NonJsx),
      copyFixtureTo("allowed-type-tokens.fixture.tsx", l1Allowed),
      copyFixtureTo(
        "forbidden-arbitrary-type-values.fixture.tsx",
        sdkUiCarveOut,
      ),
      copyFixtureTo(
        "forbidden-arbitrary-type-values.fixture.tsx",
        extensionCarveOut,
      ),
    );
  });

  afterAll(() => {
    for (const f of tempFiles) {
      if (fs.existsSync(f)) fs.rmSync(f);
    }
    if (fs.existsSync(EXT_FIXTURE_ROOT)) {
      fs.rmSync(EXT_FIXTURE_ROOT, { recursive: true });
    }
  });

  it("flags arbitrary color values in the app zone", () => {
    const r = lintFile(path.join(REPO_ROOT, l1Forbidden));
    expectTypeBan(r, "Arbitrary color value");
  });

  it("flags manual dark: color overrides, including variant chains", () => {
    const r = lintFile(path.join(REPO_ROOT, l1Forbidden));
    const darkBans = typeBanMessages(r).filter((m) =>
      m.message.includes("Manual dark: color override"),
    );
    // `dark:text-red-500` and `dark:focus-visible:ring-red-500` both fire.
    expect(darkBans.length).toBeGreaterThanOrEqual(2);
  });

  it("flags arbitrary text-[…] sizes and tracking-[…] letter-spacing", () => {
    const r = lintFile(path.join(REPO_ROOT, l1Forbidden));
    expectTypeBan(r, "Arbitrary text-[…] font size");
    expectTypeBan(r, "Arbitrary tracking-[…] letter-spacing");
  });

  it("flags text-[length:<value>] — the length: prefix is not a bypass", () => {
    const r = lintFile(path.join(REPO_ROOT, l1LengthBypass));
    expectTypeBan(r, "Arbitrary text-[…] font size");
  });

  it("flags color: type-hint arbitrary colors — bg-[color:…] is not a bypass", () => {
    const r = lintFile(path.join(REPO_ROOT, l1BypassForms));
    const colorBans = typeBanMessages(r).filter((m) =>
      m.message.includes("Arbitrary color value"),
    );
    // `bg-[color:#ff0000]`, `border-[color:rgb(255,0,0)]`, and the
    // hint-with-var form `ring-[color:var(--brand)]` all fire.
    expect(colorBans.length).toBeGreaterThanOrEqual(3);
  });

  it("flags dark: overrides behind variant chains — dark:hover:focus:/dark:data-[…]: are not bypasses", () => {
    const r = lintFile(path.join(REPO_ROOT, l1BypassForms));
    const darkBans = typeBanMessages(r).filter((m) =>
      m.message.includes("Manual dark: color override"),
    );
    expect(darkBans.length).toBeGreaterThanOrEqual(2);
  });

  it("flags per-side/axis border colors — border-l-[…] / border-x-[…] are not a bypass", () => {
    const r = lintFile(path.join(REPO_ROOT, l1BypassForms));
    const colorBans = typeBanMessages(r).filter((m) =>
      m.message.includes("Arbitrary color value"),
    );
    // The 3 color: hints + border-l-[#ff0000] + border-x-[rgb(0,0,0)] all fire.
    expect(colorBans.length).toBeGreaterThanOrEqual(5);
  });

  it("flags dark: named-color overrides on caret/from/via/to (the color-utility set includes them)", () => {
    const r = lintFile(path.join(REPO_ROOT, l1BypassForms));
    // dark:from-red-500, dark:to-slate-900, dark:via-blue-500, dark:caret-red-500,
    // on top of the two variant-chain overrides above.
    const darkBans = typeBanMessages(r).filter((m) =>
      m.message.includes("Manual dark: color override"),
    );
    expect(darkBans.length).toBeGreaterThanOrEqual(6);
  });

  it("flags dark: slash group/peer variant chains — the / in the variant segment is not a bypass", () => {
    const r = lintFile(path.join(REPO_ROOT, l1BypassForms));
    // dark:group-hover/item:text-red-500 + dark:peer-checked/opt:bg-blue-500.
    const darkBans = typeBanMessages(r).filter((m) =>
      m.message.includes("Manual dark: color override"),
    );
    expect(darkBans.length).toBeGreaterThanOrEqual(8);
  });

  it("flags negative arbitrary tracking — -tracking-[…] is not a bypass", () => {
    const r = lintFile(path.join(REPO_ROOT, l1BypassForms));
    expectTypeBan(r, "Arbitrary tracking-[…] letter-spacing");
  });

  it("flags template-literal class strings — backticks are not a bypass", () => {
    const r = lintFile(path.join(REPO_ROOT, l1BypassForms));
    expectTypeBan(r, "Arbitrary text-[…] font size");
  });

  it("flags .ts template-literal HTML builders (non-JSX layer coverage)", () => {
    const r = lintFile(path.join(REPO_ROOT, l1NonJsx));
    expectTypeBan(r, "Arbitrary tracking-[…] letter-spacing");
  });

  it("allows named tokens, text-[length:inherit], and non-color dark: variants", () => {
    const r = lintFile(path.join(REPO_ROOT, l1Allowed));
    expectNoTypeBans(r);
  });

  it("carves out packages/sdk-ui (the tokens' raw values live there)", () => {
    const r = lintFile(path.join(REPO_ROOT, sdkUiCarveOut));
    expectNoTypeBans(r);
  });

  it("carves out extensions/** internals (gated on sdk-ui adoption, not the type ramp)", () => {
    const r = lintFile(path.join(REPO_ROOT, extensionCarveOut));
    expectNoTypeBans(r);
  });

  it("keeps migration-allowlisted files exempt (shrink-only, cinatra#886)", () => {
    // scope-badge.tsx carries a pre-existing tracking-[0.15em]; the
    // TYPE_ARBITRARY_MIGRATION_ALLOWLIST layer keeps it lint-green until
    // the cinatra#886 migration shrinks the list.
    const r = lintFile(path.join(REPO_ROOT, "src/components/scope-badge.tsx"));
    expectNoTypeBans(r);
  });

  it("keeps the allowlisted .ts HTML builder exempt (markdown-render.ts)", () => {
    const r = lintFile(
      path.join(REPO_ROOT, "packages/chat/src/markdown-render.ts"),
    );
    expectNoTypeBans(r);
  });

  it("carves out eslint.config.mjs itself (its messages spell the banned shapes)", () => {
    const r = lintFile(path.join(REPO_ROOT, "eslint.config.mjs"));
    expectNoTypeBans(r);
  });
});

describe("first-party extension import boundary (cinatra#803)", () => {
  const EXT_FIXTURE_ROOT = path.join(
    REPO_ROOT,
    "extensions/__eslint-boundary-fixtures__",
  );
  const extSrc =
    "extensions/__eslint-boundary-fixtures__/src/app-alias.fixture.tsx";
  const extVendoredUi =
    "extensions/__eslint-boundary-fixtures__/components/ui/app-alias.fixture.tsx";
  const extVendoredUiMjs =
    "extensions/__eslint-boundary-fixtures__/components/ui/app-alias.fixture.mjs";

  beforeAll(() => {
    copyFixtureTo("forbidden-extension-app-alias.fixture.tsx", extSrc);
    copyFixtureTo("forbidden-extension-app-alias.fixture.tsx", extVendoredUi);
    copyFixtureTo("forbidden-extension-app-alias.fixture.mjs", extVendoredUiMjs);
  });

  afterAll(() => {
    if (fs.existsSync(EXT_FIXTURE_ROOT)) {
      fs.rmSync(EXT_FIXTURE_ROOT, { recursive: true });
    }
  });

  it("blocks @/* app-alias imports inside extensions/", () => {
    const r = lintFile(path.join(REPO_ROOT, extSrc));
    expectViolation(r, "app-private modules");
  });

  it("keeps the restated Radix ban firing inside extensions/ (last-match-wins)", () => {
    const r = lintFile(path.join(REPO_ROOT, extSrc));
    expectViolation(r, "Radix belongs inside the vendored shadcn primitives");
  });

  it("keeps the Radix allowance in extension vendored-ui dirs while still banning @/*", () => {
    const r = lintFile(path.join(REPO_ROOT, extVendoredUi));
    expectViolation(r, "app-private modules");
    const radix = r[0].messages.filter(
      (m) =>
        m.ruleId === "no-restricted-imports" &&
        m.message.includes("Radix belongs"),
    );
    expect(
      radix,
      `Radix must stay allowed in extension vendored-ui dirs, got: ${JSON.stringify(radix, null, 2)}`,
    ).toEqual([]);
  });

  it("bans @/* in vendored-ui .mjs files too (full JS-family restatement)", () => {
    const r = lintFile(path.join(REPO_ROOT, extVendoredUiMjs));
    expectViolation(r, "app-private modules");
  });
});

describe("a dialog is the shared one, and it stays in its place (cinatra#9242)", () => {
  // The ESLint Node API lints a text AS a file of the tree, so no file is
  // written; `allowInlineConfig: false` mirrors the gate's --no-inline-config.
  const eslint = new ESLint({ cwd: REPO_ROOT, allowInlineConfig: false });

  const BASE_UI = "Base UI belongs inside";
  const HAND_MADE = "Hand-made dialog";
  const OWN_GROUND = "Own fixed ground";
  const MOVED = "moved by hand";

  const APP = "src/components/__dialog-rules.fixture.tsx";
  const CENTRED_PARTS = [
    "Dialog",
    "DialogContent",
    "AlertDialog",
    "AlertDialogContent",
    "AppDialog",
    "CommandDialog",
    "ConnectorSettingsDialog",
  ];
  const EDGE_PARTS = [
    "DialogOverlay",
    "AlertDialogOverlay",
    "Sheet",
    "SheetContent",
    "SheetOverlay",
  ];

  const component = (markup: string) =>
    `export const Fixture = () => (${markup});\n`;

  /** The dialog rules that fire on `code`, read as the file `file`. */
  async function fired(code: string, file: string): Promise<string[]> {
    const [result] = await eslint.lintText(code, {
      filePath: path.join(REPO_ROOT, file),
      warnIgnored: true,
    });
    // An ignored file or a parse error would pass every accepted row.
    expect(result, file).toBeDefined();
    expect(
      result.messages.filter((m) => m.fatal || m.ruleId === null),
      `${file}: ${code}`,
    ).toEqual([]);
    return [BASE_UI, HAND_MADE, OWN_GROUND, MOVED].filter((rule) =>
      result.messages.some((m) => m.message.includes(rule)),
    );
  }

  /** Row by row, what fires: one diff names every wrong row of a table. */
  async function verdicts(rows: string[], file = APP, wrap = component) {
    const out: Record<string, string[]> = {};
    for (const row of rows) out[row] = await fired(wrap(row), file);
    return out;
  }
  const each = (rows: string[], rules: string[]) =>
    Object.fromEntries(rows.map((row) => [row, rules]));

  it("refuses @base-ui/react outside the vendored primitives, static and dynamic", async () => {
    const imports = [
      `import { Dialog } from "@base-ui/react/dialog";`,
      `import { AlertDialog } from "@base-ui/react";`,
    ];
    const loads = [
      `export const load = () => import("@base-ui/react/dialog");`,
      `export const dialog = require("@base-ui/react/alert-dialog");`,
    ];
    const asWritten = (code: string) => `${code}\n`;

    expect(await verdicts(imports, APP, asWritten)).toEqual(each(imports, [BASE_UI]));
    expect(await verdicts(loads, "src/lib/__dialog-rules.fixture.ts", asWritten)).toEqual(
      each(loads, [BASE_UI]),
    );
    expect(
      await verdicts(imports, "extensions/__eslint-boundary-fixtures__/src/x.tsx", asWritten),
    ).toEqual(each(imports, [BASE_UI]));
    expect(await verdicts(imports, "src/components/ui/__dialog-rules.fixture.tsx", asWritten)).toEqual(
      each(imports, []),
    );
    const shared = [`import { Dialog } from "@/components/ui/dialog";`];
    expect(await verdicts(shared, APP, asWritten)).toEqual(each(shared, []));
  });

  it("refuses a hand-made dialog and accepts the shared one and every other role", async () => {
    const refused = [
      `<dialog open />`,
      `<div role="dialog" />`,
      `<section role="alertdialog" aria-modal="true" />`,
      `<div role={"dialog"} />`,
      "<div role={`alertdialog`} />",
      `<div role={open ? "dialog" : undefined} />`,
      `<div role={"dialog " + fallback} />`,
      `<Card role="dialog" />`,
    ];
    const accepted = [
      `<Dialog><DialogContent>Body</DialogContent></Dialog>`,
      `<AlertDialog><AlertDialogContent /></AlertDialog>`,
      `<div role="alert" />`,
      `<div role="menu" />`,
      `<div data-role="dialog" />`,
      `<button aria-haspopup="dialog" />`,
      `<div role={kind === "dialog" ? "menu" : "listbox"} />`,
      `<div data-query='[role="dialog"]' />`,
    ];

    expect(await verdicts(refused)).toEqual(each(refused, [HAND_MADE]));
    expect(await verdicts(accepted)).toEqual(each(accepted, []));
  });

  it("refuses an own fixed ground over the full height and accepts what is no ground", async () => {
    const refused = [
      `<div className="fixed inset-0 z-50 bg-black/50" />`,
      `<div className="inset-0 z-[145] fixed" />`,
      `<div className="fixed inset-y-0 inset-x-0" />`,
      `<div className="fixed top-0 right-0 bottom-0 left-0" />`,
      `<div className="fixed top-0 left-0 h-screen w-screen" />`,
      `<div className="fixed top-0 left-0 h-dvh w-full" />`,
      `<div className="fixed size-full" />`,
      `<div className="max-md:fixed max-md:inset-0" />`,
      `<div className="!fixed !inset-0" />`,
      `<div className="fixed! inset-0!" />`,
      `<div className={cn("fixed z-50", "inset-0", className)} />`,
      `<div className={cn("relative", open && "fixed inset-0")} />`,
      "<div className={`fixed inset-0 ${tone}`} />",
      `<div style={{ position: "fixed", inset: 0 }} />`,
      `<div style={{ position: "fixed", top: 0, right: 0, bottom: 0, left: "0px" }} />`,
      `<div style={{ position: "fixed", top: 0, left: 0, width: "100vw", height: "100vh" }} />`,
    ];
    const accepted = [
      `<div className="absolute inset-0" />`,
      `<div className="fixed right-4 bottom-4" />`,
      `<div className="fixed inset-x-0 top-0 h-16 w-full" />`,
      `<div className="fixed inset-y-0 left-0 w-64" />`,
      `<div className="relative h-screen w-full" />`,
      `<div className="fixed right-0 bottom-0 before:absolute before:inset-0" />`,
      `<div style={{ position: "absolute", inset: 0 }} />`,
      `<div style={{ position: "fixed", bottom: 16, right: 16 }} />`,
      `<p>The header is fixed, the ground is inset-0.</p>`,
    ];
    const constant = [`const scrim = "fixed inset-0 bg-black/50";`];

    expect(await verdicts(refused)).toEqual(each(refused, [OWN_GROUND]));
    expect(
      await verdicts(constant, APP, (code) => `${code}\nexport const Fixture = () => <div className={scrim} />;\n`),
    ).toEqual(each(constant, [OWN_GROUND]));
    expect(await verdicts(accepted)).toEqual(each(accepted, []));
  });

  it("refuses a place class on each shared part and accepts its usual classes", async () => {
    const parts = [...CENTRED_PARTS, ...EDGE_PARTS];
    const moved = parts.map((part) => `<${part} className="top-20" />`);
    const usual = parts.map(
      (part) =>
        `<${part} className="flex w-full max-w-lg flex-col gap-0 overflow-y-auto rounded-[8px]! p-0 sm:max-w-2xl max-h-[calc(100%-var(--app-header-edge,0px)-2rem)]" />`,
    );
    usual.push(`<AppDialog maxWidth="max-w-5xl" />`);

    expect(await verdicts(moved)).toEqual(each(moved, [MOVED]));
    expect(await verdicts(usual)).toEqual(each(usual, []));
  });

  it("refuses every way a class moves a shared dialog and accepts what moves nothing", async () => {
    const refused = [
      "left-4",
      "right-0",
      "bottom-0",
      "inset-x-0",
      "inset-0",
      "start-2",
      "end-0",
      "top-[10vh]",
      "top-(--app-header-edge)",
      "top-[calc(var(--app-header-edge,0px)+1rem)]",
      "translate-x-0",
      "translate-y-0",
      "-translate-y-1/3",
      "translate-none",
      "sm:top-8",
      "data-[state=open]:left-0",
      "max-md:bottom-0",
      "!top-0",
      "top-0!",
      "-top-4",
      "absolute",
      "relative",
      "sticky",
      "mt-10",
      "ml-(--sidebar-width)",
      "-mt-4",
      "[top:0]",
      "[transform:translateY(0)]",
    ].map((classes) => `<DialogContent className="${classes}" />`);
    refused.push(
      `<DialogContent className={cn("p-0", wide && "left-0")} />`,
      `<DialogContent className={"top-0 " + tone} />`,
      `<DialogContent className={cn({ "top-0": pinned })} />`,
      "<DialogContent className={`top-0 ${tone}`} />",
      `<AppDialog maxWidth="max-w-lg top-0" />`,
    );
    const accepted = [
      "[&>button]:absolute [&>button]:top-2",
      "*:relative **:static before:absolute after:inset-0",
      "inset-shadow-sm inset-ring-1 inset-ring-foreground/5",
      "m-0 mx-auto my-auto",
      "items-start justify-end text-left origin-top",
    ].map((classes) => `<DialogContent className="${classes}" />`);
    accepted.push(
      `<DialogContent><div className="absolute top-2 right-2" /></DialogContent>`,
      `<DialogHeader className="sticky top-0" />`,
      `<DialogContent className={cn(side === "relative" && "p-0")} />`,
    );

    expect(await verdicts(refused)).toEqual(each(refused, [MOVED]));
    expect(await verdicts(accepted)).toEqual(each(accepted, []));
  });

  it("lets a dialog keep the classes that keep it in the middle, and no ground or side panel", async () => {
    const pairs = [
      "top-1/2 -translate-y-1/2",
      "left-1/2 -translate-x-1/2",
      "top-[50%] left-[50%] translate-x-[-50%] translate-y-[-50%]",
      "top-1/2 -translate-y-1/2 rounded-[8px]! max-w-xl gap-0",
    ];
    const centred = CENTRED_PARTS.flatMap((part) =>
      pairs.map((classes) => `<${part} className="${classes}" />`),
    );
    const moved = EDGE_PARTS.map((part) => `<${part} className="top-1/2 -translate-y-1/2" />`);
    moved.push(
      `<DialogContent className="top-1/2 translate-y-0" />`,
      `<DialogContent className="translate-y-1/2" />`,
      `<DialogContent className="top-1/3" />`,
    );

    expect(await verdicts(centred)).toEqual(each(centred, []));
    expect(await verdicts(moved)).toEqual(each(moved, [MOVED]));
  });

  it("refuses a style that places a shared part and accepts a style that sizes it", async () => {
    const refused = [
      `{ top: 0 }`,
      `{ "left": 0 }`,
      `{ right: "1rem" }`,
      `{ inset: 0 }`,
      `{ insetInlineStart: 0 }`,
      `{ position: "relative" }`,
      `{ transform: "none" }`,
      `{ translate: "0 0" }`,
      `{ marginTop: 80 }`,
      `{ margin: "4rem 0 0" }`,
      `{ ...(pinned ? { top: 0 } : {}) }`,
    ].map((style) => `<DialogContent style={${style}} />`);
    refused.push(`<SheetContent style={{ top: 0 }} />`);
    const accepted = [
      `{ maxHeight: "80vh", width: 640 }`,
      `{ margin: 0 }`,
      `{ "--panel-width": "40rem" }`,
      `{ zIndex: 60, transformOrigin: "top" }`,
    ].map((style) => `<DialogContent style={${style}} />`);
    accepted.push(`<DialogContent><div style={{ top: 0 }} /></DialogContent>`);

    expect(await verdicts(refused)).toEqual(each(refused, [MOVED]));
    expect(await verdicts(accepted)).toEqual(each(accepted, []));
  });

  it("applies in every product zone and leaves the vendored primitives out", async () => {
    const markup = `<div role="dialog" />`;
    const zones = [
      APP,
      "src/components/__dialog-rules.fixture.jsx",
      "packages/sdk-ui/src/__dialog-rules.fixture.tsx",
      "packages/sdk-dashboard/src/components/__dialog-rules.fixture.tsx",
      "packages/sdk-dashboard/src/adapters/drizzle-cube/__dialog-rules.fixture.tsx",
      "packages/dashboards/src/components/__dialog-rules.fixture.tsx",
      "packages/dashboards/src/components/dc-modal-a11y-scope.tsx",
      "packages/extensions/src/screens/__dialog-rules.fixture.tsx",
      "extensions/__eslint-boundary-fixtures__/src/x.tsx",
    ];
    const primitives = [
      "src/components/ui/__dialog-rules.fixture.tsx",
      "packages/sdk-ui/src/ui/__dialog-rules.fixture.tsx",
    ];
    for (const file of zones) {
      expect(await fired(component(markup), file), file).toEqual([HAND_MADE]);
    }
    for (const file of primitives) {
      expect(await fired(component(markup), file), file).toEqual([]);
    }
  });

  it("leaves test files out: a stand-in in a test draws nothing for a person", async () => {
    const standIn = [
      `vi.mock("@/components/ui/dialog", () => ({`,
      `  DialogContent: ({ children }: { children?: unknown }) => <div role="dialog">{children}</div>,`,
      `}));`,
      ``,
    ].join("\n");
    const testFiles = [
      "packages/extensions/src/screens/__tests__/x.test.tsx",
      "src/components/__tests__/stand-in.tsx",
      "src/components/x.test.tsx",
      "packages/sdk-ui/src/__tests__/x.test.tsx",
      "packages/sdk-dashboard/src/__tests__/x.tsx",
      "packages/dashboards/src/components/__tests__/x.tsx",
      "packages/dashboards/src/components/x.test.tsx",
      "packages/dashboards/src/components/x.test.jsx",
      "extensions/__eslint-boundary-fixtures__/src/__tests__/x.test.tsx",
    ];
    // The same lines in a product file are refused.
    expect(await fired(standIn, APP)).toEqual([HAND_MADE]);
    const asJs = standIn.replace("{ children }: { children?: unknown }", "{ children }");
    for (const file of testFiles) {
      const code = file.endsWith(".jsx") ? asJs : standIn;
      expect(await fired(code, file), file).toEqual([]);
    }
    // The rules a test file had before stay.
    const [result] = await eslint.lintText(component(`<button />`), {
      filePath: path.join(REPO_ROOT, testFiles[0]),
    });
    expect(result.messages.map((m) => m.message).join()).toContain("Raw <button>");
  });

  it("keeps every other rule for the two named files and passes the shared parts as they are", async () => {
    const appDialog = "packages/sdk-ui/src/app-dialog.tsx";
    const detail = "packages/extensions/src/screens/marketplace-detail-modal.tsx";
    const ground = `<div className="fixed inset-0 z-[145] bg-black/50" />`;
    const handMade = `<div role="dialog" />`;
    const placed = `<DialogContent className="top-0 translate-y-0" />`;

    expect(await verdicts([ground, handMade, placed], appDialog)).toEqual({
      [ground]: [],
      [handMade]: [HAND_MADE],
      [placed]: [MOVED],
    });
    expect(await verdicts([ground, handMade, placed], detail)).toEqual({
      [ground]: [OWN_GROUND],
      [handMade]: [HAND_MADE],
      [placed]: [],
    });

    const asTheyAre = [
      "src/components/ui/dialog.tsx",
      "src/components/ui/alert-dialog.tsx",
      "src/components/ui/sheet.tsx",
      "src/components/ui/command.tsx",
      "packages/sdk-ui/src/ui/dialog.tsx",
      "packages/sdk-ui/src/ui/alert-dialog.tsx",
      "packages/sdk-ui/src/ui/command.tsx",
      "packages/sdk-ui/src/connector-settings-dialog.tsx",
      "src/components/artifacts/library-upload.tsx",
      appDialog,
      detail,
    ];
    for (const file of asTheyAre) {
      const code = fs.readFileSync(path.join(REPO_ROOT, file), "utf-8");
      expect(await fired(code, file), file).toEqual([]);
    }
  });
});
