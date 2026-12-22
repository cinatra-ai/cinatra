// cinatra#6400 — the publish record of a version an administrator's publish
// tool sent to the private destination (`artifact_source_publish`,
// `skill_source_publish`, `agent_registry_publish`), as `agent_source_publish`
// records its own: the listing then shows that version and the installers take
// its bytes. The caller writes it only for a version the registry did not hold
// before (a held version's bytes may be someone else's), with the integrity the
// publisher computed over the exact tarball it sent, after its own checks.
//
// The record is written once per name and version, so a record of other bytes
// (a version deleted and published again, a replaced registry) stays and is
// reported; it is never replaced silently. A failure promises nothing about the
// listing: on the marketplace's host the rule does not filter at all.

export type OwnRegistryPublishRecordFailure = {
  error: string;
  code: "publish_record_failed" | "publish_record_conflict";
  packageName: string;
  packageVersion: string;
  published: true;
};

/** Record the publish and read it back: null when the record holds exactly these bytes, else the tool's failure. */
export async function recordOwnRegistryPublish(input: {
  packageName: string;
  packageVersion: string;
  integrity: string;
}): Promise<OwnRegistryPublishRecordFailure | null> {
  const { packageName, packageVersion, integrity } = input;
  const what = `${packageName}@${packageVersion}`;
  const failed = (code: OwnRegistryPublishRecordFailure["code"], error: string): OwnRegistryPublishRecordFailure => ({
    error,
    code,
    packageName,
    packageVersion,
    published: true,
  });
  let stored: string | null;
  try {
    const { recordInstanceLocalPublish, readInstanceLocalPublishIntegrity } = await import("@/lib/extension-trust-config");
    await recordInstanceLocalPublish({ packageName, version: packageVersion, integrity });
    stored = await readInstanceLocalPublishIntegrity(packageName, packageVersion);
  } catch (recordErr) {
    return failed(
      "publish_record_failed",
      `${what} was published, but its publish record could not be written ` +
        `(${recordErr instanceof Error ? recordErr.message : String(recordErr)}). ` +
        "Fix the cause, then publish the package again under a new version.",
    );
  }
  const { sha512SriMatchesRecord } = await import("@cinatra-ai/registries");
  if (!sha512SriMatchesRecord(stored, integrity)) {
    return failed(
      "publish_record_conflict",
      `${what} was published, but this instance already recorded other bytes for that name and version ` +
        "(the version was published before, then deleted or replaced). The record is kept, so this instance " +
        "does not take the new bytes as its own publish. Publish the package again under a new version.",
    );
  }
  return null;
}
