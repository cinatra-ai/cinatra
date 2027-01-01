import { createHash } from "node:crypto";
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
import { registerColocatedWorkspaceSkills, scanSkillExtensions } from "../../../../packages/skills/src/extension-skill-resolver";
import { editInstalledSkill } from "../../../../packages/skills/src/installed-skill-edit";
import { installationToEdit } from "../../../../packages/skills/src/run-skill";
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
const enabled = url && !isPlaceholderDbUrl(url) && !url.includes("build:build@127.0.0.1:5432/build");
const packageName = "@test/instructions";
const packageId = `verdaccio:${packageName}`;
const id = `${packageName}:main`;
const extra = `${packageName}:extra`;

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
    [installId, packageName, orgId, level, orgId ?? "__platform__",
      { type: level === "platform" ? "bundled" : "verdaccio" }, version]);
    return installId;
  }

  /** What the pipeline leaves before the handler runs. */
  async function pipeline(orgId: string | null, version: string, slugs: string[]) {
    const storeDir = join(root, "skill", ...packageName.split("/"), createHash("sha512").update(version).digest("hex"));
    await files(storeDir, version, slugs);
    const installId = await record(orgId, version);
    finalized.set(orgId, { installId, storeDir, version });
    return installId;
  }

  async function install(orgId: string | null, version: string, slugs: string[]) {
    const installId = await pipeline(orgId, version, slugs);
    await installSkillPackageFromVerdaccio({ packageName, packageVersion: version, orgId });
    return installId;
  }

  async function ship(version: string, slugs: string[]) {
    const pkgDir = join(root, "image", "instructions");
    await files(pkgDir, version, slugs);
    await record(null, version, "platform");
    await registerColocatedWorkspaceSkills({ pkgDir, pkgName: packageName, pkgDirName: "instructions" });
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
    // What a start of the application does with both folders.
    const installed = (await scanSkillExtensions()).filter(ext => ext.pkgName === packageName);
    expect(installed).toHaveLength(1);
    await registerColocatedWorkspaceSkills(installed[0]);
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
});
