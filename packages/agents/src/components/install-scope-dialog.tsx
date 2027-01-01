"use client";

/**
 * InstallScopeDialog.
 *
 * Client-side wrapper that opens a Dialog containing the AccessCombobox,
 * lets the user pick an install target (org / team / project), and submits
 * to `installRegistryPackageAtScope`.
 *
 * Auth contract:
 *  - `installTargets` is computed SERVER-SIDE in screens.tsx via
 *    `buildInstallTargets`. The client never reads `actor.teamRoles` to
 *    decide enabled/disabled state. The picker's disabled rows are a UX
 *    affordance only; the actual security boundary is the server action's
 *    assertCanInstallAtTarget gate.
 *  - The picker hides "owner", "admin", "workspace" AccessCombobox rows
 *    (those exist for the permissions tab but are not package install
 *    targets). Implementation: we pass workspaceExposed: false, and the
 *    pickerValueToTarget adapter returns null for those three values as a
 *    defensive guard. (AccessCombobox still renders owner/admin rows by
 *    design — see "owner/admin/workspace excluded" note below.)
 *  - Loading uses an explicit text swap ("Install" → "Installing...") plus
 *    `disabled`. The local shadcn Button has NO `isLoading` prop; do not
 *    add one.
 */

import { useState } from "react";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { AlertDescription } from "@/components/ui/alert";
import { StatusAlert } from "@/components/status-alert";
import { Label } from "@/components/ui/label";
import { AccessCombobox, resolveFlatAccessOption } from "@/components/access-combobox";
import { toast } from "@/lib/cinatra-toast";
import type { InstallTarget } from "../install-targets";

// Server-action prop type — the dialog accepts the action as a prop instead
// of importing it directly. Importing from "../actions" pulls "server-only"
// modules (bullmq, node:crypto, etc.) into the client bundle and breaks the
// Turbopack/webpack client compile. The server component (screens.tsx) passes
// the action down — Next.js handles the RSC boundary correctly.
type InstallScopeAction = (input: {
  packageName: string;
  packageVersion?: string;
  target: { level: "organization" | "team" | "project"; id: string };
}) => Promise<unknown>;

// ---------------------------------------------------------------------------
// Value → target adapter.
//
// Maps the AccessCombobox value string to the {level, id} shape the server
// action expects. owner / admin / workspace are NOT package install targets —
// defensive guard returns null so a stray click cannot reach the server action
// with a malformed target.
// ---------------------------------------------------------------------------
function pickerValueToTarget(
  value: string,
  activeOrgId: string,
): { level: "organization" | "team" | "project"; id: string } | null {
  // Multi-scope W1: the picker now emits the id-carrying "org:<id>" token; the
  // bare "org" branch is kept as a defensive fallback (matchers still accept it).
  // An empty tail ("org:" / "team:" / "project:") is NOT a target — the guard
  // returns null so a stray value cannot reach the server action with an empty
  // id (matches the canonical adapter in auth-policy-types.ts).
  if (value.startsWith("org:")) {
    const id = value.slice("org:".length);
    return id ? { level: "organization", id } : null;
  }
  if (value === "org")
    return activeOrgId ? { level: "organization", id: activeOrgId } : null;
  if (value.startsWith("team:")) {
    const id = value.slice("team:".length);
    return id ? { level: "team", id } : null;
  }
  if (value.startsWith("project:")) {
    const id = value.slice("project:".length);
    return id ? { level: "project", id } : null;
  }
  // owner / admin / workspace — not an install target. Defensive guard.
  return null;
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export type InstallScopeDialogProps = {
  packageName: string;
  packageVersion?: string;
  /** SERVER-COMPUTED — single source of truth for enabled/disabled state. */
  installTargets: InstallTarget[];
  /** value → display name lookup (e.g. "team:abc" → "Engineering"). */
  ownerEntityNames: Record<string, string>;
  currentProjectId?: string;
  activeOrgId: string;
  /** null → no installable scope; the dialog renders the empty-state Alert. */
  defaultValue: string | null;
  triggerLabel?: string;
  /** Server action passed by the server-component caller — keeps "../actions" out of the client bundle. */
  installAction: InstallScopeAction;
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function InstallScopeDialog({
  packageName,
  packageVersion,
  installTargets,
  ownerEntityNames,
  activeOrgId,
  defaultValue,
  triggerLabel,
  installAction,
}: InstallScopeDialogProps) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<string>(defaultValue ?? "");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // -------------------------------------------------------------------------
  // Derive AccessCombobox props from installTargets. Workspace is explicitly
  // gated off; owner / admin rows exist in AccessCombobox by design but are
  // ignored by pickerValueToTarget (defensive guard returns null).
  // -------------------------------------------------------------------------
  const availableScopes = {
    teams: installTargets
      .filter((t) => t.level === "team")
      .map((t) => ({ id: t.id, name: ownerEntityNames[t.value] ?? t.label })),
    projects: installTargets
      .filter((t) => t.level === "project")
      .map((t) => ({ id: t.id, name: ownerEntityNames[t.value] ?? t.label })),
    // Multi-scope W1: ownerEntityNames is keyed by the id-carrying `org:<id>`
    // token (the bare "org" key was retired). Fall through to the empty string
    // so the combobox renders its own "Your organization" fallback ONLY when
    // the org genuinely has no name — no hardcoded "Organization".
    orgName: ownerEntityNames[`org:${activeOrgId}`] ?? "",
    orgId: activeOrgId,
    workspaceExposed: false,
  };
  const disabledScopes = installTargets
    .filter((t) => t.disabled)
    .map((t) => t.value);
  const disabledReasons: Record<string, string> = Object.fromEntries(
    installTargets
      .filter((t) => t.disabled)
      .map((t) => [t.value, t.reason ?? "Not available"]),
  );

  const noInstallableScope = defaultValue === null;

  // Committability (cinatra#2372): the ONE gate every single-mode consumer
  // reads instead of bare value-truthiness — synthetic/degenerate rows (a
  // mismatched or empty-tail org token, an unhydrated team/project id) and
  // any server-disabled target are never committable. Workspace/admin are
  // never offered on this picker (installWorkspaceScopes is never passed).
  const selectedOption = resolveFlatAccessOption(value, availableScopes, {
    disabledScopes,
    ownerOffered: false,
    workspaceOffered: false,
    adminOffered: false,
  });

  // -------------------------------------------------------------------------
  // Submit handler.
  // -------------------------------------------------------------------------
  const handleSubmit = async () => {
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const target = pickerValueToTarget(value, activeOrgId);
      if (!target || !selectedOption.committable) {
        setErrorMessage(
          "Selected value is not a valid install target. Please pick organization, team, or project.",
        );
        setSubmitting(false);
        return;
      }
      await installAction({
        packageName,
        packageVersion,
        target,
      });
      // Compose human-readable success toast — names from ownerEntityNames.
      const entityName = ownerEntityNames[value];
      const scopeLabel =
        target.level === "team"
          ? entityName
            ? `team ${entityName}`
            : "team"
          : target.level === "project"
            ? entityName
              ? `project ${entityName}`
              : "project"
            // Truthy (not nullish) fallback: ownerEntityNames now stores "" for
            // a nameless org (cinatra#1526), and `?? ` would let the empty
            // string through to an empty toast scope.
            : entityName || "organization";
      toast.success(`Installed ${packageName} at ${scopeLabel}`);
      setOpen(false);
      setSubmitting(false);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Install failed. Please try again.";
      setErrorMessage(message);
      setSubmitting(false);
      // Dialog stays open on error.
    }
  };

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      // Reset transient state on close.
      setErrorMessage(null);
      setSubmitting(false);
      setValue(defaultValue ?? "");
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button type="button">{triggerLabel ?? "Install"}</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Install {packageName}</DialogTitle>
        </DialogHeader>

        {noInstallableScope ? (
          <div className="flex flex-col gap-3">
            <StatusAlert tone="destructive">
              <AlertDescription>
                You need org admin, team admin, or project ownership to install registry packages.
              </AlertDescription>
            </StatusAlert>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <Label htmlFor="install-scope-picker">
              Where should this agent be installed?
            </Label>
            <AccessCombobox
              id="install-scope-picker"
              value={value}
              onValueChange={setValue}
              availableScopes={availableScopes}
              isAdmin={false}
              disabledScopes={disabledScopes}
              disabledReasons={disabledReasons}
              // Hide owner / admin / workspace rows; only org / team:* /
              // project:* are valid install targets.
              installMode
            />
            {errorMessage ? (
              <StatusAlert tone="destructive">
                <AlertDescription>{errorMessage}</AlertDescription>
              </StatusAlert>
            ) : null}
          </div>
        )}

        <DialogFooter>
          <Button
            variant="outline"
            type="button"
            onClick={() => handleOpenChange(false)}
            disabled={submitting}
          >
            Cancel
          </Button>
          {!noInstallableScope ? (
            <Button
              type="button"
              onClick={handleSubmit}
              disabled={!selectedOption.committable || submitting}
              aria-busy={submitting || undefined}
            >
              {submitting ? "Installing..." : "Install"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
