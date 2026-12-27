"use client";

import React from "react";
import { a2uiGateSurfaceId, readA2UiFrame } from "@cinatra-ai/agent-ui-protocol";
import { translateFormStepToA2Ui } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "@cinatra-ai/agents/agent-builder-ids";
import { GateSurfaceMount, selectGateSurface } from "@cinatra-ai/agents/agent-hitl-screen-card";
import { readSchemaFieldGateForm } from "@cinatra-ai/agents/hitl-gate-submit";

const runId = "run-room-request";
const reviewTaskId = "review-room-request";

export const inputStepFacts = {
  request:
    "Five people have asked to use the reading room on Saturday morning. They plan to sort the donated books by age group and set aside a box for the school fair. They need two large tables and enough space near the door to stack the empty boxes.",
  availability:
    "The reading room is free from nine until noon. The front desk opens at ten, so someone with a key will need to let the group in. The caretaker can leave the tables in place on Friday afternoon if the booking is confirmed by Thursday.",
  contacts: ["ada@example.com", "ben@example.com", "cam@example.com", "dee@example.com", "eli@example.com"].join("\n"),
  reason: "No one with a key has agreed to open the room.",
};

const schema = {
  type: "object",
  properties: {
    request: { type: "string", title: "Request", readOnly: true },
    availability: { type: "string", title: "Availability", readOnly: true },
    contacts: { type: "string", title: "Contacts", readOnly: true },
    reason: { type: "string", title: "Why this cannot be approved", readOnly: true },
    name: { type: "string", title: "Name", description: "Use the name for the booking." },
    decision: {
      type: "string",
      title: "Decision",
      description: "Choose how to handle the request.",
      oneOf: [
        { const: "approve", title: "Approve" },
        { const: "revise", title: "Ask for changes" },
        { const: "reject", title: "Reject" },
      ],
      "x-required": true,
    },
    note: { type: "string", title: "Note", "x-multiline": true },
  },
  required: ["decision"],
};

export function InputStepFormFixture() {
  const values = { ...inputStepFacts, name: "Robin Vale" };
  const step = readSchemaFieldGateForm({ schema, values, reviewTaskId });
  if (!step) throw new Error("Could not read the input step form.");
  const surfaceId = a2uiGateSurfaceId(runId, reviewTaskId);
  const messages = translateFormStepToA2Ui(surfaceId, step);
  if (!messages) throw new Error("Could not build the input step form.");
  const frames = messages.map((message) => readA2UiFrame(message, runId));
  const gate = {
    reviewTaskId,
    xRenderer: SCHEMA_FIELD_FALLBACK_RENDERER_ID,
    fieldName: null,
    inputSchema: schema,
    currentValues: values,
  };
  const surface = selectGateSurface({ runId, gate, surfaces: { [surfaceId]: frames } });
  if (surface?.kind !== "form") throw new Error("Could not select the input step form.");

  return (
    <div id="input-step-form" data-surface-id="hitl-screen-fields">
      <GateSurfaceMount surface={surface} gate={gate} submitting={false} onSend={() => {}} />
    </div>
  );
}
