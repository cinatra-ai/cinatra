// @vitest-environment jsdom
// A step asks for its fields in the order its schema declares them: the required
// ones first, then the others. The order of the `required` list says nothing (#6472).
import React from "react";
import { afterEach, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { SchemaFieldRenderer } from "../schema-field-renderer";
import { readSchemaFieldGateForm } from "../hitl-gate-submit";

const text = (title: string) => ({ type: "string", title });
const schema = {
  type: "object",
  properties: {
    note: text("Note"),
    summary: text("Summary"),
    hint: text("Hint"),
    audience: text("Audience"),
    link: text("Link"),
    topic: text("Topic"),
  },
  required: ["topic", "audience", "summary"],
};
const DECLARED = ["Summary", "Audience", "Topic", "Note", "Hint", "Link"];

afterEach(() => cleanup());

// red-first-expect: the form of the page
it("the form of the page follows the declared order", () => {
  const { container } = render(
    <SchemaFieldRenderer fieldName="spec" schema={schema} value={{}} onChange={() => {}} context={{ connectedApps: [] }} bypassRegistry />,
  );
  // The first label names the form itself.
  const [, ...drawn] = [...container.querySelectorAll("label")].map((label) => label.textContent!.match(/^\w+/)![0]);
  expect(drawn, "the form of the page").toEqual(DECLARED);
});

// red-first-expect: the form in the chat
it("the form in the chat follows the declared order", () => {
  const form = readSchemaFieldGateForm({ schema, values: {}, reviewTaskId: "wayflow-task" });
  expect(form?.fields.map((field) => field.label), "the form in the chat").toEqual(DECLARED);
});
