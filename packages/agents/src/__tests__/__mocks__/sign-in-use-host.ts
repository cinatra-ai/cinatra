// Sandbox stub for the host reader behind the sign-in refusal. The real module
// reads the capability registry and the auth store, which this package's vitest
// sandbox does not reach. No package supplies a sign-in method here; the tests
// of the refusal `vi.mock` this specifier.
export async function countPeopleWhoOnlySignInThrough(): Promise<number> {
  return 0;
}
