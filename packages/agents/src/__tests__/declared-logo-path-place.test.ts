// The path in `cinatra.logo` is worked out by one shared function, `placeInFolder` (cinatra#8263), in each place that
// reads it in a package folder: the copy of an agent package, the reader of the picture, the publication and the image seed.
//
// red-first-expect: the path library was given
// red-first-pin: each place gives the answer it always gave
// red-first-pin: the reader of the picture finds a picture whose name starts as a drive of Windows
// red-first-pin: the publication finds a picture whose name starts as a drive of Windows

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What the functions of the path library that apply "." and ".." were given. */
const given = vi.hoisted(() => [] as string[]);
vi.mock("node:path", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:path")>();
  const noted = Object.fromEntries(
    (["join", "normalize", "relative", "resolve"] as const).map((name) => [
      name,
      (...args: string[]) => {
        given.push(...args);
        return (real[name] as (...parts: string[]) => string)(...args);
      },
    ]),
  );
  const posix = { ...real.posix, ...noted };
  return { ...real, ...noted, posix, default: { ...real, ...noted, posix } };
});

/** What the shared function was asked for, and the answer it gives instead of its own. */
const asked = vi.hoisted(() => [] as { folder: string; path: string }[]);
const instead = vi.hoisted(() => ({ answer: null as { inside: boolean; rel: string } | null }));
vi.mock("../../../extensions/check/src/package-files.mjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../extensions/check/src/package-files.mjs")>();
  const placeInFolder: typeof real.placeInFolder = (...args) => {
    asked.push({ folder: args[0], path: args[1] });
    return instead.answer ?? real.placeInFolder(...args);
  };
  return { ...real, placeInFolder };
});

import { buildRequiredOasSeed } from "../../../../scripts/extensions/build-required-oas-seed.mjs";
import { resolveDeclaredLogoInPackage } from "../../../../scripts/extensions/lib/declared-logo.mjs";
import { materializeAgentPackageToDisk } from "../materialize-agent-package";
import { assertDeclaredLogoShips } from "../verdaccio/client";

const LOGO = "assets/logo.svg";
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0h8v8z"/></svg>';
let root: string;
let folder: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "logo-place-"));
  folder = path.join(root, "source", "example-org", "made-up-agent");
  mkdirSync(path.join(folder, "assets"), { recursive: true });
  mkdirSync(path.join(folder, "cinatra"));
  writeFileSync(path.join(folder, LOGO), SVG);
  writeFileSync(path.join(folder, "cinatra", "oas.json"), JSON.stringify({ component_type: "Flow", id: "made-up", name: "Made up" }));
});
afterEach(() => {
  instead.answer = null;
  rmSync(root, { recursive: true, force: true });
});

function declare(logo: string) {
  writeFileSync(
    path.join(folder, "package.json"),
    JSON.stringify({ name: "@example-org/made-up-agent", version: "0.1.0", cinatra: { kind: "agent", logo } }),
  );
}

/** Each place, asked whether it finds the picture `file` of the package by the path `logo`. */
const PLACES: Record<string, (logo: string, file?: string) => boolean | Promise<boolean>> = {
  "the copy of an agent package": async (_logo, file = LOGO) => {
    const mount = path.join(root, "mount");
    mkdirSync(mount);
    const result = await materializeAgentPackageToDisk({ extractedTempDir: folder, packageName: "@example-org/made-up-agent", agentInstallDir: mount });
    if (!result.materialized) throw new Error("the package was not copied");
    // Nothing is written beside the copy.
    expect(readdirSync(path.join(mount, "example-org"))).toEqual(["made-up-agent"]);
    return existsSync(`${result.targetDir}/${file}`);
  },
  "the reader of the picture": (logo) => resolveDeclaredLogoInPackage(folder, logo).dataUri !== null,
  "the publication": (logo, file = LOGO) => {
    try {
      assertDeclaredLogoShips({ logo, packageRoot: folder, relPaths: ["cinatra/oas.json", file], packageName: "@example-org/made-up-agent" });
      return true;
    } catch (error) {
      expect(String(error)).toContain("does not resolve to a file that ships in the published package");
      return false;
    }
  },
  "the image seed": (_logo, file = LOGO) => {
    buildRequiredOasSeed({ source: path.join(root, "source"), out: path.join(root, "seed") });
    return existsSync(`${path.join(root, "seed", "example-org", "made-up-agent")}/${file}`);
  },
};
const NAMES = Object.keys(PLACES);

describe("the path in cinatra.logo", () => {
  it.each(NAMES)("%s leaves it to the shared function", async (name) => {
    const written = "./assets/./icons/../logo.svg";
    declare(written);
    given.length = 0;
    asked.length = 0;
    expect(await PLACES[name](written)).toBe(true);
    expect(given.length).toBeGreaterThan(0);
    expect(given.filter((part) => String(part).includes(written)), "the path library was given the path as written").toEqual([]);
    // The copy asks for the picture in the package and for its place in the copy. Each other place asks once.
    const copies = name === "the copy of an agent package";
    expect(asked.map((one) => one.path), "the shared function was not asked for the declared path").toEqual(copies ? [written, written] : [written]);
    expect(asked[0].folder).toBe(folder);
    if (copies) expect(asked[1].folder).not.toBe(folder);
  });

  it.each(NAMES)("%s goes by the answer of the shared function", async (name) => {
    const other = "assets/other.svg";
    declare(`./${LOGO}`);
    instead.answer = { inside: false, rel: LOGO };
    expect(await PLACES[name](`./${LOGO}`), "a path outside the folder").toBe(false);
    for (const made of ["mount", "seed"]) rmSync(path.join(root, made), { recursive: true, force: true });
    rmSync(path.join(folder, LOGO));
    writeFileSync(path.join(folder, other), SVG);
    instead.answer = { inside: true, rel: other };
    expect(await PLACES[name](`./${LOGO}`, other), "another file").toBe(true);
  });

  // Windows has no file of such a name, so there is nothing to find there.
  it.skipIf(path.sep === "\\").each(NAMES)("%s finds a picture whose name starts as a drive of Windows", async (name) => {
    const file = "C:logo.svg";
    rmSync(path.join(folder, LOGO));
    writeFileSync(`${folder}/${file}`, SVG);
    declare(`./${file}`);
    given.length = 0;
    expect(await PLACES[name](`./${file}`, file)).toBe(true);
    expect(given.filter((part) => part === file), "the path library was given the name without its folder").toEqual([]);
  });

  // "{folder}" stands for the full path of the package folder.
  const ANSWERS: [string, string[]][] = [
    ["./assets/logo.svg", NAMES],
    ["assets//logo.svg", NAMES],
    ["icons/../assets/./logo.svg", NAMES],
    ["assets/icons/logo.svg", []],
    ["../assets/logo.svg", []],
    ["assets/../../assets/logo.svg", []],
    ["/assets/logo.svg", []],
    // A backslash separates folders on Windows only.
    ["assets\\logo.svg", path.sep === "\\" ? NAMES : []],
    [" ./assets/logo.svg", []],
    ["assets/logo.svg ", []],
    // Both name the file through the folder the package lies in, so the copy, which lies in another one, does not hold it.
    ["../made-up-agent/assets/logo.svg", NAMES.slice(1)],
    ["{folder}/assets/logo.svg", NAMES.slice(1)],
  ];
  it("each place gives the answer it always gave", async () => {
    for (const [written, expected] of ANSWERS) {
      const logo = written.replace("{folder}", folder);
      declare(logo);
      const found: string[] = [];
      for (const name of NAMES) if (await PLACES[name](logo)) found.push(name);
      expect(found, JSON.stringify(written)).toEqual(expected);
      for (const made of ["mount", "seed"]) rmSync(path.join(root, made), { recursive: true, force: true });
    }
  });
});
