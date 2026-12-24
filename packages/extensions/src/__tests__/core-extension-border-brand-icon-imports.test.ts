// cinatra#4517: core imports no vendor mark from a brand icon package. The border check
// (scripts/ci/core-extension-border-gate.mjs, rule `brand-icon-import-in-core`) reads the imports of
// core product code; docs/internals/contracts/core-extension-border.md states what it reads. Every
// case first asserts that the rule exists, so on a tree without it a case fails by assertion.

import { beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
type Packages = {
  fontAwesomeBrands: (names: string[], entry: string, otherNames: string[]) => Set<string>;
  installedBrandIcon: (entry: string, name: string) => boolean;
  BRAND_WORDS: Set<string>;
  MARK_NAMES: Set<string>;
  DRAWING_NAMES: Set<string>;
};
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

  // The names a line imports from each entry, as the findings write them.
  const refused = (lines: [string, string][]) =>
    lines.flatMap(([entry, names], i) => names.split(", ").map((n) => `${i + 1} ${n} (react-icons/${entry})`));

  it("refuses a company or product word in every set, also where the word is a thing", () => {
    const marks: [string, string][] = [
      ["bs", "BsTwitter, BsAndroid, BsApple, BsSteam"],
      ["ri", "RiAppleFill, RiEdgeFill, RiSteamFill"],
      ["md", "MdAndroid, MdFacebook"],
      ["ai", "AiFillWindows"],
      ["tb", "TbBrandApple"],
      ["cg", "CgWindows"],
    ];
    expect(details(imports(marks))).toEqual(refused(marks));
    // The names listed as drawings.
    expect(
      details(
        imports([
          ["lu", "LuApple, LuAppWindow"],
          ["tb", "TbApple, TbSteam"],
          ["lia", "LiaAppleAltSolid"],
          ["fa", "FaAppleAlt"],
          ["md", "MdPhoneAndroid, MdDesktopWindows"],
          ["pi", "PiYarn, PiBowlSteam"],
          ["bi", "BiWindows"],
          ["gi", "GiSteam, GiFedora, GiShinyApple"],
        ]),
      ),
    ).toEqual([]);
  });

  it("refuses the marks of companies that no brand set of react-icons spells the same way", () => {
    const marks: [string, string][] = [
      ["ri", "RiGeminiFill, RiWechatFill, RiVisaFill"],
      ["vsc", "VscAzure, VscCopilot"],
      ["go", "GoCopilot"],
      ["bs", "BsBing, BsWikipedia, BsMessenger"],
      ["lia", "LiaAdobe"],
    ];
    expect(details(imports(marks))).toEqual(refused(marks));
  });

  it("reads the label Logo or Brand as a mark, except a listed sign", () => {
    const marks: [string, string][] = [
      ["bi", "BiLogoAdobe, BiLogoBing, BiLogoDevTo"],
      ["io", "IoLogoVue"],
      ["pi", "PiMicrosoftOutlookLogo, PiCodaLogo"],
      ["tb", "TbBrandOffice"],
    ];
    expect(details(imports(marks))).toEqual(refused(marks));
    expect(
      details(
        imports([
          ["io5", "IoLogoEuro, IoLogoUsd, IoLogoYen, IoLogoRss, IoLogoNoSmoking, IoLogoClosedCaptioning"],
          ["fc", "FcDvdLogo, FcCdLogo"],
          ["tb", "TbLogout, TbOffice"],
        ]),
      ),
    ).toEqual([]);
  });

  it("passes the generic voice icons, which hold the name of a company", () => {
    expect(details(imports([["ri", "RiUserVoiceLine, RiUserVoiceFill"], ["bi", "BiUserVoice"]]))).toEqual([]);
  });

  // A mark whose word is an everyday one is listed by its exact name; its neighbours pass.
  it("refuses a listed mark by its exact name and passes the everyday names beside it", () => {
    const marks: [string, string][] = [
      ["ri", "RiLineFill, RiLineLine, RiMetaLine"],
      ["bs", "BsLine, BsSignal, BsGit"],
      ["lia", "LiaLine"],
      ["cg", "CgMonday"],
    ];
    expect(details(imports(marks))).toEqual(refused(marks));
    expect(
      details(
        imports([
          ["ri", "RiBold"],
          ["bs", "BsAlt, BsFillSquareFill, BsReceipt"],
          ["ai", "AiOutlineLine, AiOutlineBold"],
          ["md", "MdOutlineCircle, MdSignalWifi4Bar"],
          ["tb", "TbLine"],
        ]),
      ),
    ).toEqual([]);
  });

  it("refuses in Line Awesome the brands of Font Awesome, which it draws again", () => {
    expect(details(imports([["lia", "LiaGitAlt, LiaBluetooth, LiaUserSolid, LiaFilePowerpoint"]]))).toEqual(refused([["lia", "LiaGitAlt, LiaBluetooth"]]));
  });

  it("passes the entries that only draw things and the shared code, and reads a namespace import of another entry", () => {
    const drawing = imports([
      ["hi", "HiUser"],
      ["hi2", "HiOutlineUser"],
      ["wi", "WiRain"],
      ["lib", "IconContext"],
    ]);
    expect(details(`${drawing}\nimport * as Hi from "react-icons/hi2";`)).toEqual([]);
    expect(details('import * as Bs from "react-icons/bs";')).toEqual(["1 whole set (react-icons/bs)"]);
    expect(details('import * as Gi from "react-icons/gi";')).toEqual(["1 whole set (react-icons/gi)"]);
  });

  it("lists only names react-icons has, and passes whole only entries without a mark", async () => {
    const { installedBrandIcon, BRAND_WORDS, MARK_NAMES, DRAWING_NAMES } = (await load("ci", "lib", "brand-icon-packages.mjs")) as unknown as Packages;
    const root = path.join(REPO_ROOT, "node_modules", "react-icons");
    const names = (entry: string) =>
      [...readFileSync(path.join(root, entry, "index.d.ts"), "utf8").matchAll(/^export declare const (\w+): IconType;/gm)].map((m) => m[1] as string);
    const entries = readdirSync(root).filter((e) => e !== "lib" && existsSync(path.join(root, e, "index.d.ts")));
    const all = new Set(entries.flatMap(names));
    expect([...(MARK_NAMES ?? []), ...(DRAWING_NAMES ?? [])].filter((n) => !all.has(n))).toEqual([]);
    expect([BRAND_WORDS?.size, MARK_NAMES?.size, DRAWING_NAMES?.size].every((n) => (n ?? 0) > 0)).toBe(true);
    for (const entry of ["hi", "hi2", "wi"]) expect(names(entry).filter((n) => installedBrandIcon(`react-icons/${entry}`, n))).toEqual([]);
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
