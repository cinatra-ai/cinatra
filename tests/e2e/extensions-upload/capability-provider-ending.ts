// THE ENDING OF THE CAPABILITY-PROVIDER CELL, BY A STATED TABLE (cinatra#5057).
//
// The cell (upload-any-kind.spec.ts, "a made-up connector's email provider is
// offered by the email routing picker") knows two facts after the upload:
//
//   U  what the upload screen did: `refused` (an error toast), `installed`
//      (the connector's setup surface), or `neither` within the wait;
//   S  what the package's settings page shows afterwards, before any clean-up:
//      `not-found` (no install row), `active` (a row, its Archive action live),
//      or `archived` (a row whose Archive action reads "Already archived").
//
// and, when U is `installed`, whether the routing picker offered the provider.
//
//   row  U          S          ending
//   1    refused    not-found  today's path: the point fails as listed; a refused
//                              install leaves nothing behind; nothing to clean
//   2    refused    active     a partial install: archive the row, then FAIL
//                              "the upload screen refused the install but a row
//                              was left" (a hard failure, never the listed one)
//   3    installed  active     provider offered: the point holds, or is "now
//                              PASSES" while listed; archive, then the picker
//                              must no longer carry the provider
//   4    installed  active     provider NOT offered: the point reports its own
//                              failure; archive, then the same absence check
//   5    neither    not-found  the point reports its own failure; nothing to clean
//   5    neither    active     archive, and FAIL "a row exists without a visible
//                              install result"
//   -    installed  not-found  FAIL: an installed connector has no settings page
//   -    installed  archived   FAIL: an install the screen just made reads archived
//   -    refused or neither,   clean: a row this cell's earlier attempt archived
//        archived              (only possible when the run tag is fixed through
//                              E2E_UPLOAD_RUN_TAG; see the spec's RUN_TAG)
//
// Pure: it reads nothing and drives nothing; the spec acts on its answer.

export type UploadOutcome = "refused" | "installed" | "neither";
export type SettingsState = "not-found" | "active" | "archived";

export type CapabilityProviderEnding = {
  /** The table's row (1 to 5), or "-" for the rows that are faults on their own. */
  row: "1" | "2" | "3" | "4" | "5" | "-";
  /** Archive the made-up connector, then check the routing picker no longer carries it. */
  archive: boolean;
  /** Hard failures of the table itself, raised beside the point's own verdict. */
  failures: string[];
};

export function decideCapabilityProviderEnding(input: {
  packageName: string;
  upload: UploadOutcome;
  settings: SettingsState;
  /** Whether the routing picker offered the provider; null when it was not read. */
  offered: boolean | null;
}): CapabilityProviderEnding {
  const { packageName, upload, settings, offered } = input;
  if (upload === "installed") {
    if (settings === "not-found") {
      return {
        row: "-",
        archive: false,
        failures: [`the upload screen installed ${packageName} but its settings page answers not found`],
      };
    }
    if (settings === "archived") {
      return {
        row: "-",
        archive: false,
        failures: [`the upload screen installed ${packageName} but its settings page reads it archived`],
      };
    }
    return { row: offered === true ? "3" : "4", archive: true, failures: [] };
  }
  // A row this cell's earlier attempt archived is the clean state it left.
  if (settings === "archived") return { row: "-", archive: false, failures: [] };
  if (upload === "refused") {
    if (settings === "not-found") return { row: "1", archive: false, failures: [] };
    return {
      row: "2",
      archive: true,
      failures: [`the upload screen refused the install but a row was left: ${packageName}`],
    };
  }
  if (settings === "not-found") return { row: "5", archive: false, failures: [] };
  return {
    row: "5",
    archive: true,
    failures: [`a row exists for ${packageName} without a visible install result`],
  };
}

/** One error for every failure the cell collected, or null when there is none. */
export function collectedFailure(failures: readonly string[]): Error | null {
  if (failures.length === 0) return null;
  if (failures.length === 1) return new Error(failures[0]);
  return new Error(
    `${failures.length} failures:\n${failures.map((f, i) => `  ${i + 1}. ${f}`).join("\n")}`,
  );
}
