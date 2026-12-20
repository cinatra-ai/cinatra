// cinatra#6400 — the listing rule (`localRegistryVersionAdmission`) and the
// pipeline's trust check (`instanceLocalRegistry`) compare a recorded integrity
// with the registry's through ONE comparison, and an unreadable instance
// identity holds back only the versions of the instance's own scope.
//
// Part 1, the comparison. Before: each road compared by strict equality. The
// listing handed over the registry's value as listed, so a version listed with
// several hashes (`sha512-... sha256-...`) was never admitted, while the
// pipeline compared the sha512 token it had picked. After: both take the first
// sha512 token of what the registry lists and need it to equal the record
// exactly. Every value refused before is still refused on both roads.
//
// Part 1b, the record's form. The writer of the record used to store any value
// that began with `sha512-`, several hashes included; the comparison reads the
// first sha512 token of the record and of the listed value alike, so a record
// that was stored with several hashes keeps matching, and the writer stores
// that one token from now on.
//
// Part 2, the identity. Before: an identity that cannot be read made the rule
// hold back every version of every registry. After: only versions of the
// instance's own scope (the scope of its registry setting, when the identity
// cannot name it), on the instance's own registry.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  publicRegistryUrl: "https://registry.cinatra.ai",
  localUrl: "http://verdaccio.local:4873",
  localScope: "@acme-instance" as string | undefined,
  localError: null as (Error & { code?: string }) | null,
  identity: { instanceNamespace: "acme-instance" } as Record<string, string> | null,
  identityThrows: false,
  metadata: new Map<string, unknown>(),
  recordStoreDown: false,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/deployment-registry-config", () => ({
  loadDeploymentRegistryConfig: () => ({ publicRegistryUrl: state.publicRegistryUrl }),
}));
vi.mock("@/lib/verdaccio-config", () => ({
  loadVerdaccioConfigForServer: async () => {
    if (state.localError) throw state.localError;
    return { registryUrl: state.localUrl, token: null, packageScope: state.localScope };
  },
}));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => {
    if (state.identityThrows) throw new Error("the identity row cannot be read");
    return state.identity;
  },
}));
vi.mock("@/lib/database", () => ({
  readMetadataValueFromDatabase: (key: string, fallback: unknown) => {
    if (state.recordStoreDown) throw new Error("connect ECONNREFUSED");
    return state.metadata.has(key) ? state.metadata.get(key) : fallback;
  },
  writeMetadataValueIfAbsentToDatabase: (key: string, value: unknown) => {
    if (!state.metadata.has(key)) state.metadata.set(key, value);
  },
}));

import {
  instanceLocalRegistry,
  localRegistryVersionAdmission,
  readInstanceLocalPublishIntegrity,
  recordInstanceLocalPublish,
} from "@/lib/extension-trust-config";

const RECORD = `sha512-${"A".repeat(86)}==`;
const OTHER = `sha512-${"B".repeat(86)}==`;
const OWN = "@acme-instance/writer";
const FOREIGN = "@someone-else/writer";
const LOCAL_URL = "http://verdaccio.local:4873";

function record(packageName: string, version: string, integrity: string) {
  state.metadata.set(`instance_local_publish:${packageName}@${version}`, { integrity });
}

async function admits(packageName: string, version: string, integrity: string | null): Promise<boolean> {
  const rule = await localRegistryVersionAdmission(LOCAL_URL);
  expect(rule).not.toBeNull();
  return rule!({ packageName, version, integrity });
}

async function pipelineSays(packageName: string, version: string, integrity: string): Promise<boolean> {
  return (await instanceLocalRegistry({ packageName, version, integrity }))?.publishedByThisInstance === true;
}

beforeEach(() => {
  state.publicRegistryUrl = "https://registry.cinatra.ai";
  state.localUrl = LOCAL_URL;
  state.localScope = "@acme-instance";
  state.localError = null;
  state.identity = { instanceNamespace: "acme-instance" };
  state.identityThrows = false;
  state.metadata.clear();
  state.recordStoreDown = false;
});

describe("the listing rule and the pipeline compare through one comparison (cinatra#6400)", () => {
  // Each value was refused by the strict comparison. Each is still refused on both roads.
  const refused: Array<[string, string | null]> = [
    ["no integrity listed", null],
    ["an empty integrity", ""],
    ["a different digest", OTHER],
    ["a different algorithm", "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="],
    ["a different case in the algorithm", RECORD.replace("sha512-", "SHA512-")],
    ["a different case in the digest", RECORD.toLowerCase()],
    ["a different padding (removed)", RECORD.replace(/=+$/, "")],
    ["a different padding (added)", `${RECORD}=`],
    ["several hashes, none of them the record", `${OTHER} sha256-AAAA`],
    ["several hashes, the record only second among sha512", `${OTHER} ${RECORD}`],
  ];

  it.each(refused)("refuses %s on the listing road", async (_name, listed) => {
    record(OWN, "1.0.0", RECORD);
    expect(await admits(OWN, "1.0.0", listed)).toBe(false);
  });

  it.each(refused.filter(([, listed]) => listed !== null))("refuses %s on the pipeline road", async (_name, listed) => {
    record(OWN, "1.0.0", RECORD);
    expect(await pipelineSays(OWN, "1.0.0", listed as string)).toBe(false);
  });

  it("refuses an unrecorded version on both roads", async () => {
    expect(await admits(OWN, "1.0.0", RECORD)).toBe(false);
    expect(await pipelineSays(OWN, "1.0.0", RECORD)).toBe(false);
  });

  it("refuses when the record cannot be read, on the listing road", async () => {
    record(OWN, "1.0.0", RECORD);
    state.recordStoreDown = true;
    expect(await admits(OWN, "1.0.0", RECORD)).toBe(false);
  });

  it("takes the recorded value as listed, on both roads", async () => {
    record(OWN, "1.0.0", RECORD);
    expect(await admits(OWN, "1.0.0", RECORD)).toBe(true);
    expect(await pipelineSays(OWN, "1.0.0", RECORD)).toBe(true);
  });

  it("takes a version the registry lists with several hashes when its sha512 is the record (the listing road matches the pipeline)", async () => {
    record(OWN, "1.0.0", RECORD);
    const listed = `${RECORD} sha256-AAAA`;
    // The pipeline compares the sha512 token it picks from this value; the listing compares the same token.
    expect(await admits(OWN, "1.0.0", listed)).toBe(true);
    expect(await pipelineSays(OWN, "1.0.0", RECORD)).toBe(true);
  });

  it("does not hold back a package of another scope", async () => {
    expect(await admits(FOREIGN, "1.0.0", null)).toBe(true);
  });
});

describe("the form of the record (cinatra#6400)", () => {
  const MULTI = `${RECORD} sha256-AAAA`;

  it("the writer stores the first sha512 token of what it is given", async () => {
    await recordInstanceLocalPublish({ packageName: OWN, version: "1.0.0", integrity: `sha256-AAAA ${MULTI}` });
    expect(await readInstanceLocalPublishIntegrity(OWN, "1.0.0")).toBe(RECORD);
    await recordInstanceLocalPublish({ packageName: OWN, version: "2.0.0", integrity: RECORD });
    expect(await readInstanceLocalPublishIntegrity(OWN, "2.0.0")).toBe(RECORD);
  });

  it("the writer still refuses a value with no sha512 digest, a bare prefix included", async () => {
    for (const integrity of ["", "sha256-AAAA", "sha1-AAAA", "sha512-", "SHA512-AAAA"]) {
      await expect(recordInstanceLocalPublish({ packageName: OWN, version: "1.0.0", integrity })).rejects.toThrow(/not a sha512 SRI/);
    }
    expect(await readInstanceLocalPublishIntegrity(OWN, "1.0.0")).toBeNull();
  });

  it("the writer still writes a version once: a second publish of the same version keeps the first record", async () => {
    await recordInstanceLocalPublish({ packageName: OWN, version: "1.0.0", integrity: RECORD });
    await recordInstanceLocalPublish({ packageName: OWN, version: "1.0.0", integrity: OTHER });
    expect(await readInstanceLocalPublishIntegrity(OWN, "1.0.0")).toBe(RECORD);
  });

  it("a record stored earlier with several hashes still matches the identical value the registry lists, on both roads", async () => {
    record(OWN, "1.0.0", MULTI);
    expect(await admits(OWN, "1.0.0", MULTI)).toBe(true);
    // The pipeline hands over the sha512 token it picked from the listed value.
    expect(await pipelineSays(OWN, "1.0.0", RECORD)).toBe(true);
  });

  it("a record stored earlier with several hashes matches the sha512 token listed alone, on both roads", async () => {
    record(OWN, "1.0.0", MULTI);
    expect(await admits(OWN, "1.0.0", RECORD)).toBe(true);
    expect(await pipelineSays(OWN, "1.0.0", RECORD)).toBe(true);
  });

  it("a record stored earlier with several hashes does not match another sha512 digest, on both roads", async () => {
    record(OWN, "1.0.0", MULTI);
    expect(await admits(OWN, "1.0.0", `${OTHER} sha256-AAAA`)).toBe(false);
    expect(await admits(OWN, "1.0.0", OTHER)).toBe(false);
    expect(await pipelineSays(OWN, "1.0.0", OTHER)).toBe(false);
  });

  it("a record with no sha512 digest stored by hand matches nothing, not even itself", async () => {
    record(OWN, "1.0.0", "sha256-AAAA");
    expect(await admits(OWN, "1.0.0", "sha256-AAAA")).toBe(false);
    expect(await pipelineSays(OWN, "1.0.0", "sha256-AAAA")).toBe(false);
  });
});

describe("an unreadable identity holds back only versions of the own scope (cinatra#6400)", () => {
  it("takes the own scope from the registry setting: an unrecorded own version is held back", async () => {
    state.identityThrows = true;
    expect(await admits(OWN, "1.0.0", RECORD)).toBe(false);
  });

  it("an own version with its record is listed", async () => {
    state.identityThrows = true;
    record(OWN, "1.0.0", RECORD);
    expect(await admits(OWN, "1.0.0", RECORD)).toBe(true);
  });

  it("a version of another scope is listed, with no record needed", async () => {
    state.identityThrows = true;
    expect(await admits(FOREIGN, "1.0.0", RECORD)).toBe(true);
    expect(await admits(FOREIGN, "2.0.0", null)).toBe(true);
  });

  it("a registry that is not the instance's own is not filtered", async () => {
    state.identityThrows = true;
    expect(await localRegistryVersionAdmission("https://registry.cinatra.ai")).toBeNull();
    expect(await localRegistryVersionAdmission("https://elsewhere.example.test")).toBeNull();
  });

  it("an instance with no registry of its own is not filtered", async () => {
    state.identityThrows = true;
    state.localError = Object.assign(new Error("no namespace"), { code: "INSTANCE_NAMESPACE_NOT_CONFIGURED" });
    expect(await localRegistryVersionAdmission(LOCAL_URL)).toBeNull();
  });

  it("when neither the identity nor the registry setting can be read, no scope can be named: every version of that registry is held back", async () => {
    state.identityThrows = true;
    state.localError = new Error("setting unreadable");
    const rule = await localRegistryVersionAdmission(LOCAL_URL);
    expect(rule).not.toBeNull();
    expect(await rule!({ packageName: FOREIGN, version: "1.0.0", integrity: RECORD })).toBe(false);
    expect(await rule!({ packageName: OWN, version: "1.0.0", integrity: RECORD })).toBe(false);
  });

  it("an unusable scope in the setting names no scope: every version of that registry is held back", async () => {
    state.identityThrows = true;
    state.localScope = undefined;
    const rule = await localRegistryVersionAdmission(LOCAL_URL);
    expect(await rule!({ packageName: FOREIGN, version: "1.0.0", integrity: RECORD })).toBe(false);
  });

  it("a readable identity decides as before: own scope needs the record, others pass", async () => {
    expect(await admits(OWN, "1.0.0", RECORD)).toBe(false);
    record(OWN, "1.0.0", RECORD);
    expect(await admits(OWN, "1.0.0", RECORD)).toBe(true);
    expect(await admits(FOREIGN, "1.0.0", null)).toBe(true);
  });
});
