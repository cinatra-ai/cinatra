"use client";

import { createContext, useContext, useState, type ReactNode } from "react";

import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

/** The person's own answer; null until one is picked. Never defaulted. */
export type TraderAnswer = "yes" | "no" | null;

/**
 * The required question "Do you act as a trader?" (marketplace#354). It posts
 * the picked answer as `is_trader` ("yes" | "no") and nothing while none is
 * picked. Every form that makes this instance a marketplace vendor asks it
 * with this one component.
 */
export function TraderQuestionField({
  value,
  missing,
  onChange,
  idPrefix = "",
}: {
  value: TraderAnswer;
  missing: boolean;
  onChange: (answer: "yes" | "no") => void;
  idPrefix?: string;
}) {
  return (
    <Field data-invalid={missing || undefined}>
      <FieldLabel id={`${idPrefix}vendor-trader-label`}>
        Do you act as a trader?{" "}
        <span className="text-destructive" aria-hidden="true">
          *
        </span>
      </FieldLabel>
      <RadioGroup
        name="is_trader"
        aria-labelledby={`${idPrefix}vendor-trader-label`}
        aria-required="true"
        aria-invalid={missing || undefined}
        value={value ?? ""}
        onValueChange={(next) => {
          if (next === "yes" || next === "no") {
            onChange(next);
          }
        }}
      >
        <Field orientation="horizontal">
          <RadioGroupItem value="yes" id={`${idPrefix}vendor-trader-yes`} />
          <FieldLabel htmlFor={`${idPrefix}vendor-trader-yes`}>Yes</FieldLabel>
        </Field>
        <Field orientation="horizontal">
          <RadioGroupItem value="no" id={`${idPrefix}vendor-trader-no`} />
          <FieldLabel htmlFor={`${idPrefix}vendor-trader-no`}>No</FieldLabel>
        </Field>
      </RadioGroup>
      {missing ? <FieldError>Answer whether you act as a trader.</FieldError> : null}
    </Field>
  );
}

type TraderQuestionState = {
  answer: TraderAnswer;
  missing: boolean;
  setAnswer: (answer: "yes" | "no") => void;
};

const TraderQuestionContext = createContext<TraderQuestionState | null>(null);

/**
 * Wraps a form that a server component draws. While `asks` is true every
 * submission of the form passes here first: without an answer it is cancelled,
 * so the action does not post, and the question inside the form shows its
 * field error. While `asks` is false the form submits as if unwrapped.
 */
export function TraderQuestionGuard({ asks, children }: { asks: boolean; children: ReactNode }) {
  const [answer, setAnswerState] = useState<TraderAnswer>(null);
  const [missing, setMissing] = useState(false);

  return (
    <TraderQuestionContext.Provider
      value={{
        answer,
        missing,
        setAnswer: (next) => {
          setAnswerState(next);
          setMissing(false);
        },
      }}
    >
      <div
        onSubmitCapture={(event) => {
          if (asks && answer === null) {
            event.preventDefault();
            setMissing(true);
          }
        }}
      >
        {children}
      </div>
    </TraderQuestionContext.Provider>
  );
}

/** The question inside a form wrapped by {@link TraderQuestionGuard}. */
export function GuardedTraderQuestion() {
  const state = useContext(TraderQuestionContext);
  if (!state) {
    throw new Error("GuardedTraderQuestion must be rendered inside TraderQuestionGuard");
  }
  return (
    <TraderQuestionField
      value={state.answer}
      missing={state.missing}
      onChange={state.setAnswer}
    />
  );
}
