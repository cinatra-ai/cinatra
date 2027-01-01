import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { installSkillPackageFromVerdaccio } from "../../../../packages/skills/src/verdaccio";
import { rebuildSkillsCatalog, readSkillsCatalogSnapshot } from "../../../../packages/skills/src/skill-packages";
import { uninstallSkillPackage, writeSkillsStorageConfig } from "../../../../packages/skills/src/skills-store";
import { runSkillEntry, SkillNotInstalledError } from "../../../../packages/skills/src/run-skill";
import { createSkillExtensionHandler } from "../../../../packages/skills/src/extension-handler";
import { deriveSkillRegistration, registerColocatedWorkspaceSkills, scanSkillExtensions } from "../../../../packages/skills/src/extension-skill-resolver";
import { registerExtensionSkill } from "../../../../packages/skills/src/register-extension-skill";
import { editInstalledSkill, installationToEdit } from "../../../../packages/skills/src/installed-skill-edit";
import * as db from "../../database";

vi.mock("@/lib/database", async () => await import("../../database"));

vi.mock("../../../../packages/skills/src/github", () => ({ ensureConfiguredRepositorySynced: async () => {} }));
vi.mock("../../../../packages/skills/src/storage/git-commit", () => ({ commitSkillChange: async () => {} }));
// No queue in this test: a job sent to a Redis that does not answer waits for ever.
vi.mock("@/lib/background-jobs", () => ({
  BACKGROUND_JOB_NAMES: { SKILL_PREFILL_GENERATION: "skill-prefill-generation" },
  enqueueBackgroundJob: async () => {},
}));

const schema = vi.hoisted(() => {
  const name = `cinatra_skill_install_${process.pid}_${Date.now()}`;
  vi.stubEnv("SUPABASE_SCHEMA", name);
  return name;
});
// What the install pipeline finalized, by the organization of its installation record.
const finalized = vi.hoisted(() => new Map<string | null, { installId: string; storeDir: string; version: string }>());
vi.mock("@/lib/extension-store-payload", () => ({
  resolveFinalizedStorePayload: async ({ orgId }: { orgId?: string | null }) => finalized.get(orgId ?? null) ?? null,
}));
vi.mock("@/lib/agents-store", () => ({ matchAgentsToSkills: async () => {} }));

const url = process.env.SUPABASE_DB_URL;
const enabled = url && !isPlaceholderDbUrl(url) && !url.endsWith("/build");
const TEST = "@test/instructions";
/** A package the application requires whose skills run under the ids of another name. */
const RENAMED = (JSON.parse(readFileSync("cinatra-required-extensions.lock.json", "utf8")) as { packages: { packageName: string }[] })
  .packages.map(p => p.packageName)
  .find(name => /-skill$/.test(name) && deriveSkillRegistration(name, name.split("/").pop()!, "x").packageName !== name)!;
/** The package the helpers below work on. */
let packageName = TEST;
const packageId = `verdaccio:${TEST}`;
const id = `${TEST}:main`;
const extra = `${TEST}:extra`;

describe.skipIf(!enabled)("installed skill versions", () => {
  const client = new Client({ connectionString: url });
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "skill-install-"));
    vi.stubEnv("CINATRA_EXTENSION_DATA_ROOT", root);
    vi.stubEnv("CINATRA_SKILL_STORE_PATH", join(root, "store"));
    await client.connect();
    expect(db.postgresSchema).toBe(schema);
    db.ensurePostgresSchema();
    await client.query(`SET search_path TO "${schema}", public`);
    writeSkillsStorageConfig({ storePath: join(root, "store"), dataPath: join(root, "data") });
  }, 120_000);

  beforeEach(async () => {
    packageName = TEST;
    finalized.clear();
    await client.query("DELETE FROM installed_extension");
    db.replaceSkillCatalogInDatabase({ skillPackages: [], skills: [] });
  });

  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function files(folder: string, version: string, slugs: string[]) {
    for (const slug of slugs) {
      const dir = join(folder, "skills", slug);
      await mkdir(join(dir, "references"), { recursive: true });
      await writeFile(join(dir, "SKILL.md"), `---\nname: ${slug}\ndescription: version ${version}\n---\nRead ${version}`);
      await writeFile(join(dir, "references", "guide.md"), `guide ${version}`);
    }
    await writeFile(join(folder, "package.json"), JSON.stringify({ name: packageName, version, cinatra: { kind: "skill" } }));
  }

  async function record(orgId: string | null, version: string, level = orgId ? "organization" : "workspace") {
    const installId = `${level}-${orgId}`;
    await client.query(`INSERT INTO installed_extension
      (id, package_name, organization_id, owner_level, owner_id, kind, status, source, version)
      VALUES ($1,$2,$3,$4,$5,'skill','active',$6,$7) ON CONFLICT (id) DO UPDATE SET status='active', version=$7`,
    [installId, packageName, orgId, level, level === "user" ? "person" : orgId ?? "__platform__",
      { type: level === "platform" ? "bundled" : "verdaccio" }, version]);
    return installId;
  }

  /** What the pipeline leaves before the handler runs. */
  async function pipeline(orgId: string | null, version: string, slugs: string[], level?: string) {
    const storeDir = join(root, "skill", ...packageName.split("/"), createHash("sha512").update(version).digest("hex"));
    await files(storeDir, version, slugs);
    const installId = await record(orgId, version, level);
    finalized.set(orgId, { installId, storeDir, version });
    return installId;
  }

  async function install(orgId: string | null, version: string, slugs: string[], level?: string) {
    const installId = await pipeline(orgId, version, slugs, level);
    await installSkillPackageFromVerdaccio({ packageName, packageVersion: version, orgId });
    return installId;
  }

  async function ship(version: string, slugs: string[]) {
    const pkgDirName = packageName.split("/").pop()!;
    const pkgDir = join(root, "image", pkgDirName);
    await files(pkgDir, version, slugs);
    await record(null, version, "platform");
    await registerColocatedWorkspaceSkills({ pkgDir, pkgName: packageName, pkgDirName });
  }

  /** What a start of the application does with the installed folders of the package. */
  async function start() {
    const installed = (await scanSkillExtensions()).filter(ext => ext.pkgName === packageName && ext.pkgDir.startsWith(root));
    expect(installed).toHaveLength(1);
    await registerColocatedWorkspaceSkills(installed[0]);
  }

  /** The text a run of the organization reads, from the file it is given. */
  async function read(orgId: string | null, skillId = id) {
    const shared = (await readSkillsCatalogSnapshot()).skills.find(s => s.id === skillId);
    const skill = await runSkillEntry(shared ?? { id: skillId }, orgId) ?? shared;
    return /Read (.*)/.exec(await readFile(skill!.sourcePath!, "utf8"))?.[1];
  }
  const refused = (orgId: string | null, skillId = id) =>
    expect(runSkillEntry({ id: skillId }, orgId)).rejects.toBeInstanceOf(SkillNotInstalledError);

  // red-first-expect: expected
  it("gives two organizations their own versions, and an update changes one only", async () => {
    await install("A", "1.0.0", ["main", "extra"]);
    await install("B", "2.0.0", ["main"]);
    expect([await read("A"), await read("B"), await read("A", extra)]).toEqual(["1.0.0", "2.0.0", "1.0.0"]);
    await install("B", "3.0.0", ["main"]);
    await rebuildSkillsCatalog({ reason: "skill-installation-test" });
    expect([await read("A"), await read("B"), await read("A", extra)]).toEqual(["1.0.0", "3.0.0", "1.0.0"]);
    await refused("B", extra);
    await refused("C");
    await refused(null);
  }, 120_000);

  // red-first-expect: expected
  it("gives the workspace installation to everyone, beside a locked one of an organization", async () => {
    const own = await install("A", "1.0.0", ["main", "extra"]);
    await client.query("UPDATE installed_extension SET status='locked' WHERE id=$1", [own]);
    await install(null, "4.0.0", ["main"]);
    expect([await read("A"), await read("B"), await read(null)]).toEqual(["4.0.0", "4.0.0", "4.0.0"]);
    await refused("A", extra);
    await client.query("UPDATE installed_extension SET status='archived' WHERE organization_id IS NULL");
    expect(await read("A")).toBe("1.0.0");
    await refused("B");
  }, 120_000);

  // red-first-expect: expected
  it("keeps the shipped text for every organization without an installation", async () => {
    await ship("1.0.0", ["main"]);
    await install("A", "2.0.0", ["main", "extra"]);
    expect([await read("A"), await read("B"), await read(null)]).toEqual(["2.0.0", "1.0.0", "1.0.0"]);
    await refused("B", extra);
    await start();
    expect([await read("A"), await read("B")]).toEqual(["2.0.0", "1.0.0"]);
  }, 120_000);

  // red-first-expect: expected
  it("moves with its installation between an organization and the workspace", async () => {
    const installId = await install("A", "1.0.0", ["main"]);
    const move = (orgId: string | null) => client.query(
      "UPDATE installed_extension SET organization_id=$2, owner_level=$3, owner_id=$4 WHERE id=$1",
      [installId, orgId, orgId ? "organization" : "workspace", orgId ?? "__platform__"]);
    await move(null);
    expect([await read("A"), await read("B")]).toEqual(["1.0.0", "1.0.0"]);
    await move("B");
    expect(await read("B")).toBe("1.0.0");
    await refused("A");
  }, 120_000);

  // red-first-expect: expected
  it("keeps assignments and upload consent through an update", async () => {
    const assignments = async () => (await client.query("SELECT * FROM agent_assigned_skills")).rows;
    const consent = async () => (await client.query("SELECT * FROM skill_upload_consent")).rows;
    await install("A", "1.0.0", ["main", "extra"]);
    await client.query(`INSERT INTO agent_assigned_skills
      (agent_package_name,skill_id,scope_kind,scope_id,"position",created_by)
      VALUES ('@test/agent',$1,'organization','A',1,'user')`, [extra]);
    db.grantSkillUploadConsentInDatabase({
      scopeKind: "extension", scopeKey: packageId, grantedBy: "user", sourceEvent: "admin-grant",
    });
    const before = [await assignments(), await consent()];
    expect(before.map(rows => rows.length)).toEqual([1, 1]);
    await install("B", "2.0.0", ["main"]);
    await install("B", "3.0.0", ["main"]);
    expect([await assignments(), await consent()]).toEqual(before);
    const shared = (await readSkillsCatalogSnapshot()).skills.filter(s => s.packageId === packageId);
    expect(shared.map(s => s.id).sort()).toEqual([extra, id]);
    expect(shared.every(s => s.allowAnthropicUpload)).toBe(true);
  }, 120_000);

  // red-first-expect: no FINALIZED store payload
  it("updates the workspace installation from a session of an organization", async () => {
    const handler = createSkillExtensionHandler();
    const source = { type: "registry" } as never;
    await install(null, "1.0.0", ["main"]);
    await pipeline(null, "2.0.0", ["main"]);
    await handler.update(
      { packageName, version: "2.0.0", source } as never,
      { orgId: "A", platformRole: "platform_admin" } as never,
      { rowOwnership: { ownerLevel: "workspace", ownerId: "__platform__", organizationId: null } },
    );
    expect([await read("A"), await read("B")]).toEqual(["2.0.0", "2.0.0"]);
  }, 120_000);

  // red-first-expect: expected
  it("edits one installation, and only for a person who administers it", async () => {
    await install("A", "1.0.0", ["main"]);
    await install("B", "1.0.0", ["main"]);
    const edit = async (orgId: string, more = {}) => {
      const found = await installationToEdit({ id }, { orgId, orgRole: "org_admin", ...more });
      return found.administers && found.entry && found.installation
        ? await editInstalledSkill({ installation: { ...found.installation, payload: found.entry }, content: `Read edited ${orgId}` })
        : null;
    };
    const edited = await edit("A");
    expect([await read("A"), await read("B")]).toEqual(["edited A", "1.0.0"]);
    expect(await readFile(join(dirname(edited!.sourcePath!), "references", "guide.md"), "utf8")).toBe("guide 1.0.0");
    expect(await edit("B", { orgRole: "member" })).toBeNull();

    await install("A", "2.0.0", ["main"]);
    expect(await read("A")).toBe("2.0.0");
    await expect(readFile(edited!.sourcePath!)).rejects.toThrow("ENOENT");

    await client.query("UPDATE installed_extension SET status='archived'");
    await install(null, "3.0.0", ["main"]);
    expect(await edit("A")).toBeNull();
    expect(await read("A")).toBe("3.0.0");
    await edit("A", { platformRole: "platform_admin" });
    expect([await read("A"), await read("B")]).toEqual(["edited A", "edited A"]);
  }, 120_000);

  // red-first-expect: expected
  it("removes the entries with their installation", async () => {
    const own = await install("A", "1.0.0", ["main"]);
    await install("B", "2.0.0", ["main"]);
    const installs = async () => (await client.query("SELECT DISTINCT install_id FROM skill_installation_entries")).rows.map(r => r.install_id);
    await client.query("DELETE FROM installed_extension WHERE id=$1", [own]);
    expect(await installs()).toEqual(["organization-B"]);
    expect(await uninstallSkillPackage(packageId)).toBe(true);
    expect(await installs()).toEqual([]);
  }, 120_000);

  // The ids of this package's skills carry another name than the package. The levels are all
  // that an installation can belong to; a project has none of its own.
  // red-first-expect: expected
  it.each([
    ["workspace", null], ["organization", "A"], ["team", "A"], ["user", "A"],
  ])("gives a chat the version installed for the %s, after a restart too", async (level, orgId) => {
    packageName = RENAMED;
    const [guide, dropped] = ["@cinatra-ai/chat:guide", "@cinatra-ai/chat:dropped"];
    await ship("0.1.0", ["guide", "dropped"]);
    await install(orgId, "0.2.0", ["guide"], level);
    const check = async () => {
      expect([await read("A", guide), await read("B", guide)]).toEqual(["0.2.0", orgId ? "0.1.0" : "0.2.0"]);
      await refused("A", dropped);
      if (orgId) expect(await read("B", dropped)).toBe("0.1.0");
      else await refused("B", dropped);
    };
    await check();
    await ship("0.1.0", ["guide", "dropped"]);
    await start();
    await rebuildSkillsCatalog({ reason: "skill-installation-test" });
    await check();
    const edits = async (org: string) =>
      (await installationToEdit({ id: guide }, { orgId: org, orgRole: "org_admin" })).administers;
    expect([await edits("A"), await edits("B")]).toEqual([Boolean(orgId), false]);
    const admin = await installationToEdit({ id: guide }, { orgId: "A", platformRole: "platform_admin" });
    expect([admin.administers, admin.entry?.content]).toEqual([true, expect.stringContaining("Read 0.2.0")]);
  }, 120_000);

  // red-first-expect: expected
  it("gives a package without a scope one id, from its installation and from a start", async () => {
    packageName = "plain-instructions";
    const plain = "@plain-instructions:main";
    await ship("1.0.0", ["main"]);
    await install("A", "2.0.0", ["main"]);
    await start();
    expect([await read("A", plain), await read("B", plain)]).toEqual(["2.0.0", "1.0.0"]);
    const ids = (await readSkillsCatalogSnapshot()).skills.map(s => s.id).filter(s => s.includes("plain-instructions"));
    expect(ids).toEqual([plain]);
  }, 120_000);

  // red-first-expect: expected
  it.each([[RENAMED, "@cinatra-ai/chat"], ["plain-instructions", "@plain-instructions"]])(
    "keeps the recorded package of %s when a later registration does not name it", async (name, prefix) => {
      packageName = name;
      const guide = `${prefix}:guide`;
      await ship("0.1.0", ["guide"]);
      const found = async () => {
        const { installation, administers } = await installationToEdit({ id: guide }, { orgId: "A", orgRole: "org_admin" });
        return [installation?.id, administers];
      };
      expect(await found()).toEqual(["platform-null", false]);
      // As the bridge registers the skill file of an agent's package before a step.
      await registerExtensionSkill({
        skillId: guide, packageName: prefix,
        skillMdPath: join(root, "image", name.split("/").pop()!, "skills", "guide", "SKILL.md"),
      });
      expect(await found()).toEqual(["platform-null", false]);
    }, 120_000);
});
