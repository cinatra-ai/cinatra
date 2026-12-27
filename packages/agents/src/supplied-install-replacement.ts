import "server-only";

// AN UPLOADED PACKAGE OVER ANOTHER INSTALLED VERSION OF IT (cinatra#5567).
//
// NOT a "use server" module: the only caller is the install road, after
// `requireAdminSession`. It decides what an upload does to an installation the
// person can reach: nothing (no other version there), a plain refusal, or a
// question. It writes nothing.
//
// THE ANSWER IS BOUND to the uploaded bytes and to the version that was
// installed when the person was asked. The road decides twice, before anything
// is written and again under the install lock, and asks again when either moved.

import type { InstalledExtension } from "@cinatra-ai/extensions/canonical-types";

export type SuppliedReplacement = {
  installedVersion: string;
  contentDigest: string;
};

export type SuppliedReplacementQuestion = SuppliedReplacement & {
  uploadedVersion: string;
};

export type SuppliedReplacementDecision =
  | { answer: "install" }
  | { answer: "refuse"; error: string }
  | { answer: "ask"; question: SuppliedReplacementQuestion }
  | { answer: "replace"; row: InstalledExtension };

export async function decideSuppliedReplacement(input: {
  kind: string;
  packageName: string;
  version: string;
  contentDigest: string;
  orgId: string;
  /** The anchor the chosen scope installs at; the row there is meant first. */
  rowOwnership: { organizationId: string | null; ownerLevel: string };
  confirmed?: SuppliedReplacement;
}): Promise<SuppliedReplacementDecision> {
  const { packageName, version, confirmed } = input;
  const row = await readInstalledRow(input);
  if (!row) {
    return confirmed
      ? {
          answer: "refuse",
          error: `${packageName} ${confirmed.installedVersion} is no longer installed, so nothing was replaced. Press Install now to install ${version}.`,
        }
      : { answer: "install" };
  }

  const { currentVersionOfRow, isSuppliedDigestSource } = await import("@cinatra-ai/extensions/canonical-types");
  const installedVersion = currentVersionOfRow(row) ?? "0.0.0";
  if (!isSuppliedDigestSource(row.source)) {
    return {
      answer: "refuse",
      error: `${packageName} ${installedVersion} was not installed from an uploaded package, so an upload cannot replace it. Update it where it was installed from, or uninstall it first.`,
    };
  }
  if (row.kind !== input.kind) {
    return {
      answer: "refuse",
      error: `${packageName} is installed as another kind of extension (${row.kind}), so this package cannot replace it. Uninstall it first.`,
    };
  }
  if (installedVersion === version) {
    return confirmed
      ? {
          answer: "refuse",
          error: `${packageName} ${version} is already installed, so nothing was replaced.`,
        }
      : { answer: "install" };
  }

  const { comparePluginVersions } = await import("@cinatra-ai/registries/src/version-compare");
  if (comparePluginVersions(installedVersion, version) === "installed-newer") {
    return {
      answer: "refuse",
      error: `${packageName} ${installedVersion} is installed and is newer than ${version}. An older version may not read what the newer one stored, so it does not replace it. Uninstall ${installedVersion} first if you want ${version}.`,
    };
  }
  // The flow runtime keeps a started run's conversation with the version that
  // started it, and drops it when the new version is loaded.
  const unfinished = row.kind === "agent" ? await countUnfinishedRuns(packageName) : 0;
  if (unfinished > 0) {
    return {
      answer: "refuse",
      error: `${unfinished === 1 ? "1 run" : `${unfinished} runs`} of ${packageName} ${
        unfinished === 1 ? "is" : "are"
      } still working or waiting and would be lost. Finish or stop ${
        unfinished === 1 ? "it" : "them"
      }, then replace ${installedVersion} with ${version}.`,
    };
  }

  if (
    confirmed?.installedVersion === installedVersion &&
    confirmed.contentDigest === input.contentDigest
  ) {
    return { answer: "replace", row };
  }
  return {
    answer: "ask",
    question: { installedVersion, uploadedVersion: version, contentDigest: input.contentDigest },
  };
}

/**
 * The live installation this upload would meet: the one at the chosen scope, else
 * the one the person's organization uses (its own, or the workspace's). The
 * version inside the application image is not one: an upload goes over it as
 * before. A registry installation of the SAME version is left to the install road.
 */
async function readInstalledRow(input: {
  packageName: string;
  version: string;
  orgId: string;
  rowOwnership: { organizationId: string | null; ownerLevel: string };
}): Promise<InstalledExtension | null> {
  const { readInstalledExtensionsByPackageName } = await import(
    "@cinatra-ai/extensions/canonical-store"
  );
  const { currentVersionOfRow, isSuppliedDigestSource } = await import("@cinatra-ai/extensions/canonical-types");
  const { rowOwnership, orgId } = input;
  const live = (await readInstalledExtensionsByPackageName(input.packageName)).filter(
    (row) =>
      (row.status === "active" || row.status === "locked") &&
      row.isDefault !== false &&
      row.source?.type !== "bundled" &&
      (row.organizationId === orgId ||
        (row.organizationId === null && row.ownerLevel === "workspace")) &&
      (isSuppliedDigestSource(row.source) || (currentVersionOfRow(row) ?? "0.0.0") !== input.version),
  );
  return (
    live.find(
      (row) =>
        row.organizationId === rowOwnership.organizationId &&
        row.ownerLevel === rowOwnership.ownerLevel,
    ) ??
    live[0] ??
    null
  );
}

/** Runs of the agent that have started and not ended. A run that has no
 *  conversation in the flow runtime yet (its form is open, or its time has not
 *  come) loses nothing: it starts with the new version. */
async function countUnfinishedRuns(packageName: string): Promise<number> {
  const { and, eq, inArray, isNotNull, or, sql } = await import("drizzle-orm");
  const { db } = await import("./db");
  const { agentRuns, agentTemplates } = await import("./schema");
  const [row] = await db
    .select({ count: sql<number>`cast(count(*) as int)` })
    .from(agentRuns)
    .innerJoin(agentTemplates, eq(agentTemplates.id, agentRuns.templateId))
    .where(
      and(
        eq(agentTemplates.packageName, packageName),
        or(
          inArray(agentRuns.status, ["queued", "running", "waiting_trigger"]),
          and(eq(agentRuns.status, "pending_approval"), isNotNull(agentRuns.a2aContextId)),
        ),
      ),
    );
  return row?.count ?? 0;
}
