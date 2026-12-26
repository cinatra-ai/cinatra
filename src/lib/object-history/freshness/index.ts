// Freshness module public surface.

export {
  freshnessAllowsRestore,
  getFreshnessAdapter,
  listFreshnessAdapters,
  registerFreshnessAdapter,
  type FreshnessAdapter,
  type FreshnessState,
} from "./contract";

export {
  resolveExternalFreshness,
  resolveEventFreshness,
} from "./resolve";

// Change-set freshness probe.
export {
  freshnessCheckForChangeSet,
  type ChangeSetFreshnessResult,
} from "./check-change-set";
