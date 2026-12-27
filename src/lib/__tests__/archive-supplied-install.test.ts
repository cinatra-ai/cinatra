/**
 * THE FILE ROAD'S DRIVER (cinatra#3204 leg 3 — criteria 1, 2, 4, 5, 18, 19, 20).
 *
 * The claims under test:
 *   - a supplied ARCHIVE of any of the four live kinds reaches leg 1's pipeline
 *     entry, carrying honest `local` provenance and the digest over the bytes
 *     that actually arrived;
 *   - the retired `workflow` kind and an undeclared kind are refused BY NAME,
 *     with nothing staged and nothing installed;
 *   - the resolved kind's OWN validator runs BEFORE any mutation, and a package
 *     it rejects stages no snapshot and installs nothing;
 *   - a preview-to-install byte swap is refused.
 */
import { once } from "node:events";
import * as tar from "tar";
import { describe, expect, it, vi } from "vitest";

import { buildStoredZip } from "@cinatra-ai/agents/upload-archive";
import {
  checkSuppliedPackageLicense,
  installSuppliedArchivePackage,
  prepareSuppliedArchiveSnapshot,
  previewSuppliedArchive,
  validateSuppliedPackageForKind,
} from "@/lib/archive-supplied-install";
import { makeTestSuppliedInstallPipelineDeps } from "@/lib/extension-install-pipeline-deps";
import { createConnectorExtensionHandler } from "@cinatra-ai/extensions/connector-handler";
import { createArtifactExtensionHandler } from "@cinatra-ai/extensions/artifact-handler";

const OAS = JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", name: "A" });

function zipFor(kind: string, license: string | null = "MIT"): ArrayBuffer {
  const manifest: Record<string, unknown> = {
    name: `@acme/thing-${kind}`,
    version: "1.0.0",
    ...(license === null ? {} : { license }),
    cinatra: { kind },
  };
  const files: { name: string; content: string }[] = [];
  if (kind === "agent") {
    files.push({ name: "cinatra/oas.json", content: OAS });
  } else if (kind === "skill") {
    files.push({ name: "skills/one/SKILL.md", content: "---\nname: one\n---\nbody" });
  } else if (kind === "connector") {
    (manifest.cinatra as Record<string, unknown>).serverEntry = "dist/server.js";
    files.push({ name: "dist/server.js", content: "export function register() {}" });
  } else if (kind === "artifact") {
    files.push({ name: "cinatra/artifact.json", content: JSON.stringify({ accepts: [] }) });
  }
  files.unshift({ name: "package.json", content: JSON.stringify(manifest) });
  const bytes = buildStoredZip(files);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function zipWith(manifest: unknown, extra: { name: string; content: string }[] = []): ArrayBuffer {
  const bytes = buildStoredZip([
    { name: "package.json", content: JSON.stringify(manifest) },
    ...extra,
  ]);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** Deps whose store dir reports back exactly the digest the caller declared. */
function depsAgreeingWithDigest(digest: string, over: Record<string, unknown> = {}) {
  return makeTestSuppliedInstallPipelineDeps({
    treeDigest: digest,
    ...over,
  } as never);
}

describe("supplied package license files", () => {
  function check(license: string | undefined, ...names: string[]) {
    const entries = new Map<string, Uint8Array>();
    for (const name of names) entries.set(name, Buffer.from("Terms"));
    entries.set("package.json", Buffer.from(JSON.stringify({ license })));
    return checkSuppliedPackageLicense(entries);
  }

  // Before the fix, writing the unrelated file fails with ENAMETOOLONG.
  it("accepts a licensed package with an unrelated 256-character name", async () => {
    await expect(check("MIT", "x".repeat(256))).resolves.toBeUndefined();
  });

  // Before the fix, ENAMETOOLONG masks the missing license.
  it("reports a missing license despite an unrelated 256-character name", async () => {
    await expect(check(undefined, "x".repeat(256))).rejects.toMatchObject({ reason: "missing" });
  });

  // Before the fix, the invalid path error exposes the temporary directory.
  it("returns only a fixed message when writing a named license file fails", async () => {
    await expect(check("SEE LICENSE IN a\u0000b", "a\u0000b")).rejects.toMatchObject({
      message: "The package license could not be checked. Try again.",
    });
  });

  // Already passed before the fix because every top-level file was written.
  it("accepts the file named by SEE LICENSE IN", async () => {
    await expect(check("SEE LICENSE IN TERMS.txt", "TERMS.txt")).resolves.toBeUndefined();
  });

  // Before the fix, the second exclusive write fails only on a case-insensitive disk.
  it("skips unrelated files whose names differ only in case", async () => {
    await expect(check("MIT", "README", "readme")).resolves.toBeUndefined();
  });

  // Already passed before the fix because nested files were skipped.
  it("does not count a LICENSE directory as license text", async () => {
    await expect(check("UNLICENSED", "LICENSE/x")).rejects.toMatchObject({ reason: "no-text" });
  });

  // Already passed before the fix because the detector saw an empty directory.
  it("reports a missing license for an empty entry map", async () => {
    await expect(checkSuppliedPackageLicense(new Map())).rejects.toMatchObject({ reason: "missing" });
  });
});

describe("the File road reads every live kind (criteria 1, 2)", () => {
  it("accepts a licensed package.json with a leading UTF-8 byte order mark", async () => {
    const manifest = "\uFEFF" + JSON.stringify({ name: "@acme/a", version: "1.0.0", license: "MIT" });
    const entries = new Map([["package.json", Buffer.from(manifest)]]);
    const outcome = await checkSuppliedPackageLicense(entries).catch((error: unknown) => error);
    expect(outcome).toBeUndefined();
  });

  for (const kind of ["agent", "skill", "connector", "artifact"] as const) {
    // red-first-expect: instead of rejecting
    it(`refuses a ${kind} without a license at preview and preparation`, async () => {
      const archive = zipFor(kind, null);
      const stageSnapshot = vi.fn(async () => "never.tgz");
      const refusal = { reason: "missing", message: expect.stringContaining("package.json names no license") };
      await expect(previewSuppliedArchive(archive)).rejects.toMatchObject(refusal);
      await expect(
        prepareSuppliedArchiveSnapshot({ archive, stageSnapshot, resolveValidator: async () => null }),
      ).rejects.toMatchObject(refusal);
      expect(stageSnapshot).not.toHaveBeenCalled();
    });

    it(`resolves a ${kind} archive and produces local provenance over its digest`, async () => {
      const preview = await previewSuppliedArchive(zipFor(kind));
      expect(preview.kind).toBe(kind);
      expect(preview.packageName).toBe(`@acme/thing-${kind}`);
      expect(preview.provenance.type).toBe("local");
      expect(preview.provenance.contentDigest).toBe(preview.contentDigest);
      expect(preview.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    });
  }
});

describe("the File road's refusals leave nothing written (criteria 1, 3)", () => {
  it("names the missing license file even when a nested copy exists", async () => {
    const archive = zipWith(
      { name: "@acme/a", version: "1.0.0", license: "SEE LICENSE IN TERMS.txt", cinatra: { kind: "skill" } },
      [{ name: "SKILL.md", content: "# A" }, { name: "docs/TERMS.txt", content: "Terms" }],
    );
    await expect(previewSuppliedArchive(archive)).rejects.toMatchObject({
      reason: "no-text",
      message: expect.stringContaining("TERMS.txt"),
    });
  });

  it("refuses the retired workflow kind by name", async () => {
    await expect(previewSuppliedArchive(zipWith({ name: "@acme/w", version: "1.0.0", cinatra: { kind: "workflow" } }))).rejects.toThrow(
      /retired extension kind/,
    );
  });

  it("refuses an archive that declares no kind", async () => {
    await expect(previewSuppliedArchive(zipWith({ name: "@acme/w", version: "1.0.0" }))).rejects.toThrow(
      /declares no cinatra\.kind/,
    );
  });

  it("stages nothing when the archive is refused", async () => {
    const stageSnapshot = vi.fn(async () => "never.tgz");
    await expect(
      installSuppliedArchivePackage(
        { archive: zipWith({ name: "@acme/w", version: "1.0.0", cinatra: { kind: "workflow" } }), stageSnapshot },
        depsAgreeingWithDigest("0".repeat(64)),
      ),
    ).rejects.toThrow(/retired extension kind/);
    expect(stageSnapshot).not.toHaveBeenCalled();
  });
});

describe("the kind's own validator runs before any mutation (criterion 4)", () => {
  it("refuses when the kind's validator rejects, and stages nothing", async () => {
    const stageSnapshot = vi.fn(async () => "never.tgz");
    const resolveValidator = async () => async () => ({
      valid: false,
      errors: ["package name does not match the kind-at-end convention"],
    });
    await expect(
      installSuppliedArchivePackage(
        { archive: zipFor("artifact"), stageSnapshot, resolveValidator },
        depsAgreeingWithDigest("0".repeat(64)),
      ),
    ).rejects.toThrow(/did not pass the artifact validator/);
    expect(stageSnapshot).not.toHaveBeenCalled();
  });

  it("reports honestly when a kind declares no validator", async () => {
    const outcome = await validateSuppliedPackageForKind({
      kind: "agent",
      packageJson: JSON.stringify({ name: "@acme/a", cinatra: { kind: "agent" } }),
      resolveValidator: async () => null,
    });
    expect(outcome.ran).toBe(false);
  });

  it("runs the validator on the parsed manifest, never on package code", async () => {
    const seen: unknown[] = [];
    await validateSuppliedPackageForKind({
      kind: "connector",
      packageJson: JSON.stringify({ name: "@acme/x-connector", cinatra: { kind: "connector" } }),
      resolveValidator: async () => async (spec) => {
        seen.push(spec);
        return { valid: true };
      },
    });
    expect(seen).toEqual([{ name: "@acme/x-connector", cinatra: { kind: "connector" } }]);
  });
});

describe("the kind comes from the archive's manifest, never from the name ending (cinatra#5466)", () => {
  // The real kind handlers' validators, as the product's resolver hands them out.
  const realValidator = async (kind: string) => {
    const handler =
      kind === "connector" ? createConnectorExtensionHandler() : kind === "artifact" ? createArtifactExtensionHandler() : null;
    if (!handler?.validate) return null;
    const validate = handler.validate.bind(handler);
    return async (spec: unknown) => (await validate(spec)) as { valid: boolean; errors?: string[] };
  };
  const madeUp = {
    connector: { cinatra: { kind: "connector", serverEntry: "dist/server.js" } },
    artifact: { cinatra: { kind: "artifact", artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } } } },
  } as const;

  for (const kind of ["connector", "artifact"] as const) {
    for (const name of [`@example-org/vellith-${kind === "connector" ? "artifact" : "connector"}`, "@example-org/vellith"]) {
      it(`reads ${name} as the ${kind} its manifest declares and passes the ${kind} validator`, async () => {
        const preview = await previewSuppliedArchive(
          zipWith({ name, version: "1.0.0", license: "MIT", ...madeUp[kind] }, [{ name: "dist/server.js", content: "export function register() {}" }]),
        );
        expect({ kind: preview.kind, packageName: preview.packageName }).toEqual({ kind, packageName: name });
        // A refusal is kept as its message, so a refused name shows the
        // validator's own reason in the comparison below.
        const outcome = await validateSuppliedPackageForKind({
          kind: preview.kind,
          packageJson: preview.packageJson,
          resolveValidator: realValidator,
        }).then(
          (verdict) => verdict,
          (error: unknown) => ({ refused: error instanceof Error ? error.message : String(error) }),
        );
        expect(outcome).toEqual({ ran: true });
      });
    }
  }

  it("still refuses a hostile entry of a made-up package before its manifest is read", async () => {
    const manifest = { name: "@example-org/vellith", version: "1.0.0", ...madeUp.connector };
    await expect(
      previewSuppliedArchive(zipWith(manifest, [{ name: "../evil.js", content: "x" }])),
    ).rejects.toThrow(/traverses out of the archive root/);
    await expect(
      previewSuppliedArchive(zipWith(manifest, [{ name: "/etc/passwd", content: "x" }])),
    ).rejects.toThrow(/is an absolute path/);
  });

  it("refuses a made-up package whose manifest declares another kind than the validator serves", async () => {
    await expect(
      validateSuppliedPackageForKind({
        kind: "connector",
        packageJson: JSON.stringify({ name: "@example-org/vellith-connector", cinatra: { kind: "artifact" } }),
        resolveValidator: realValidator,
      }),
    ).rejects.toThrow(/did not pass the connector validator: package\.json must declare `cinatra\.kind: "connector"`/);
  });
});

describe("the File road feeds leg 1's pipeline entry (criteria 18, 20)", () => {
  it.each(["BUSL-1.1", "UNLICENSED", "MIT OR Apache-2.0", "Acme Terms", "SEE LICENSE IN TERMS", "GPL-3.0-only"])(
    "preserves %s without requiring acknowledgement",
    async (license) => {
      const terms = { name: license === "UNLICENSED" ? "LICENSE" : "TERMS", content: "Acme terms\r\n" };
      const archive = zipWith(
        { name: "@acme/a", version: "1.0.0", license, cinatra: { kind: "skill" } },
        [{ name: "SKILL.md", content: "# A" }, terms],
      );
      const prepared = await prepareSuppliedArchiveSnapshot({
        archive,
        resolveValidator: async () => null,
        stageSnapshot: async (digest) => `${digest}.tgz`,
      });
      expect(JSON.parse(prepared.package.packageJson).license).toBe(license);
      const chunks: Buffer[] = [];
      const reader = tar.t({
        onReadEntry(entry) {
          if (entry.path === `package/${terms.name}`) entry.on("data", (chunk) => chunks.push(chunk));
        },
      });
      const done = once(reader, "end");
      reader.end(Buffer.from(prepared.tarball));
      await done;
      expect(Buffer.concat(chunks)).toEqual(Buffer.from(terms.content));
    },
  );

  it("installs a skill archive with honest local provenance and a staged snapshot", async () => {
    const preview = await previewSuppliedArchive(zipFor("skill"));
    const recorded: Record<string, unknown>[] = [];
    const outcome = await installSuppliedArchivePackage(
      {
        archive: zipFor("skill"),
        orgId: null,
        stageSnapshot: async (digest) => `${digest}.tgz`,
        resolveValidator: async () => null,
      },
      depsAgreeingWithDigest(preview.contentDigest, {
        recordSuppliedProvenance: async (write: Record<string, unknown>) => {
          recorded.push(write);
        },
      }),
    );
    expect(outcome.result.installed).toBe(true);
    expect(outcome.package.provenance).toEqual({
      type: "local",
      path: `${preview.contentDigest}.tgz`,
      contentDigest: preview.contentDigest,
    });
    expect(recorded).toHaveLength(1);
    expect((recorded[0] as { provenance: { type: string } }).provenance.type).toBe("local");
  });

  it("refuses a preview-to-install byte swap before any write", async () => {
    const stageSnapshot = vi.fn(async () => "never.tgz");
    await expect(
      installSuppliedArchivePackage(
        {
          archive: zipFor("artifact"),
          expectedContentDigest: "c".repeat(64),
          stageSnapshot,
          resolveValidator: async () => null,
        },
        depsAgreeingWithDigest("c".repeat(64)),
      ),
    ).rejects.toThrow(/is not the digest of the bytes that arrived/);
    expect(stageSnapshot).not.toHaveBeenCalled();
  });
});

describe("the read SAYS which generated wrapper folder it stripped (cinatra#3204)", () => {
  const skill = {
    name: "@acme/thing-skill",
    version: "1.0.0",
    license: "MIT",
    cinatra: { kind: "skill" },
  };

  it("reports the root folder a downloaded archive was generated under", async () => {
    const bytes = buildStoredZip([
      { name: "thing-main/package.json", content: JSON.stringify(skill) },
      { name: "thing-main/skills/one/SKILL.md", content: "---\nname: one\n---\nbody" },
    ]);
    const preview = await previewSuppliedArchive(bytes, { unwrapGeneratedRootFolder: true });
    expect(preview.generatedRootFolder).toBe("thing-main");
    expect(preview.packageName).toBe("@acme/thing-skill");
  });

  it("reports nothing when no wrapper folder was stripped", async () => {
    const preview = await previewSuppliedArchive(
      buildStoredZip([
        { name: "package.json", content: JSON.stringify(skill) },
        { name: "skills/one/SKILL.md", content: "---\nname: one\n---\nbody" },
      ]),
      { unwrapGeneratedRootFolder: true },
    );
    expect(preview.generatedRootFolder).toBeUndefined();
  });
});
