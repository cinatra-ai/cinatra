import type { ComponentProps, ReactNode } from "react";
import { cn } from "./lib/utils";

export type FormActionsProps = Omit<ComponentProps<"div">, "children"> & {
  /** The main button: the one that saves, creates, approves or confirms. */
  main: ReactNode;
  /** The other buttons, in the order in which they stand before the main one. */
  children?: ReactNode;
};

/**
 * FormActions: the row of buttons that finish a form or a decision
 * (cinatra#7880). From the `sm` breakpoint on, the row stands at the right end,
 * the main button is the last one, and a row that is too narrow wraps. On a
 * phone it is stacked as the footer of a dialog is: each button over the full
 * width, the main button on top. `main` is a prop of its own, so a caller cannot
 * put another button after it. The order in the document is the same at every
 * width; on a phone the screen shows it from the bottom up.
 *
 * A small form that holds one of the buttons can stand in the row: its button
 * fills the width on a phone too.
 *
 * A short group of action buttons that a phone stacks the same way can use the
 * row too (the access of an AI provider, the header actions of a skill). There
 * `main` is the button that stands last in the line.
 *
 * Inside a dialog, the footer of the dialog draws this row. A single button that
 * finishes no form and no decision ("Retry", the button of an empty page) does
 * not belong here.
 */
export function FormActions({ main, children, className, ...props }: FormActionsProps) {
  return (
    <div
      data-slot="form-actions"
      className={cn(
        "flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center sm:justify-end",
        "max-sm:[&>form>button]:w-full",
        className,
      )}
      {...props}
    >
      {children}
      {main}
    </div>
  );
}
