import { signInUseSentence } from "./removal-failure";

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

export async function assertNobodyOnlySignsInThrough(
  packageName: string,
  op: "archive" | "uninstall" | "force_delete" | "purge",
  installationId?: string,
): Promise<void> {
  let people: number;
  try {
    const host = await import("@/lib/sign-in-use-host");
    people = await host.countPeopleWhoOnlySignInThrough(packageName, installationId);
  } catch (error) {
    console.error("[sign-in-use]", op, packageName, error);
    throw new SignInUseCheckError(packageName, op);
  }
  if (people > 0) throw new SignInMethodInUseError(packageName, op, people);
}
