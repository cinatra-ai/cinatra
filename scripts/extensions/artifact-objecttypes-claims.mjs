// Generation-time validation of `cinatra.artifact.objectTypes` claims
// (cinatra#1432). The rules live in the shared conformance rules (cinatra#3828),
// so an extension's own repository meets the same verdict as the generator.
export {
  CLAIMED_OBJECT_TYPE_ID_RE,
  claimedTypeRegisteringPackage,
  validateArtifactObjectTypeClaims,
} from "../../packages/extensions/check/src/conformance-rules.mjs";
