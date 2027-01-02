// The provider connection BOOTSTRAPS FROM THE ENVIRONMENT at boot.
//
// A deployment already materializes the provider credential into the instance
// ENVIRONMENT as `OPENAI_API_KEY`. The assistant, however, reads its key only
// through its connector, which stores it SEALED in its own settings — so on
// every fresh deployment a human had to re-type a key the host was already
// holding. This phase closes that gap, once, at boot.
//
// WHAT IT DOES — and, as deliberately, what it does not:
//
//  - THE CONNECTOR STORES THE KEY. The phase hands it to the surface's
//    `storeEnvironmentKey` (cinatra#5114), so the at-rest codec and the row are
//    the ones the connector's own save writes. Core keeps no row of its own.
//  - IT COMPLETES THE STEP THROUGH THE SAME MACHINE. `beginSetupProviderClaim`
//    + `commitSetupProviderClaim` are what the wizard's Continue drives, and a
//    bootstrap that only stored the key would still read INCOMPLETE: the step's
//    derivation asks for a COMMITMENT, not for a key. So the record is written
//    by the machine, under its fence, exactly as an operator's run would.
//  - THE SAVED KEY WINS. When the connector already holds a key, the environment
//    is ignored. A key an operator rotated in the interface, or one this host's
//    environment never had, must not be silently replaced by whatever value a
//    deployment still carries. `CINATRA_PROVIDER_BOOTSTRAP_ROTATE=true` is the
//    explicit, logged opt-out, and it replaces ONCE per process. A saved key
//    that cannot be read is still a saved key and still wins: the connector
//    decides that from the stored row.
//  - A ROTATION KEEPS THE STEP COMPLETE. Replacing changes the credential, and
//    the step's derivation compares the live credential's fingerprint against
//    the one the commitment stored — so a replacement that left the commitment alone
//    would report the model step INCOMPLETE on an instance that was complete a
//    moment earlier. The rotate path therefore refreshes the stored fingerprint
//    through the machine's own byte-equal CAS.
//  - AN INTERRUPTED BOOTSTRAP RESUMES. The key and the commitment are two
//    writes; a crash or a refusal between them leaves a saved key and no
//    commitment, and the saved-key-wins rule would then skip forever. So when
//    the sealed row holds THIS environment's value and no commitment exists, the
//    next boot finishes the half-done job. A row holding any OTHER value is an
//    operator's, and their unfinished wizard stays theirs.
//  - `OPENAI_API_KEY` STAYS IN THE ENVIRONMENT (decision, recorded here because
//    this is the phase that now also reads it): the knowledge-graph indexer
//    resolves that same variable directly for its legacy path, and that read is
//    unrelated to the sealed connection row. Consuming a variable is not owning
//    it — clearing it here would break the indexer and buy nothing, since the
//    value is in the process environment either way.
//
// POLICY `retryable`: a bootstrap that cannot run is never a reason to fail a
// deploy. Every refusal path leaves the instance exactly as the wizard would
// find it and simply retries on the next boot.
//
// SECRETS: this module never logs, returns or records the key VALUE. It narrates
// only THAT a bootstrap happened, and a failure carries the error CLASS only.
//
// Deliberately NOT importing "server-only": unit tests import the phase list.

import type { BootPhase } from "@/lib/boot/boot-phase";

/** The explicit opt-out that lets the environment overwrite a sealed row. */
export const PROVIDER_BOOTSTRAP_ROTATE_ENV = "CINATRA_PROVIDER_BOOTSTRAP_ROTATE";

/** The environment variables this phase reads. The key is REQUIRED; both ids are optional. */
export const PROVIDER_BOOTSTRAP_KEY_ENV = "OPENAI_API_KEY";
export const PROVIDER_BOOTSTRAP_PROJECT_ENV = "OPENAI_API_PROJECT";
export const PROVIDER_BOOTSTRAP_ORG_ENV = "OPENAI_API_ORG";

/** The provider whose connection `OPENAI_API_KEY` configures. */
const BOOTSTRAP_PROVIDER = "openai";

const LOG = "[provider-connection-bootstrap]";

/**
 * ONE re-seal per process. The rotate flag is a deployment-level instruction,
 * not a standing mode: a `retryable` phase that ran again in the same process
 * (or a future caller re-running the sequence) must not keep overwriting the
 * row, and must not re-narrate a rotation that already happened.
 */
let rotatedInThisProcess = false;

/** A present, non-blank environment value, or undefined. */
function envValue(name: string): string | undefined {
  const trimmed = process.env[name]?.trim();
  return trimmed ? trimmed : undefined;
}

/** The error's CLASS, for logs — never its message (a writer's message could quote input). */
function errorClass(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

async function liveCredentialFingerprint(): Promise<string | null> {
  const { readLiveCredentialFingerprint } = await import(
    "@/lib/llm-credential-fingerprint"
  );
  const live = await readLiveCredentialFingerprint(BOOTSTRAP_PROVIDER);
  return live.status === "readable" ? live.fingerprint : null;
}

/**
 * Complete the model setup step the way a wizard run leaves it: a COMMITMENT
 * recorded by the claim/commit machine, carrying the digest of the credential
 * that was just sealed.
 *
 * Never fatal. A record that already exists (a real wizard run, or a claim in
 * flight) is left to its owner — the machine refuses a claim over either by
 * design, and a bootstrap has no business fencing an operator out of their own
 * setup.
 */
async function completeModelSetupStep(options: {
  /**
   * A re-seal happened, so an EXISTING commitment now stores the fingerprint of
   * a credential that is gone. Refresh it, or the step this rotation was meant
   * to keep working reads incomplete on the next render.
   */
  refreshExistingCommitment: boolean;
}): Promise<void> {
  const {
    beginSetupProviderClaim,
    commitSetupProviderClaim,
    readSetupProviderCommitSnapshot,
    refreshCommittedCredentialFingerprint,
    releaseSetupProviderClaim,
  } = await import("@/lib/setup-provider-commit");

  const snapshot = readSetupProviderCommitSnapshot();
  const state = snapshot.state;
  if (state.kind !== "absent") {
    if (
      options.refreshExistingCommitment &&
      state.kind === "committed" &&
      state.commitment.provider === BOOTSTRAP_PROVIDER &&
      snapshot.raw !== null
    ) {
      const refreshed = refreshCommittedCredentialFingerprint({
        expectedRaw: snapshot.raw,
        commitment: state.commitment,
        credentialFingerprint: await liveCredentialFingerprint(),
      });
      console.log(
        `${LOG} the existing provider commitment's credential fingerprint was ` +
          `${refreshed ? "REFRESHED" : "left alone (a concurrent transition won)"} ` +
          `after the re-seal, so the model step stays complete.`,
      );
      return;
    }
    console.log(
      `${LOG} a setup provider record already exists (${state.kind}) — the model ` +
        `step's state stays its owner's.`,
    );
    return;
  }

  const credentialFingerprint = await liveCredentialFingerprint();

  const begun = beginSetupProviderClaim({
    provider: BOOTSTRAP_PROVIDER,
    // No human took this action, so no human is named on the record.
    actorId: null,
    startingCredentialFingerprint: credentialFingerprint,
  });
  if (!begun.ok) {
    console.warn(
      `${LOG} the setup provider record moved while bootstrapping (${begun.refusal}) — ` +
        `the model step is left to whoever holds it.`,
    );
    return;
  }

  const { updateDefaultLlmProviderAtBoot } = await import(
    "@/lib/admin/default-llm-provider-mutation"
  );
  const committed = await commitSetupProviderClaim({
    nonce: begun.claim.nonce,
    credentialFingerprint,
    // Honest in the record: this commitment was earned by a boot-time bootstrap,
    // not by an operator working through the wizard.
    provenance: "environment-bootstrap",
    writeAuditedDefault: (provider) => updateDefaultLlmProviderAtBoot({ provider }),
  });
  if (!committed.ok) {
    // Give the fence back on every refusal that could still be holding it; the
    // release is a conditional delete over this run's OWN bytes, so a refusal
    // that already moved or tombstoned the record makes it a no-op.
    try {
      releaseSetupProviderClaim({ nonce: begun.claim.nonce });
    } catch (err) {
      console.error(`${LOG} could not release the setup claim (${errorClass(err)})`);
    }
    console.warn(
      `${LOG} completing the model setup step failed (${committed.refusal}) — the ` +
        `connection is sealed and the wizard still owns the step; retried next boot.`,
    );
    return;
  }

  console.log(
    `${LOG} the model setup step is COMPLETE: the provider commitment was recorded ` +
      `from the environment bootstrap, so no operator has to re-enter the key.`,
  );
}

export function providerConnectionBootstrapPhases(): BootPhase[] {
  return [
    {
      name: "provider-connection-bootstrap",
      policy: "retryable",
      run: async () => {
        const apiKey = envValue(PROVIDER_BOOTSTRAP_KEY_ENV);
        if (!apiKey) {
          return {
            skipped: `${PROVIDER_BOOTSTRAP_KEY_ENV} is not set in the environment`,
          };
        }

        // The connector stores the key, sealed, in its own settings (cinatra#5114).
        const { getLlmProviderSurface } = await import("@/lib/llm-provider-surfaces");
        const surface = getLlmProviderSurface(BOOTSTRAP_PROVIDER);
        if (!surface?.storeEnvironmentKey) {
          return { skipped: "no active connector stores this provider key" };
        }

        const rotate = process.env[PROVIDER_BOOTSTRAP_ROTATE_ENV] === "true";
        let outcome: "stored" | "replaced" | "kept";
        let keptSameKey = false;
        try {
          outcome = await surface.storeEnvironmentKey({
            apiKey,
            projectId: envValue(PROVIDER_BOOTSTRAP_PROJECT_ENV),
            organizationId: envValue(PROVIDER_BOOTSTRAP_ORG_ENV),
            // Once per process: a second run in the same boot keeps the saved key.
            replace: rotate && !rotatedInThisProcess,
          });
          if (outcome === "kept" && !rotate) {
            keptSameKey = (await surface.getConfiguredAPIKey?.()) === apiKey;
          }
        } catch (err) {
          throw new Error(
            `${LOG} sealing the provider connection from the environment failed ` +
              `(${errorClass(err)}). The phase is retryable and runs again next boot.`,
          );
        }

        if (outcome === "kept") {
          if (rotate && rotatedInThisProcess) {
            return {
              skipped: `${PROVIDER_BOOTSTRAP_ROTATE_ENV} already re-sealed the connection this boot`,
            };
          }
          if (keptSameKey) {
            const { readSetupProviderCommitState } = await import(
              "@/lib/setup-provider-commit"
            );
            if (readSetupProviderCommitState().kind === "absent") {
              console.log(
                `${LOG} the connection was already sealed from this environment but ` +
                  `the model setup step was never completed — finishing that now.`,
              );
              await completeModelSetupStep({ refreshExistingCommitment: false });
              return;
            }
          }
          return {
            skipped:
              "a saved provider connection already exists — it wins over the environment " +
              (rotate
                ? "(the connector kept it; replace the key on the LLM settings page)"
                : `(set ${PROVIDER_BOOTSTRAP_ROTATE_ENV}=true to replace it)`),
          };
        }

        const replaced = outcome === "replaced";
        if (replaced) {
          rotatedInThisProcess = true;
          console.warn(
            `${LOG} ${PROVIDER_BOOTSTRAP_ROTATE_ENV}=true — the saved provider key was ` +
              `REPLACED by the one of the environment, once. Unset the flag to make the ` +
              `saved connection authoritative again.`,
          );
        }
        console.log(
          `${LOG} sealed the provider connection from the environment ` +
            `(${PROVIDER_BOOTSTRAP_KEY_ENV}); the saved connection is the source of truth ` +
            `from here on.`,
        );

        await completeModelSetupStep({ refreshExistingCommitment: replaced });
      },
    },
  ];
}
