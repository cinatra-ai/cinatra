// An extension that the sign-in page needs is not removed while somebody would be
// locked out by it.
//
// `assertNoLockedCanonicalRow` asks this on every removal road (archive,
// uninstall, force delete, purge, registry removal). An update is not refused.
// Core names no package: whether the sign-in page needs one is read from the
// client it registered and from the accounts.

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

/** The people who can sign in only through this package. Rejects when that
 * cannot be read. Loaded when asked: the host reader pulls in the auth store. */
export async function countPeopleWhoOnlySignInThrough(packageName: string): Promise<number> {
  const host = await import("@/lib/sign-in-use-host");
  return host.countPeopleWhoOnlySignInThrough(packageName);
}

export async function assertNobodyOnlySignsInThrough(packageName: string, op: string): Promise<void> {
  const people = await countPeopleWhoOnlySignInThrough(packageName);
  if (people > 0) throw new SignInMethodInUseError(packageName, op, people);
}
