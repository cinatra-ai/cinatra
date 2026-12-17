"use client";
/**
 * The org review-policy BOUNDS editor (cinatra#2047 defect D-3).
 *
 * The lattice's outermost layer finally has a product affordance: this is where an
 * organization expresses a `required` floor or a `forbidden` ceiling over a
 * checkpoint, keyed by the lattice's FULL tuple — checkpoint · artifact type ·
 * destination class · origin kind — with `*` admitted as the artifact-type
 * wildcard. The store's specificity rule (an EXACT artifact type beats `*` over
 * the same checkpoint/destination/origin) is stated on the surface, because a
 * bound you cannot predict is a bound you cannot safely set.
 *
 * ONE client island for the whole tab: the add/replace form and every row's
 * retract button share a single action state, so a save and a retract can never
 * report over each other. Both actions re-validate authorization server-side —
 * `canWrite` here only decides what is RENDERED, never what is permitted.
 */
import { useActionState } from "react";
import { useFormStatus } from "react-dom";

import type { LifecyclePolicyRuleRow } from "@cinatra-ai/agents/lifecycle-policy-store";
import {
  DESTINATION_CLASSES,
  LIFECYCLE_CHECKPOINTS,
  LIFECYCLE_ORIGIN_KINDS,
} from "@/lib/lifecycle/lifecycle-policy";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import type {
  ReviewPolicyActionState,
} from "@/app/configuration/artifacts/review-policy-actions";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

// The native select draws its own field. The call site gives the width only.
const FIELD = "w-full";

function SubmitButton({ children }: { children: React.ReactNode }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="sm" disabled={pending}>
      {children}
    </Button>
  );
}

function RetractButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="sm" variant="ghost" disabled={pending}>
      Retract
    </Button>
  );
}

export function ReviewPolicyEditor({
  rules,
  canWrite,
  upsertAction,
  deleteAction,
}: {
  rules: LifecyclePolicyRuleRow[];
  canWrite: boolean;
  upsertAction: (
    prev: ReviewPolicyActionState,
    formData: FormData,
  ) => Promise<ReviewPolicyActionState>;
  deleteAction: (
    prev: ReviewPolicyActionState,
    formData: FormData,
  ) => Promise<ReviewPolicyActionState>;
}) {
  const [upsertState, runUpsert] = useActionState<ReviewPolicyActionState, FormData>(
    upsertAction,
    { status: "idle" },
  );
  const [deleteState, runDelete] = useActionState<ReviewPolicyActionState, FormData>(
    deleteAction,
    { status: "idle" },
  );
  // Both actions feed ONE message line, and the MOST RECENT result must win.
  // Comparing by status alone would let a single retract shadow every later save
  // for the rest of the page's life, so each result carries the moment it was
  // produced and the newer stamp wins.
  const state = (deleteState.at ?? 0) > (upsertState.at ?? 0) ? deleteState : upsertState;

  return (
    <div className="flex flex-col gap-4" data-testid="review-policy-editor">
      <div className="overflow-hidden rounded-lg border border-line bg-surface-strong">
        <Table>
          <TableHeader>
            <TableRow>
              {[
                "Checkpoint",
                "Artifact type",
                "Destination",
                "Origin",
                "Bound",
                "",
              ].map((h, i) => (
                <TableHead key={h || `col-${i}`}>{h}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rules.length === 0 ? (
              <TableRow>
                <TableCell
                  className="py-6 text-center whitespace-normal text-muted-foreground"
                  colSpan={6}
                  data-testid="review-policy-empty"
                >
                  This organization expresses no bounds — every checkpoint runs on
                  the core defaults.
                </TableCell>
              </TableRow>
            ) : (
              rules.map((r) => {
                return (
                  <TableRow key={r.id} data-testid="review-policy-row">
                    <TableCell className="font-semibold text-foreground">{r.checkpoint}</TableCell>
                    <TableCell className="font-mono text-xs text-foreground">{r.artifactType}</TableCell>
                    <TableCell className="text-muted-foreground">{r.destinationClass}</TableCell>
                    <TableCell className="text-muted-foreground">{r.originKind}</TableCell>
                    <TableCell className="font-semibold text-foreground">{r.bound}</TableCell>
                    <TableCell>
                      {canWrite ? (
                        <form action={runDelete}>
                          <Input type="hidden" name="checkpoint" value={r.checkpoint} readOnly />
                          <Input
                            type="hidden"
                            name="artifactType"
                            value={r.artifactType}
                            readOnly
                          />
                          <Input
                            type="hidden"
                            name="destinationClass"
                            value={r.destinationClass}
                            readOnly
                          />
                          <Input type="hidden" name="originKind" value={r.originKind} readOnly />
                          <RetractButton />
                        </form>
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {canWrite ? (
        <form
          action={runUpsert}
          className="flex flex-col gap-3 rounded-lg border border-line bg-surface-strong p-4"
          data-testid="review-policy-form"
        >
          <div className="grid gap-3 md:grid-cols-3 lg:grid-cols-5">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="rp-checkpoint" className="text-xs">
                Checkpoint
              </Label>
              <NativeSelect id="rp-checkpoint" name="checkpoint" className={FIELD} defaultValue="review">
                {LIFECYCLE_CHECKPOINTS.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="rp-type" className="text-xs">
                Artifact type
              </Label>
              <Input
                id="rp-type"
                name="artifactType"
                defaultValue="*"
                className="h-9 text-xs"
                placeholder="* or a type id"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="rp-destination" className="text-xs">
                Destination class
              </Label>
              <NativeSelect
                id="rp-destination"
                name="destinationClass"
                className={FIELD}
                defaultValue="none"
              >
                {DESTINATION_CLASSES.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="rp-origin" className="text-xs">
                Origin kind
              </Label>
              <NativeSelect
                id="rp-origin"
                name="originKind"
                className={FIELD}
                defaultValue="agent_produced"
              >
                {LIFECYCLE_ORIGIN_KINDS.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="rp-bound" className="text-xs">
                Bound
              </Label>
              <NativeSelect id="rp-bound" name="bound" className={FIELD} defaultValue="required">
                <option value="required">required</option>
                <option value="forbidden">forbidden</option>
              </NativeSelect>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <SubmitButton>Save bound</SubmitButton>
            <span className="text-xs text-muted-foreground">
              An exact artifact type beats <span className="font-mono">*</span> for the
              same checkpoint, destination and origin. Removing a bound returns that
              key to the core defaults.
            </span>
          </div>
        </form>
      ) : (
        <p className="text-xs text-muted-foreground">
          You can view this organization&apos;s bounds but not change them.
        </p>
      )}

      {state.status !== "idle" ? (
        <p
          className={
            state.status === "error"
              ? "text-xs font-semibold text-destructive"
              : "text-xs text-muted-foreground"
          }
          data-testid="review-policy-message"
          data-status={state.status}
          role="status"
        >
          {state.message}
        </p>
      ) : null}
    </div>
  );
}
