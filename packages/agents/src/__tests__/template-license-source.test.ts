import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { templateLicense } from "../verdaccio/template-license";

let work: string;
let dir: string;
let file: string;
const name = "@vendor/agent";
const outside = JSON.stringify({ name, license: "MIT" });
vi.mock("../agent-runtime-mount", () => ({
  resolveDevExtensionSourceRoot: () => path.join(work, "extensions"),
}));

beforeEach(async () => {
  work = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "template-license-")));
  dir = path.join(work, "extensions/vendor/agent");
  file = path.join(dir, "package.json");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, JSON.stringify({ name, license: "ISC" }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(work, { recursive: true, force: true });
});

function afterInspection(entry: string, change: () => Promise<void>) {
  const { lstat } = fs;
  vi.spyOn(fs, "lstat").mockImplementation(async (at, options) => {
    const info = await lstat(at, options);
    if (at === entry) await change();
    return info;
  });
}

it("reads the checked manifest when a link replaces it before reading", async () => {
  const target = path.join(work, "other.json");
  await fs.writeFile(target, outside);
  afterInspection(file, async () => {
    await fs.unlink(file);
    await fs.symlink(target, file);
  });
  await expect(templateLicense(name)).resolves.toBe("ISC");
  expect(await fs.readlink(file)).toBe(target);
});

it("refuses a folder replaced by a link after inspection", async () => {
  const target = path.join(work, "other");
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, "package.json"), outside);
  afterInspection(dir, async () => {
    await fs.rename(dir, dir + "-old");
    await fs.symlink(target, dir);
  });
  await expect(templateLicense(name)).rejects.toThrow(/is a link/);
});

it("refuses a different file at the same path after open", async () => {
  const { open } = fs;
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === file) {
      await fs.rename(file, file + ".old");
      await fs.writeFile(file, outside);
    }
    return handle;
  });
  await expect(templateLicense(name)).rejects.toThrow(/no package\.json/);
});

it("limits the read when the manifest grows after inspection", async () => {
  afterInspection(file, () => fs.appendFile(file, " ".repeat(1_048_576)));
  await expect(templateLicense(name)).rejects.toThrow(/larger than 1 MiB/);
});
