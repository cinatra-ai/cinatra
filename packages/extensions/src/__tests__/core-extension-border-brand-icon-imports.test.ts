// cinatra#4517: core imports no vendor mark from a brand icon package. The border check
// (scripts/ci/core-extension-border-gate.mjs, rule `brand-icon-import-in-core`) reads the imports of
// core product code; docs/internals/contracts/core-extension-border.md states what it reads. Every
// case first asserts that the rule exists, so on a tree without it a case fails by assertion.

import { beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type Finding = { rule: string; file: string; line: number; detail: string; message: string };
type Entry = { rule: string; key: string; reason: string };
type Gate = {
  KNOWN_RULES: Set<string>;
  FLOOR_FILE: string;
  PRODUCT_ROOTS: string[];
  scanBrandIconImports: (input: { file: string; text: string }) => Finding[];
  walkProductFiles: (dir: string, acc: string[], repoRoot: string) => string[];
  scanRepository: (input: Record<string, unknown>) => { findings: Finding[]; violations: Finding[]; stale: string[] };
  staleVerdict: (stale: string[]) => { ok: boolean };
  checkFloorAgainstBase: (input: { repoRoot: string; env: Record<string, string> }) => { ok: boolean; growth: string[] };
};
type Packages = { fontAwesomeBrands: (names: string[], entry: string, otherNames: string[]) => Set<string> };
type FloorFixture = {
  makeFloorRepo: (input: { base: Record<string, unknown>; head: Record<string, unknown> }) => { root: string; cleanup: () => void };
  PULL_REQUEST_RUN: Record<string, string>;
};

const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
const load = (...parts: string[]) => import(pathToFileURL(path.join(REPO_ROOT, "scripts", ...parts)).href);
const gate = (await load("ci", "core-extension-border-gate.mjs")) as unknown as Gate;
const floor = (await load("audit", "__tests__", "floor-base-fixture.mjs")) as unknown as FloorFixture;

const RULE = "brand-icon-import-in-core";
const SI = "@icons-pack/react-simple-icons";
const REASON = "a vendor mark recorded in a fixture ledger";
const CHAT = "packages/chat/src/chat-messages-view.tsx";

const details = (text: string, file = "src/components/tile.tsx") =>
  gate.scanBrandIconImports({ file, text }).map((f) => `${f.line} ${f.detail}`);
const recorded = (): string[] =>
  (JSON.parse(readFileSync(path.join(REPO_ROOT, gate.FLOOR_FILE), "utf8")).entries as Entry[])
    .filter((e) => e.rule === RULE)
    .map((e) => e.key);

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), "the gate has the rule brand-icon-import-in-core").toBe(true);
});

describe("core/extension border — a brand icon package imported in core", () => {
  it("reads every import form", () => {
    expect(
      details(
        [
          `import SiGithub from "${SI}/icons/SiGithub.mjs";`,
          `import { SiGmail, SiPlane as Plane } from "${SI}";`,
          `export { default as Mark } from "${SI}/icons/SiYoutube.mjs";`,
          `export { SiDrupal } from "react-icons/si";`,
          `export * from "react-icons/si";`,
          `import * as marks from "simple-icons";`,
          `const a = await import("${SI}/icons/SiGoogle.mjs");`,
          "const b = await import(`react-icons/si`);",
          `const c = require("simple-icons/icons/slack.svg");`,
          `const d = require("${SI}");`,
          `import e = require("react-icons/si");`,
        ].join("\n"),
        "src/components/marks.ts",
      ),
    ).toEqual([
      `1 SiGithub (${SI})`,
      `2 SiGmail (${SI})`,
      `2 SiPlane (${SI})`,
      `3 SiYoutube (${SI})`,
      "4 SiDrupal (react-icons/si)",
      "5 whole set (react-icons/si)",
      "6 whole set (simple-icons)",
      `7 SiGoogle (${SI})`,
      "8 whole set (react-icons/si) (occurrence 2)",
      "9 slack (simple-icons)",
      `10 whole set (${SI})`,
      "11 whole set (react-icons/si) (occurrence 3)",
    ]);
  });

  it("reads empty braces, which load the module, as the whole set, and passes the type-only forms", () => {
    const text = ['import {} from "react-icons/fa6";', 'export {} from "react-icons/si";', `import {} from "${SI}/icons/SiGithub.mjs";`].join("\n");
    const found = ["1 whole set (react-icons/fa6)", "2 whole set (react-icons/si)", `3 SiGithub (${SI})`];
    expect(details(text)).toEqual(found);
    expect(details(text, "src/lib/marks.mjs")).toEqual(found);
    expect(details('import type {} from "react-icons/fa6";\nexport type {} from "react-icons/si";\nexport {};')).toEqual([]);
  });

  it("tells a Font Awesome brand from a generic icon", () => {
    expect(details('import { FaArrowRight, FaLinkedin, FaRegUser, FaXRay } from "react-icons/fa6";')).toEqual(["1 FaLinkedin (react-icons/fa6)"]);
    expect(details('import { FaUser, FaAws, Fa500Px, FaYinYang } from "react-icons/fa";')).toEqual([
      "1 FaAws (react-icons/fa)",
      "1 Fa500Px (react-icons/fa)",
    ]);
    // The whole set brings its brands along; the message names the form that passes.
    const [whole] = gate.scanBrandIconImports({ file: "src/a.tsx", text: 'import * as Fa from "react-icons/fa6";' });
    expect(whole?.detail).toBe("whole set (react-icons/fa6)");
    expect(whole?.message).toContain("static import by name");
  });

  // One line per entry, so each finding's line number names its entry.
  const imports = (lines: [string, string][]) => lines.map(([entry, names]) => `import { ${names} } from "react-icons/${entry}";`).join("\n");

  it("tells a vendor mark from a generic icon in the other entries of react-icons", () => {
    expect(
      details(
        imports([
          ["fc", "FcGoogle, FcSettings"],
          ["bs", "BsGithub, BsClaude, BsAnthropic, BsGearFill, BsZoomIn"],
          ["ri", "RiOpenaiFill, RiClaudeLine, RiSettingsFill, RiH3"],
          ["ai", "AiOutlineOpenAI, AiOutlineArrowRight"],
          ["md", "MdFacebook, MdTask, MdGroup, MdBento, MdSocialDistance"],
          ["go", "GoDependabot, GoZap"],
          ["vsc", "VscGithubAlt, VscJson"],
        ]),
      ),
    ).toEqual([
      "1 FcGoogle (react-icons/fc)",
      "2 BsGithub (react-icons/bs)",
      "2 BsClaude (react-icons/bs)",
      "2 BsAnthropic (react-icons/bs)",
      "3 RiOpenaiFill (react-icons/ri)",
      "3 RiClaudeLine (react-icons/ri)",
      "4 AiOutlineOpenAI (react-icons/ai)",
      "5 MdFacebook (react-icons/md)",
      "6 GoDependabot (react-icons/go)",
      "7 VscGithubAlt (react-icons/vsc)",
    ]);
  });

  it("judges a name of style words alone by its first word", () => {
    expect(
      details(
        imports([
          ["ri", "RiLineFill, RiLineLine, RiBold"],
          ["bs", "BsLine, BsAlt, BsFillSquareFill"],
          ["lia", "LiaLine, LiaFillSolid"],
          ["ai", "AiOutlineLine, AiOutlineBold"],
          ["md", "MdOutlineCircle"],
          ["tb", "TbLine"],
        ]),
      ),
    ).toEqual(["1 RiLineFill (react-icons/ri)", "1 RiLineLine (react-icons/ri)", "2 BsLine (react-icons/bs)", "3 LiaLine (react-icons/lia)"]);
  });

  // A general drawing set that labels no brand: a name the package draws a thing by is that thing,
  // also where it is a brand's name too (`BsApple`, a stated limit). A logo set keeps it a mark.
  it("passes a fruit, a window and other things in the general drawing sets and refuses the marks beside them", () => {
    expect(
      details(
        imports([
          ["lu", "LuApple, LuAppWindow, LuUsb, LuGithub, LuSlack"],
          ["tb", "TbApple, TbWindow, TbAppWindow, TbBrandApple, TbBrandAmazon"],
          ["pi", "PiUsb, PiAppWindow, PiOrange, PiAppleLogo, PiAmazonLogo, PiWindowsLogo"],
          ["io5", "IoAperture, IoBrowsers, IoNutrition, IoLogoApple, IoLogoAmazon"],
          ["md", "MdWindow, MdUsb, MdAndroid, MdFacebook"],
          ["bs", "BsApple, BsWindow, BsSteam, BsAmazon, BsWindows"],
          ["ri", "RiWindowLine, RiAppleFill, RiAmazonFill, RiWindowsFill"],
          ["di", "DiApple, DiAndroid"],
        ]),
      ),
    ).toEqual([
      "1 LuGithub (react-icons/lu)",
      "1 LuSlack (react-icons/lu)",
      "2 TbBrandApple (react-icons/tb)",
      "2 TbBrandAmazon (react-icons/tb)",
      "3 PiAppleLogo (react-icons/pi)",
      "3 PiAmazonLogo (react-icons/pi)",
      "3 PiWindowsLogo (react-icons/pi)",
      "4 IoLogoApple (react-icons/io5)",
      "4 IoLogoAmazon (react-icons/io5)",
      "5 MdFacebook (react-icons/md)",
      "6 BsAmazon (react-icons/bs)",
      "6 BsWindows (react-icons/bs)",
      "7 RiAmazonFill (react-icons/ri)",
      "7 RiWindowsFill (react-icons/ri)",
      "8 DiApple (react-icons/di)",
      "8 DiAndroid (react-icons/di)",
    ]);
  });

  it("reads an unlabelled icon as a drawing in an entry that labels its marks", () => {
    expect(
      details(
        imports([
          ["tb", "TbBrandApple, TbApple, TbBrandOffice, TbJson, TbZoom"],
          ["bi", "BiLogoSlack, BiWindows, BiUser"],
          ["io5", "IoLogoGithub, IoLogoEuro, IoShareSocial"],
          ["pi", "PiOpenAiLogo, PiYarn"],
          ["sl", "SlSocialGoogle"],
          ["ti", "TiVendorMicrosoft"],
        ]),
      ),
    ).toEqual([
      "1 TbBrandApple (react-icons/tb)",
      "1 TbBrandOffice (react-icons/tb)",
      "2 BiLogoSlack (react-icons/bi)",
      "3 IoLogoGithub (react-icons/io5)",
      "4 PiOpenAiLogo (react-icons/pi)",
      "5 SlSocialGoogle (react-icons/sl)",
      "6 TiVendorMicrosoft (react-icons/ti)",
    ]);
  });

  it("passes the entries that only draw things and the shared code, and reads a namespace import of another entry", () => {
    const drawing = imports([
      ["gi", "GiSteam, GiFedora"],
      ["hi", "HiUser"],
      ["hi2", "HiOutlineUser"],
      ["wi", "WiRain"],
      ["lib", "IconContext"],
    ]);
    expect(details(`${drawing}\nimport * as Hi from "react-icons/hi2";`)).toEqual([]);
    expect(details('import * as Bs from "react-icons/bs";')).toEqual(["1 whole set (react-icons/bs)"]);
  });

  it("passes generic icon packages, type-only imports and comments", () => {
    expect(
      details(
        [
          'import { ArrowRight } from "lucide-react";',
          'import { IconContext } from "react-icons";',
          'import { FiArrowRight } from "react-icons/fi";',
          'import { SiThing } from "./simple-icons";',
          `import type { IconType } from "${SI}";`,
          `import { type SiGithub } from "${SI}";`,
          `export type { SiGmail } from "react-icons/si";`,
          'type Marks = typeof import("simple-icons");',
          `// import SiGithub from "${SI}/icons/SiGithub.mjs";`,
          'const text = "simple-icons";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("does not read declaration files and test helper modules", () => {
    const text = `import SiGithub from "${SI}/icons/SiGithub.mjs";`;
    expect(details(text, "src/types/icons.d.mts")).toEqual([]);
    expect(details(text, "packages/chat/src/testing.ts")).toEqual([]);
  });

  it("fails closed when the installed Font Awesome entry has another order", async () => {
    const { fontAwesomeBrands } = (await load("ci", "lib", "brand-icon-packages.mjs")) as unknown as Packages;
    const brands = ["FaYoutube", "FaWordpress", "FaLinkedin", "FaGithub", "FaAws", "Fa500Px"];
    const solid = ["FaXRay", "FaUser", "FaCircle", "FaArrowRight", "Fa0"];
    const regular = ["FaRegUser", "FaRegCircle"];
    const names = [...brands, ...solid, ...regular];
    expect([...fontAwesomeBrands(names, "x", names)]).toEqual(brands);
    // A brand that is none of the well-known ones and moved behind the block: the other entry has it as a brand.
    expect(() => fontAwesomeBrands([...brands, "FaSlack", ...solid, ...regular], "x", ["FaSlack", ...names])).toThrow(/fails closed/);
    for (const other of [[...solid, ...brands, ...regular], [...names].sort(), brands, []]) {
      expect(() => fontAwesomeBrands(other, "x", [])).toThrow(/fails closed/);
    }
  });
});

describe("core/extension border — the recorded list of brand icon imports", () => {
  it("holds exactly the imports of the product's own tree", () => {
    const found = gate.PRODUCT_ROOTS.flatMap((root) => gate.walkProductFiles(path.join(REPO_ROOT, root), [], REPO_ROOT)).flatMap((abs) =>
      gate.scanBrandIconImports({ file: path.relative(REPO_ROOT, abs).split(path.sep).join("/"), text: readFileSync(abs, "utf8") }),
    );
    expect(found.map((f) => `${f.file}::${f.detail}`).sort()).toEqual(recorded().sort());
  }, 60_000);

  // A made-up tree read by the whole gate, with the two marks of one file recorded.
  const scan = (files: Record<string, string>) => {
    const root = mkdtempSync(path.join(tmpdir(), "brand-icon-import-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: [{ packageName: "@example-org/quill-agent" }] });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put("packages/agents/src/kind-table.ts", 'const RENDERER_KIND_TABLE = { "note-input": { renderer: C } };\n');
      for (const [f, text] of Object.entries(files)) put(f, text);
      const entries = ["SiAnthropic", "SiGooglegemini"].map((n) => ({ rule: RULE, key: `${CHAT}::${n} (${SI})`, reason: REASON }));
      put("ledger.json", JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }));
      const r = gate.scanRepository({
        repoRoot: root,
        baselinePath: path.join(root, "ledger.json"),
        ports: false,
        coreToolRegistrations: [],
        declaredTypeIds: new Map(),
        singleFamilyKinds: new Map(),
      });
      return { violations: r.violations.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`), stale: r.stale };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const mark = (name: string) => `import ${name} from "${SI}/icons/${name}.mjs";\n`;
  const both = mark("SiAnthropic") + mark("SiGooglegemini");

  it("passes the recorded imports, also when they move or come from the package's root", () => {
    expect(scan({ [CHAT]: both })).toEqual({ violations: [], stale: [] });
    expect(scan({ [CHAT]: `\n\nimport { SiGooglegemini, SiAnthropic } from "${SI}";\n` })).toEqual({ violations: [], stale: [] });
  });

  it("refuses an import in another file and another mark in a recorded file", () => {
    expect(scan({ [CHAT]: both, "src/components/tile.tsx": mark("SiAnthropic") }).violations).toEqual([`src/components/tile.tsx::SiAnthropic (${SI})`]);
    expect(scan({ [CHAT]: both + mark("SiMistralai") }).violations).toEqual([`${CHAT}::SiMistralai (${SI})`]);
  });

  it("refuses a mark from a mixed entry and passes a generic icon of the same entry", () => {
    const tile = 'import { BsGearFill, BsSlack } from "react-icons/bs";\n';
    expect(scan({ [CHAT]: both, "src/components/tile.tsx": tile }).violations).toEqual(["src/components/tile.tsx::BsSlack (react-icons/bs)"]);
  });

  it("asks for the shorter list when an import is removed", () => {
    const r = scan({ [CHAT]: mark("SiAnthropic") });
    expect(r).toEqual({ violations: [], stale: [`${RULE}::${CHAT}::SiGooglegemini (${SI})`] });
    expect(gate.staleVerdict(r.stale).ok).toBe(false);
  });

  it("compares the list with the base branch: it may shrink and never grow", () => {
    const e = (name: string) => ({ rule: RULE, key: `${CHAT}::${name} (${SI})`, reason: REASON });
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
    expect(against([e("SiAnthropic")], [e("SiAnthropic"), e("SiMistralai")])).toEqual({
      ok: false,
      growth: [`new entry: ${RULE}::${CHAT}::SiMistralai (${SI})`],
    });
    expect(against([e("SiAnthropic"), e("SiGooglegemini")], [e("SiAnthropic")]).ok).toBe(true);
  });
});
