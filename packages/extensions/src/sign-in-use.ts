// Row-only removals check the methods lost with that installation.
// Package teardown checks all live installations, including those registered
// only in another process. An unreadable answer stops the removal.
// Archive and uninstall ask once they know the installation. Package-wide
// removals ask in assertNoLockedCanonicalRow. Undoing an install also asks.
// Every road that changes an installation asks while it has the lifecycle lock,
// so the second of two removals sees the result of the first.

import { signInUseSentence } from "./removal-failure";

/** Carries a stable `code` and the number, so `classifyRemovalFailure` reads it
 * across a package boundary, as it reads the other refusals. */
export class SignInMethodInUseError extends Error {
  readonly code = "SIGN_IN_METHOD_IN_USE";
  constructor(
    packageName: string,
    op: string,
    readonly people: number,
  ) {
    super(`Cannot ${op} ${packageName}. ${signInUseSentence(people)}`);
    this.name = "SignInMethodInUseError";
  }
}

export class SignInUseCheckError extends Error {
  readonly code = "SIGN_IN_USE_CHECK_FAILED";
  constructor(packageName: string, op: string) {
    super(`Cannot ${op} ${packageName}. We could not check whether anyone needs this extension to sign in. Nothing was changed. Please try again.`);
    this.name = "SignInUseCheckError";
  }
}

export async function countPeopleWhoOnlySignInThrough(
  packageName: string,
  installationId?: string,
  op = "archive",
): Promise<number> {
  try {
    const host = await import("@/lib/sign-in-use-host");
    return await host.countPeopleWhoOnlySignInThrough(packageName, installationId);
  } catch (error) {
    console.error("[sign-in-use]", op, packageName, error);
    throw new SignInUseCheckError(packageName, op);
  }
}

export async function assertNobodyOnlySignsInThrough(
  packageName: string,
  op: string,
  installationId?: string,
): Promise<void> {
  const people = await countPeopleWhoOnlySignInThrough(packageName, installationId, op);
  if (people > 0) throw new SignInMethodInUseError(packageName, op, people);
}

export async function assertNobodyOnlySignsInThroughInstallation(
  row: { id: string; packageName: string },
  op: string,
): Promise<void> {
  await assertNobodyOnlySignsInThrough(row.packageName, op, row.id);
}
