import { Suspense } from "react";

import { ProviderSelect } from "@/app/connectors/email/provider-select";
import { SearchParamToast, type SearchParamToastConfig } from "@/components/search-param-toast";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import { setCapabilityProviderAction } from "./capability-provider-actions";
import type { CapabilityProviderChoice } from "./capability-provider-choices";

// Kept in lockstep with the codes ./capability-provider-actions.ts emits.
const PROVIDER_FLASH_TOASTS: SearchParamToastConfig[] = [
  { param: "saved", value: "provider", message: "Provider saved.", variant: "success" },
  { param: "error", value: "unknown-capability", message: "That setting isn't recognized.", variant: "error" },
  { param: "error", value: "provider-not-installed", message: "That provider isn't installed. Choose another one.", variant: "error" },
  { param: "error", value: "provider-not-usable", message: "That provider can't be used for this, so nothing was saved. Choose another one.", variant: "error" },
];

/**
 * The provider choice of each capability several installed connectors provide
 * (cinatra#5122). Same select, row and section layout as the email connectors
 * page. Draws no section when there is nothing to choose. The caller renders
 * it for a platform admin only; the action checks the admin again.
 */
export function CapabilityProviderSection({ choices }: { choices: CapabilityProviderChoice[] }) {
  return (
    <>
      <Suspense fallback={null}>
        <SearchParamToast toasts={PROVIDER_FLASH_TOASTS} />
      </Suspense>
      {choices.length > 0 ? (
        <section data-testid="capability-providers" className="soft-panel mt-6 rounded-panel p-5">
          <p className="text-base font-semibold text-foreground">Providers</p>
          <p className="mt-1 text-sm text-muted-foreground">
            More than one installed connector offers each of these. Choose which one is used.
          </p>

          <div className="mt-4 flex flex-col gap-5">
            {choices.map((choice) => (
              <form
                key={choice.capability}
                action={setCapabilityProviderAction}
                className="grid items-end gap-3 border-t border-line pt-4 sm:grid-cols-[1fr_auto]"
              >
                <Input type="hidden" name="capability" value={choice.capability} />
                <div>
                  <p className="text-sm font-semibold text-foreground">{choice.label}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{choice.automatic}</p>
                  <Field className="mt-3">
                    <FieldLabel>Provider</FieldLabel>
                    {/* The key remounts the select on the saved value: the
                        browser resets the form after the action. */}
                    <ProviderSelect
                      key={choice.stored}
                      name="packageName"
                      defaultValue={choice.stored}
                      placeholder="Automatic"
                      options={choice.options}
                    />
                  </Field>
                </div>
                <Button type="submit">Save</Button>
              </form>
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}
