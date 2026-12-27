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
 * (cinatra#7880). The row stands at the right end and the main button is the
 * last one, on a wide screen and on a phone. `main` is a prop of its own, so a
 * caller cannot put another button after it. The order in the document is the
 * order on the screen, so the Tab key follows what a person sees.
 *
 * Inside a dialog, the footer of the dialog draws this row. A button that
 * finishes no form and no decision ("Retry", the button of an empty page) does
 * not belong here.
 */
export function FormActions({ main, children, className, ...props }: FormActionsProps) {
  return (
    <div
      data-slot="form-actions"
      className={cn("flex flex-wrap items-center justify-end gap-2", className)}
      {...props}
    >
      {children}
      {main}
    </div>
  );
}
