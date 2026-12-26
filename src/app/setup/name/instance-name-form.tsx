import { AlertDescription } from "@/components/ui/alert";
import { StatusAlert } from "@/components/status-alert";
import {
  GuardedTraderQuestion,
  TraderQuestionGuard,
  type TraderQuestionPreview,
} from "@/components/trader-question";
import { Field, FieldLabel } from "@/components/ui/field";
import { getNamespaceMutabilityCopy } from "@/lib/instance-identity-copy";

import { saveInstanceIdentityAction } from "./actions";
import {
  InstanceDisplayNameInput,
  InstanceNamespaceInput,
  SubmitContinueButton,
} from "./instance-namespace-input";

/**
 * The form of the setup wizard's name step. Render it inside
 * NamespaceValidationProvider. Only the design-fixtures conformance page passes
 * the preview props.
 */
export function InstanceNameForm({
  displayName,
  namespace,
  isMarketplaceManaged,
  asksTrader,
  ...preview
}: {
  displayName: string;
  namespace: string;
  isMarketplaceManaged: boolean;
  asksTrader: boolean;
} & TraderQuestionPreview) {
  const idPrefix = preview.idPrefix ?? "";

  return (
    <TraderQuestionGuard asks={asksTrader} {...preview}>
      <form
        id={`${idPrefix}instance-name-form`}
        action={saveInstanceIdentityAction}
        className="grid gap-4"
      >
        <Field>
          <FieldLabel htmlFor={`${idPrefix}instance-display-name`}>Instance display name</FieldLabel>
          <InstanceDisplayNameInput defaultValue={displayName} idPrefix={idPrefix} />
          <span className="text-xs font-normal text-muted-foreground">
            Human-readable name shown wherever this Cinatra instance is referenced. Typing here
            auto-fills the namespace below until you edit it directly.
          </span>
        </Field>

        <Field>
          <FieldLabel>Instance namespace</FieldLabel>
          <StatusAlert tone="info">
            <AlertDescription>{getNamespaceMutabilityCopy(isMarketplaceManaged)}</AlertDescription>
          </StatusAlert>
          <InstanceNamespaceInput defaultValue={namespace} />
          <span className="text-xs font-normal text-muted-foreground">
            Machine-readable name used to uniquely identify this instance. Lowercase letters,
            digits, and hyphens only; 2–39 characters.
          </span>
        </Field>

        {/* Registering this instance as a marketplace vendor needs the
            person's trader declaration (marketplace#354). */}
        {asksTrader ? <GuardedTraderQuestion /> : null}

        {/* Continue button stays inside the form so useFormStatus() can read
            its pending lifecycle. SubmitContinueButton composes the
            namespace-validity gate with the form-pending gate and renders
            <Spinner> during pending. */}
        <div className="flex justify-end mt-2">
          <SubmitContinueButton />
        </div>
      </form>
    </TraderQuestionGuard>
  );
}
