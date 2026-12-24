// Which extensions are FIRST-PARTY (cinatra#6790): the one rule behind the
// reserved host capabilities of the extension port.
//
// The rule is a proof, not a road. A package is first-party when BOTH hold:
//
//   1. its NAME is on the committed list: the two lock files at the repository
//      root, which name every extension Cinatra publishes. The list is the same
//      in every image; what an image happens to hold does not change it;
//   2. its BYTES are proven to come from Cinatra. Two proofs exist:
//        - "image": the code is compiled into the host image;
//        - "marketplace": the trust classifier admitted the install, it came
//          from the deployment's marketplace registry, which reserves the names,
//          its record carries the store's mark that the content hash is the
//          archive's own (`TrustVerdict.origin`), and that hash was taken again
//          right before the import (`loadedTreeIs`, extension-package-store).
//
// Everything else carries no proof, so it is not first-party whatever its name
// is. A signature alone is no such proof: every key a deployment trusts may sign
// any name. A caller that states no origin gets the same answer (fail closed).

import requiredLock from "../../cinatra-required-extensions.lock.json";
import devLock from "../../cinatra-dev-extensions.lock.json";
import type { ExtensionCodeOrigin } from "@/lib/extension-trust";

const FIRST_PARTY_NAMES: ReadonlySet<string> = new Set(
  [...requiredLock.packages, ...devLock.packages].map((entry) => entry.packageName),
);

/** Whether `packageName`, loaded from `codeOrigin`, is first-party (rule above). */
export function isFirstPartyExtension(
  packageName: string,
  codeOrigin: ExtensionCodeOrigin | null | undefined,
): boolean {
  if (codeOrigin !== "image" && codeOrigin !== "marketplace") return false;
  return FIRST_PARTY_NAMES.has(packageName);
}
