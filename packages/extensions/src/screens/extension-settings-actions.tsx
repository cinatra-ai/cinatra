"use client";

// ---------------------------------------------------------------------------
// Client action affordances for the per-extension Settings page (design §V).
//
// Destructive and one-way actions render the red `destructive` button and
// ALWAYS confirm (§V). Each confirm submits a bound server action (identity is
// baked in server-side); Force-delete additionally captures a required typed
// reason for the lifecycle audit log. Disabled-in-place (locked / system
// extensions) renders the button greyed with the reason as its tooltip — the
// server enforcement is authoritative (this is only the affordance).
// ---------------------------------------------------------------------------

import { useState, type ComponentProps, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/lib/cinatra-toast";
import { isRedirectError } from "./is-redirect-error";
// cinatra#1061: the removal (uninstall/archive) returned-refusal contract. A
// server-action RETURN survives Next.js production (a THROWN one is masked), so
// the dependents/system message reaches the user here.
import {
  removalFailureCopy,
  signInUseSentence,
  type RemovalActionResult,
} from "../removal-failure";

type ButtonVariant = ComponentProps<typeof Button>["variant"];

/** A trigger button that is disabled-in-place with a reason tooltip. */
export function DisabledActionButton({
  label,
  icon,
  variant = "outline",
  reason,
}: {
  label: string;
  icon?: ReactNode;
  variant?: ButtonVariant;
  reason: string;
}) {
  return (
    <Button
      type="button"
      variant={variant}
      disabled
      aria-disabled="true"
      title={reason}
      // cinatra#2416: stable, non-visual hooks so a browser walk can assert the
      // rendered reason is the SERVER's verdict rather than reading a tooltip.
      data-slot="disabled-action"
      data-disabled-reason={reason}
      className="flex-none"
    >
      {icon}
      {label}
    </Button>
  );
}

/**
 * A destructive / one-way action rendered as a trigger button that opens a
 * confirmation dialog; confirming submits the bound server action.
 */
export function ConfirmActionButton({
  triggerLabel,
  triggerIcon,
  triggerVariant = "destructive",
  title,
  description,
  confirmLabel,
  confirmVariant = "destructive",
  action,
}: {
  triggerLabel: string;
  triggerIcon?: ReactNode;
  triggerVariant?: ButtonVariant;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  confirmVariant?: ButtonVariant;
  /** Bound server action (identity baked in); redirects on success. */
  action: () => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant={triggerVariant}
        className="flex-none"
        onClick={() => setOpen(true)}
      >
        {triggerIcon}
        {triggerLabel}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" autoFocus onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <form action={action}>
              <Button type="submit" variant={confirmVariant}>
                {confirmLabel}
              </Button>
            </form>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * Archive affordance (cinatra#1061). Archiving a connector required by an
 * installed agent (or any active dependent) is refused by the closure gate; a
 * system extension is refused by the #1036 guard. The bound archive server
 * action RETURNS the classified refusal instead of throwing, so — unlike the
 * previous raw `<form action>` that discarded the return — this reads it and
 * shows the reason-mapped copy (which NAMES the blocking dependents) inline +
 * as a toast, keeping the user on the page. `dependents` (when known) renders a
 * pre-submit preview from the SAME predicate the gate uses, so the preview and
 * the refusal never disagree. `signInPeople` does the same for the people who can
 * sign in only through the extension.
 */
export function ArchiveActionForm({
  action,
  displayName,
  dependents,
  signInPeople = 0,
}: {
  /** Bound archive server action; redirects on success, RETURNS the refusal on failure. */
  action: () => void | Promise<RemovalActionResult | void>;
  displayName: string;
  dependents?: string[];
  signInPeople?: number;
}) {
  const [error, setError] = useState<string | null>(null);
  const hasDependents = Array.isArray(dependents) && dependents.length > 0;
  async function handleArchive() {
    setError(null);
    try {
      const result = await action();
      // A returned value always means failure (success redirect()s, which throws
      // the NEXT_REDIRECT sentinel handled below).
      if (result && result.ok === false) {
        const copy = removalFailureCopy(result, "archive", displayName);
        setError(copy);
        toast.error(copy);
      }
    } catch (err) {
      if (isRedirectError(err)) throw err; // success: let Next.js navigate.
      // Defense in depth: an unexpected THROWN failure (masked in production) —
      // show the generic non-technical copy rather than crash.
      const copy = removalFailureCopy({ ok: false, reason: "error" }, "archive", displayName);
      setError(copy);
      toast.error(copy);
    }
  }
  return (
    <div className="flex flex-none flex-col items-end gap-1.5">
      {hasDependents || signInPeople > 0 ? (
        <p
          data-slot="archive-dependents-preview"
          className="max-w-xs text-right text-xs text-muted-foreground"
        >
          {hasDependents ? (
            <>
              Required by {dependents!.join(", ")} — archive or detach{" "}
              {dependents!.length === 1 ? "it" : "them"} first.{" "}
            </>
          ) : null}
          {signInPeople > 0 ? signInUseSentence(signInPeople) : null}
        </p>
      ) : null}
      <form action={handleArchive}>
        <Button type="submit" variant="outline" className="flex-none">
          Archive
        </Button>
      </form>
      {error ? (
        <FieldError data-testid="archive-error" className="max-w-xs text-right">
          {error}
        </FieldError>
      ) : null}
    </div>
  );
}

/**
 * cinatra#2762, the recovery pair (Retry activation / Roll back to bundled).
 *
 * Same contract as ArchiveActionForm: the bound action redirects on success and
 * RETURNS on failure, so a returned value always means it did not take. The
 * failure copy is supplied by the caller because the two actions fail in
 * genuinely different ways, and neither message is a generic apology: each says
 * what is true of the app right now.
 */
export function RecoveryActionForm({
  action,
  label,
  pendingLabel,
  failureMessage,
}: {
  action: () => void | Promise<{ ok: false } | void>;
  label: string;
  pendingLabel: string;
  failureMessage: string;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  async function handle() {
    setError(null);
    setPending(true);
    try {
      const result = await action();
      if (result && result.ok === false) {
        setError(failureMessage);
        toast.error(failureMessage);
      }
    } catch (err) {
      if (isRedirectError(err)) throw err; // success: let Next.js navigate.
      setError(failureMessage);
      toast.error(failureMessage);
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="flex flex-none flex-col items-end gap-1.5">
      <form action={handle}>
        <Button
          type="submit"
          variant="outline"
          className="flex-none"
          disabled={pending}
          data-slot="recovery-action"
        >
          {pending ? pendingLabel : label}
        </Button>
      </form>
      {error ? (
        <FieldError data-testid="recovery-error" className="max-w-xs text-right">
          {error}
        </FieldError>
      ) : null}
    </div>
  );
}

/**
 * Force-delete confirmation (§V): hard delete + dangling-reference cleanup,
 * bypasses restore, and demands a typed reason for the audit log. The submit
 * stays disabled until a non-empty reason is entered; the reason posts as
 * FormData to the bound server action, which re-validates it (never trusts the
 * disabled-submit affordance).
 */
export function ForceDeleteDialog({
  displayName,
  triggerIcon,
  action,
}: {
  displayName: string;
  triggerIcon?: ReactNode;
  /** Bound server action reading `reason` from FormData; redirects on success. */
  action: (formData: FormData) => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const trimmed = reason.trim();
  return (
    <>
      <Button
        type="button"
        variant="destructive"
        className="flex-none"
        onClick={() => setOpen(true)}
      >
        {triggerIcon}
        Force-delete…
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setReason("");
        }}
      >
        <DialogContent>
          <form action={action}>
            <DialogHeader>
              <DialogTitle className="text-destructive">
                Force-delete {displayName}?
              </DialogTitle>
              <DialogDescription>
                Permanently deletes the extension and cleans up dangling
                references (agent runs, dependent templates). This{" "}
                <strong className="text-destructive">bypasses restore</strong> —
                there is nothing to recover.
              </DialogDescription>
            </DialogHeader>
            <div className="mt-3 flex flex-col gap-1.5">
              <Label htmlFor="force-delete-reason">
                Reason <span className="text-destructive">*</span>
              </Label>
              <Textarea
                id="force-delete-reason"
                name="reason"
                required
                rows={2}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Superseded by v2 — cleaning up the abandoned build"
              />
              <p className="text-xs text-muted-foreground">
                Recorded in the lifecycle audit log. Required.
              </p>
            </div>
            <DialogFooter className="mt-4">
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setOpen(false);
                  setReason("");
                }}
              >
                Cancel
              </Button>
              <Button type="submit" variant="destructive" disabled={trimmed.length === 0}>
                {triggerIcon}
                Force-delete
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
