import { createHash } from "node:crypto";

import { segmentReceiptAttestation, SEGMENT_RECEIPT_METADATA_KEY } from "../../regenerate-segment";
import { CINATRA_STEP_SNAPSHOTS_METADATA_KEY, stepSnapshotAttestation } from "../../step-snapshots";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** What the runtime signs for the finished steps of a run, as metadata of its message: the receipt of a step that ran again, and the inputs of the step `write`. Another `topic` is other work. */
export function signedStepOutputs(key: string, runId: string, topic: string): Record<string, unknown> {
  const inputs = JSON.stringify({ topic });
  const flowSha256 = sha256(topic);
  return {
    [SEGMENT_RECEIPT_METADATA_KEY]: { step: "image_flow", artifactNode: "file_image", flowSha256,
      attestation: segmentReceiptAttestation(key, runId, "image_flow", "file_image", flowSha256) },
    [CINATRA_STEP_SNAPSHOTS_METADATA_KEY]: [{ node: "write", inputs_json: inputs, sha256: sha256(inputs), flow_sha256: flowSha256,
      attestation: stepSnapshotAttestation(key, runId, "write", sha256(inputs), flowSha256) }],
  };
}
