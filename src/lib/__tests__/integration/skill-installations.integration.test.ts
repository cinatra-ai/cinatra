import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { installSkillPackageFromVerdaccio } from "../../../../packages/skills/src/verdaccio";
import { rebuildSkillsCatalog, readSkillsCatalogSnapshot } from "../../../../packages/skills/src/skill-packages";
import { uninstallSkillPackage, writeSkillsStorageConfig } from "../../../../packages/skills/src/skills-store";
import { runSkillEntry, SkillNotInstalledError } from "../../../../packages/skills/src/run-skill";
import { writeMissingSkillInstallationEntries } from "../../../../packages/skills/src/skill-installation-restore";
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
const payload = vi.hoisted(() => vi.fn());
vi.mock("@/lib/extension-store-payload", () => ({ resolveFinalizedStorePayload: payload }));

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

  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function install(orgId: string | null, version: string, slugs: string[]) {
    const storeDir = join(root, "skill", "instructions", version);
    for (const slug of slugs) {
      const dir = join(storeDir, "skills", slug);
      await mkdir(join(dir, "references"), { recursive: true });
      await writeFile(join(dir, "SKILL.md"), `---\nname: ${slug}\ndescription: version ${version}\n---\nRead ${version}`);
      await writeFile(join(dir, "references", "guide.md"), `guide ${version}`);
    }
    await writeFile(join(storeDir, "package.json"), JSON.stringify({ name: packageName, version, cinatra: { kind: "skill" } }));
    payload.mockResolvedValueOnce({ storeDir, version });
    await installSkillPackageFromVerdaccio({ packageName, packageVersion: version, orgId });
    await client.query(`INSERT INTO installed_extension
      (id, package_name, organization_id, owner_level, owner_id, kind, status, source, version)
      VALUES ($1,$2,$3,$4,$1,'skill','active','{}',$5) ON CONFLICT (id) DO UPDATE SET status='active', version=$5`,
    [orgId ?? "__platform__", packageName, orgId, orgId ? "organization" : "workspace", version]);
  }

  it("serves the platform update to every organization and to runs without one", async () => {
    const name = "@cinatra-ai/chat-assistant-core-skill";
    const skill = { id: `${name}:chat-assistant-core`, content: "image" };
    await client.query(`INSERT INTO installed_extension
      (id, package_name, organization_id, owner_level, owner_id, kind, status, source, version)
      VALUES ('image',$1,NULL,'platform','__platform__','skill','active','{}','1.0.0')`, [name]);
    const read = async (org: string | null) => (await runSkillEntry(skill, org) ?? skill).content;
    for (const org of ["A", "B", null]) expect(await read(org)).toBe("image");
    await client.query(`INSERT INTO skill_installation_entries (package_id, organization_id, skill_id, payload)
      VALUES ($1,NULL,$2,$3)`, [`verdaccio:${name}`, skill.id, { ...skill, content: "updated" }]);
    for (const org of ["A", "B", null]) expect(await read(org)).toBe("updated");
    await client.query("DELETE FROM skill_installation_entries WHERE skill_id=$1", [skill.id]);
    await client.query("DELETE FROM installed_extension WHERE id='image'");
  });

  it("preserves each installation, assignments and consent through update, rebuild and removal", async () => {
    const entries = async () => (await client.query(
      "SELECT * FROM skill_installation_entries WHERE organization_id='A' ORDER BY skill_id",
    )).rows;
    const assignments = async () => (await client.query("SELECT * FROM agent_assigned_skills")).rows;
    const consent = async () => (await client.query("SELECT * FROM skill_upload_consent")).rows;
    await install("A", "1.0.0", ["main", "extra"]);
    const first = await entries();
    expect(first).toHaveLength(2);
    await client.query(`INSERT INTO agent_assigned_skills
      (agent_package_name,skill_id,scope_kind,scope_id,"position",created_by)
      VALUES ('@test/agent',$1,'organization','A',1,'user')`, [extra]);
    db.grantSkillUploadConsentInDatabase({
      scopeKind: "extension", scopeKey: packageId, grantedBy: "user", sourceEvent: "admin-grant",
    });
    const assigned = await assignments();
    expect(assigned).toHaveLength(1);
    const granted = await consent();
    expect(granted).toHaveLength(1);
    await install("B", "2.0.0", ["main", "old"]);
    expect(await entries()).toEqual(first);
    await install("B", "3.0.0", ["main"]);
    await rebuildSkillsCatalog({ reason: "skill-installation-test" });
    expect(await entries()).toEqual(first);
    expect(await assignments()).toEqual(assigned);
    expect(await consent()).toEqual(granted);
    const shared = (await readSkillsCatalogSnapshot()).skills.filter(s => s.packageId === packageId);
    expect(shared.map(s => s.id).sort()).toEqual([extra, id]);
    expect(shared.find(s => s.id === id)?.content).toContain("3.0.0");
    expect(shared.every(s => s.allowAnthropicUpload)).toBe(true);
    const own = await runSkillEntry({ id }, "A");
    expect(own?.content).toContain("1.0.0");
    expect(await readFile(join(dirname(own!.sourcePath!), "references", "guide.md"), "utf8")).toBe("guide 1.0.0");
    expect((await runSkillEntry({ id: extra }, "A"))?.content).toContain("1.0.0");
    expect((await runSkillEntry({ id }, "B"))?.content).toContain("3.0.0");
    for (const org of ["C", null]) {
      await expect(runSkillEntry({ id }, org)).rejects.toBeInstanceOf(SkillNotInstalledError);
    }
    await install(null, "4.0.0", ["main"]);
    await client.query("UPDATE installed_extension SET status='locked' WHERE organization_id IS NULL");
    for (const org of ["A", "C", null]) {
      expect((await runSkillEntry({ id }, org))?.content).toContain("4.0.0");
    }
    await expect(runSkillEntry({ id: extra }, "A")).rejects.toBeInstanceOf(SkillNotInstalledError);
    await client.query("UPDATE installed_extension SET status='archived'");
    expect((await runSkillEntry({ id }, "A"))?.content).toContain("1.0.0");
    expect((await runSkillEntry({ id }, "C"))?.content).toContain("4.0.0");
    expect(await uninstallSkillPackage(packageId)).toBe(true);
    expect((await client.query("SELECT * FROM skill_installation_entries")).rows).toEqual([]);
  }, 120_000);

  it("writes the entries of installations that have none, each at its own version", async () => {
    await install("A", "1.0.0", ["main"]);
    await install("B", "3.0.0", ["main"]);
    // What an installation made before the entries existed looks like.
    await client.query("DELETE FROM skill_installation_entries");
    expect(await runSkillEntry({ id }, "A")).toBeNull();
    payload.mockImplementation(async ({ orgId }: { orgId: string | null }) => {
      const version = orgId === "A" ? "1.0.0" : "3.0.0";
      return { storeDir: join(root, "skill", "instructions", version), version };
    });
    await writeMissingSkillInstallationEntries();
    payload.mockReset();
    expect((await runSkillEntry({ id }, "A"))?.content).toContain("1.0.0");
    expect((await runSkillEntry({ id }, "B"))?.content).toContain("3.0.0");
  }, 120_000);
});
