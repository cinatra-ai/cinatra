// red-first-expect: Cannot find module
import { promises as fs, type ReadStream } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Loaded inside the tests, so that each test fails by itself while the module does not exist.
const templateLicense = async (name: string) => (await import("../verdaccio/template-license")).templateLicense(name);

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

it.each(["\t", "   ", "\n", "\v", "\f", "\r"])("preserves license separators %j", async (space) => {
  const license = "MIT" + space + "OR" + space + "Apache-2.0";
  await fs.writeFile(file, JSON.stringify({ name, license }));
  await expect(templateLicense(name)).resolves.toBe(license);
});

it("refuses a nonbreaking space between license tokens", async () => {
  await fs.writeFile(file, JSON.stringify({ name, license: "MIT\u00a0OR\u00a0Apache-2.0" }));
  await expect(templateLicense(name)).rejects.toThrow(/cannot be published/);
});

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
  const limit = 1_048_576;
  const { open } = fs;
  let stream: ReadStream | undefined;
  vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    const createStream = handle.createReadStream.bind(handle);
    vi.spyOn(handle, "createReadStream").mockImplementation((options) => {
      stream = createStream(options);
      return stream;
    });
    return handle;
  });
  afterInspection(file, () => fs.appendFile(file, " ".repeat(8 * limit)));
  await expect(templateLicense(name)).rejects.toThrow(/larger than 1 MiB/);
  expect(stream?.bytesRead).toBe(limit + 1);
});
