"use client";

/**
 * ExtensionInstallScopePanel (cinatra#2373) — the in-card install panel body.
 *
 * Design spec §I.1 ("The in-card install panel"): clicking Install now keeps
 * the card's header band (icon, name, byline) exactly as it was and replaces
 * only the BODY with this panel — the access-scope picker preselected to
 * `Workspace: All`, plus Cancel / Install now. There is NO popup on this path.
 *
 * Shape contract (issue #2373): this component receives the UNBOUND scoped
 * server action plus `packageName` / `packageVersion` and the SERVER-COMPUTED
 * picker context — the same shape the pre-install popup this replaced used to
 * receive (that component was deleted in cinatra#2374, once the §II detail
 * modal — its last consumer — became details-only by owner ruling).
 * Zero-argument BOUND actions stay where they always were: on the direct
 * agent/skill install forms, which have no access target and never mount this.
 *
 * Errors are a TOAST, never inline (spec §I.1: "a failed install neither
 * redraws the panel with an error state nor grows its height — it reports
 * through the app's toast surface, and the panel stays exactly as the admin
 * left it so the selection is never lost"). A failure therefore leaves this
 * panel's OWN DOM untouched: nothing inside it renders the failure, visibly or
 * hidden. A visually hidden `role="alert"` mirror of the toast copy used to sit
 * in the body for the announcement; the picture round of cinatra#3494 read that
 * copy straight out of the panel's DOM (cinatra#3520), and it was redundant —
 * the announcement is the toast surface's own live region (the host Toaster
 * renders its toast list inside an `aria-live="polite"` /
 * `aria-relevant="additions text"` section), which sits outside every card. The
 * classified no-raw-detail contract (#685/#1539) is unchanged: only the mapped
 * category copy plus the opaque diagnostic reference is ever shown.
 *
 * Geometry: the body is the drawing's single centred column — the mono
 * `Install for` eyebrow, the 36px scope-picker trigger directly beneath it,
 * then the actions, all 10px apart. The flex chain is `min-h-0` throughout and
 * ONLY the middle region shrinks and scrolls, so neither the eyebrow nor the
 * action row can be pushed out of the fixed face. The face's own block size is
 * the card's shared spec constant — see `MarketplaceListingCardInstallFace`.
 */

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { AccessCombobox, resolveFlatAccessOption } from "@/components/access-combobox";
import { toast } from "@/lib/cinatra-toast";
import type { InstallTarget } from "@cinatra-ai/agents/install-targets";
import { useCardFace, InstallPanelCancelButton } from "./card-face-switcher";
import { isRedirectError } from "./is-redirect-error";
import {
  pickerValueToInstallTarget,
  type InstallTargetLevel,
} from "./install-picker-target";
import type { InstallPanelAvailability } from "./install-panel-availability";
import {
  appendDiagnosticReference,
  buildMarketplaceFailureCopy,
  installAccessStageFailureCopy,
  type MarketplaceInstallActionResult,
  marketplaceFailureCopy,
  type MarketplaceInstallFailureResult,
} from "./marketplace-failure-copy";

/**
 * The UNBOUND scoped install action. The server component passes the action
 * itself (importing "../actions" here would pull server-only modules into the
 * client bundle); the identifiers travel as arguments.
 */
export type ExtensionScopedInstallAction = (input: {
  packageName: string;
  packageVersion: string;
  accessTarget: { level: InstallTargetLevel; id: string };
}) => Promise<MarketplaceInstallActionResult | void>;

/**
 * The CARD-INVARIANT half of the panel's inputs (cinatra#2539).
 *
 * The picker rows, the entity-name lookup, the active org and the availability
 * verdict are ONE server computation for the whole grid — they do not vary by
 * card — and the install action is a single unbound reference. Every card used
 * to carry its own copy of all five as props, so the browse route's RSC payload
 * repeated the same ~1.4 KiB once per install-capable card (measured: 61.9 KiB
 * of an 88-card catalog's 742.7 KiB). They travel ONCE through this context
 * instead. The values are unchanged, so every rendered row, its enabled state
 * and its tooltip are identical.
 */
export type InstallPanelScopeContextValue = {
  /** SERVER-COMPUTED — single source of truth for enabled/disabled state. */
  installTargets: InstallTarget[];
  /** value → display name lookup (e.g. "team:abc" → "Engineering"). */
  ownerEntityNames: Record<string, string>;
  activeOrgId: string;
  /** Discriminated availability state, resolved server-side in fixed order. */
  availability: InstallPanelAvailability;
  installAction: ExtensionScopedInstallAction;
};

const InstallPanelScopeContext = createContext<InstallPanelScopeContextValue | null>(null);

/**
 * Publishes the card-invariant install context to every panel below it. The
 * provider renders NO DOM of its own — it is a serialization boundary, not a
 * layout element.
 */
export function InstallPanelScopeProvider({
  value,
  children,
}: {
  value: InstallPanelScopeContextValue;
  children: ReactNode;
}) {
  return (
    <InstallPanelScopeContext.Provider value={value}>{children}</InstallPanelScopeContext.Provider>
  );
}

export function useInstallPanelScope(): InstallPanelScopeContextValue {
  const ctx = useContext(InstallPanelScopeContext);
  if (!ctx) {
    throw new Error(
      "useInstallPanelScope must be used inside an <InstallPanelScopeProvider> — the install panel reads its picker rows, availability and install action from the grid-level context.",
    );
  }
  return ctx;
}

export type ExtensionInstallScopePanelProps = {
  packageName: string;
  packageVersion: string;
  /** Display name for panel copy + toasts (falls back to packageName). */
  displayName: string;
};

/**
 * Human-readable AUDIENCE fragment for the success toast. Workspace rows read
 * exactly as their dropdown rows do — the canonical audience vocabulary
 * (`Workspace: All` = every workspace user; `Workspace: Admins only` = admins).
 * Installer AUTHORITY copy is a different dimension and is not touched here.
 */
function audienceLabelFor(
  target: { level: InstallTargetLevel },
  pickerValue: string,
  ownerEntityNames: Record<string, string>,
): string {
  const entityName = ownerEntityNames[pickerValue];
  if (target.level === "workspace") return "Workspace: All";
  if (target.level === "admin") return "Workspace: Admins only";
  if (target.level === "team") return entityName ? `team ${entityName}` : "team";
  if (target.level === "project") {
    return entityName ? `project ${entityName}` : "project";
  }
  return entityName ? `everyone in ${entityName}` : "your organization";
}

export function ExtensionInstallScopePanel({
  packageName,
  packageVersion,
  displayName,
}: ExtensionInstallScopePanelProps) {
  const { installTargets, ownerEntityNames, activeOrgId, availability, installAction } =
    useInstallPanelScope();
  // The classified copy is a PURE function of the failure taxonomy and this
  // card's display name (#685/#1539). Building it here produces the identical
  // strings the server used to build and ship per card — the copy contract is
  // unchanged; only its ~1 KiB-per-card place in the payload is gone.
  const failureCopyByCategory = buildMarketplaceFailureCopy("install", displayName);
  const defaultFailureMessage = marketplaceFailureCopy("unrecoverable", "install", displayName);
  const { idPrefix, closePanel } = useCardFace();
  const pickerId = `${idPrefix}-install-scope-picker`;
  const labelId = `${idPrefix}-install-scope-label`;

  const ready = availability.state === "ready";
  const [value, setValue] = useState<string>(
    availability.state === "ready" ? availability.defaultValue : "",
  );
  const headingRef = useRef<HTMLDivElement | null>(null);

  const name = displayName || packageName;

  // Focus enters the panel on open: the first ENABLED control when there is
  // one (the picker), otherwise the panel heading, which is programmatically
  // focusable for exactly this reason. The panel only mounts while open, so a
  // mount-effect is the open event.
  useEffect(() => {
    const picker = ready ? document.getElementById(pickerId) : null;
    (picker ?? headingRef.current)?.focus();
    // Mount-only: the panel unmounts on close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Derive AccessCombobox props from the SERVER-COMPUTED rows (same shape the
  // popup used) — a row can never appear without its server-decided
  // disabled/reason state.
  const availableScopes = {
    teams: installTargets
      .filter((t) => t.level === "team")
      .map((t) => ({ id: t.id, name: ownerEntityNames[t.value] ?? t.label })),
    projects: installTargets
      .filter((t) => t.level === "project")
      .map((t) => ({ id: t.id, name: ownerEntityNames[t.value] ?? t.label })),
    orgName: ownerEntityNames[`org:${activeOrgId}`] ?? "",
    orgId: activeOrgId,
    workspaceExposed: false,
  };
  const installWorkspaceScopes = installTargets.some(
    (t) => t.level === "workspace" || t.level === "admin",
  );
  const disabledScopes = installTargets
    .filter((t) => t.disabled)
    .map((t) => t.value);
  const disabledReasons: Record<string, string> = Object.fromEntries(
    installTargets
      .filter((t) => t.disabled)
      .map((t) => [t.value, t.reason ?? "Not available"]),
  );

  // Committability (cinatra#2372): the ONE gate every single-mode install
  // consumer reads instead of bare value-truthiness. This panel is the newest
  // such consumer — it landed (cinatra#2373) while the model was parked, so it
  // shipped with a `!value` gate; the model supersedes that here, exactly as it
  // does in both install dialogs. Synthetic/degenerate rows (a mismatched or
  // empty-tail org token, an unhydrated team/project id) and any
  // server-disabled target are never committable. The context mirrors the
  // AccessCombobox props below so the gate and the rendered rows can never
  // disagree about what is offered.
  const selectedOption = resolveFlatAccessOption(value, availableScopes, {
    disabledScopes,
    ownerOffered: false,
    workspaceOffered: installWorkspaceScopes,
    adminOffered: installWorkspaceScopes,
  });

  const failureMessageForResult = (
    result: MarketplaceInstallFailureResult,
  ): string => {
    if (
      result.stage === "access" ||
      result.stage === "access-partial" ||
      result.stage === "access-required"
    ) {
      return installAccessStageFailureCopy(result.stage, name);
    }
    return appendDiagnosticReference(
      failureCopyByCategory[result.category] ?? defaultFailureMessage,
      result.reference,
    );
  };

  /**
   * The failure surface, whole: the app's toast (spec §I.1, "Errors are a
   * toast, never inline"). No panel state is touched — the body's DOM, and so
   * its height, are exactly what the admin left, selection included, and the
   * actions stay usable so they can try again or cancel. Each toast is a fresh
   * node in the toast surface's own live region, so a repeat of the identical
   * failure is announced again without this panel holding a mirror of it.
   */
  const reportFailure = (message: string) => {
    toast.error(message);
  };

  async function handleSubmit() {
    // Defense in depth: `ready` gates the submit control's existence, the
    // committability gate rejects synthetic/degenerate and server-disabled
    // selections, and the adapter fails closed on any value that is not a real
    // target.
    if (!ready) return;
    const target = pickerValueToInstallTarget(value, activeOrgId);
    if (!target || !selectedOption.committable) {
      reportFailure(
        "Pick who can access this extension before installing — the current selection is not an installable audience.",
      );
      return;
    }
    try {
      const result = await installAction({
        packageName,
        packageVersion,
        accessTarget: target,
      });
      if (result && result.ok === false) {
        reportFailure(failureMessageForResult(result));
      }
      // Success returns nothing (the action redirect()s, which throws below).
    } catch (error) {
      if (isRedirectError(error)) {
        // SUCCESS — toast, return the card to idle, re-throw so Next navigates.
        toast.success(
          `Installed ${name} for ${audienceLabelFor(target, value, ownerEntityNames)}`,
        );
        closePanel();
        throw error;
      }
      // Unexpected THROWN failure (message masked in production).
      reportFailure(defaultFailureMessage);
    }
  }

  return (
    <div
      data-testid="extension-install-panel-body"
      data-availability={availability.state}
      role="group"
      aria-labelledby={labelId}
      className="flex min-h-0 flex-1 flex-col justify-center gap-2.5"
    >
      {/* Fixed panel heading (spec §I.1: the mono "Install for" eyebrow). */}
      <div
        id={labelId}
        ref={headingRef}
        tabIndex={-1}
        className="flex-none [font-family:var(--extension-eyebrow-font,var(--font-sans))] [font-size:var(--extension-eyebrow-size,var(--text-xs))] [font-weight:var(--extension-eyebrow-weight,var(--font-weight-medium))] [text-transform:var(--extension-eyebrow-case,none)] [letter-spacing:var(--extension-eyebrow-tracking,normal)] text-muted-foreground outline-none"
      >
        {ready ? (
          <Label htmlFor={pickerId} className="cursor-default text-inherit">
            Install for
          </Label>
        ) : (
          "Install for"
        )}
      </div>

      {/* The drawing stacks the body as ONE centred column — eyebrow, then the
          32px trigger, then the actions, 10px apart — so this region is sized
          by its content and the eyebrow above it stays adjacent to the control
          it labels. It used to carry `flex-1 justify-center`, which grew it to
          the whole free height and floated the lone picker to the middle of
          that height, stranding the eyebrow above a void (cinatra#2737). It
          still SHRINKS and scrolls — and it is the only region that does — so a
          taller availability state never grows the fixed face. The picker's
          popover is PORTALLED, so it is never clipped by this. */}
      <div className="flex min-h-0 flex-col overflow-y-auto">
        {availability.state === "no-active-organization" ? (
          // Names the ACTUAL problem — a session without an active
          // organization has no audience to install for, whatever the
          // viewer's roles are. No picker, no submit, action not invocable.
          <p className="text-sm text-muted-foreground">
            Installing needs an active organization. Switch to one of your
            organizations, then install {name}.
          </p>
        ) : availability.state === "no-installable-scope" ? (
          // Existing role-oriented empty state — copy unchanged.
          <Alert variant="destructive">
            <AlertDescription>
              You need org admin, team admin, or project ownership to install
              extensions.
            </AlertDescription>
          </Alert>
        ) : (
          // Stable picker hook on a wrapper (the shared AccessCombobox owns its
          // own prop contract and does not spread unknown attributes).
          <div data-testid="extension-install-panel-picker">
            <AccessCombobox
              id={pickerId}
              value={value}
              onValueChange={setValue}
              availableScopes={availableScopes}
              isAdmin={false}
              disabledScopes={disabledScopes}
              disabledReasons={disabledReasons}
              // Hide the "owner" row (not an install target). The two workspace
              // AUDIENCE rows are offered with their server-decided state.
              installMode
              installWorkspaceScopes={installWorkspaceScopes}
              // The install side of the card (the extensions drawing,
              // section I.1): the picker is a filled field without an edge
              // at rest, 32px (the Select primitive; the page drew 36px).
              // The fill is the one of the Input and Select primitives
              // (bg-input/50) in both modes; the dark: ground takes the
              // outline Button's dark:bg-transparent away, which would
              // otherwise win in dark mode. The retro pack rule keeps the
              // outline trigger and its dark ground.
              triggerClassName="bg-[var(--extension-picker-ground,color-mix(in_oklab,var(--input)_50%,transparent))] dark:bg-[var(--extension-picker-ground-dark,color-mix(in_oklab,var(--input)_50%,transparent))] border-[var(--extension-picker-edge,transparent)]"
            />
          </div>
        )}
      </div>

      {/* Fixed action row (spec §I.1: Cancel / Install now, right-aligned). */}
      <form action={handleSubmit} className="flex flex-none justify-end gap-2">
        <InstallPanelCancelButton />
        {ready ? <InstallPanelSubmitButton disabled={!selectedOption.committable} /> : null}
      </form>
    </div>
  );
}

/**
 * Pending-aware submit — `useFormStatus` reads the enclosing <form>, so the
 * "Installing…" busy label lives on the panel's own action row.
 */
function InstallPanelSubmitButton({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      data-testid="extension-install-panel-submit"
      data-pending={pending ? "" : undefined}
      className="h-[var(--extension-card-button-height,calc(var(--spacing)*8))] gap-[var(--extension-card-button-gap,calc(var(--spacing)*1.5))] rounded-[var(--extension-card-button-radius,var(--radius-2xl))] [font-size:var(--extension-card-button-text,var(--text-sm))] has-data-[icon=inline-start]:pl-[var(--extension-card-button-icon-pad,calc(var(--spacing)*2.5))] has-data-[icon=inline-end]:pr-[var(--extension-card-button-icon-pad,calc(var(--spacing)*2.5))] [&_svg:not([class*='size-'])]:size-[var(--extension-card-button-icon-size,calc(var(--spacing)*4))] disabled:opacity-70"
    >
      {pending ? "Installing…" : "Install now"}
    </Button>
  );
}
