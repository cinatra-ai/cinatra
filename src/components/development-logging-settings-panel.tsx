import { FormActions } from "@/components/form-actions";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { loggingFieldName, shownLogsField } from "@/lib/development-logging-field";

/** One row of the form. `id` is the name its checkbox posts under (`<id>LoggingEnabled`). */
export type DevelopmentLoggingRow = {
  id: string;
  label: string;
  description: string;
  enabled: boolean;
  directory: string;
};

type DevelopmentLoggingSettingsPanelProps = {
  providers: DevelopmentLoggingRow[];
  action: (formData: FormData) => void | Promise<void>;
  clearAction: (formData: FormData) => void | Promise<void>;
};

const CLEAR_FORM_ID = "clear-log-entries";

export function DevelopmentLoggingSettingsPanel({
  providers,
  action,
  clearAction,
}: DevelopmentLoggingSettingsPanelProps) {
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-col gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-foreground">API Logging</h2>
        </div>
        <p className="max-w-[64ch] text-sm leading-[1.55] text-pretty text-muted-foreground">
          Choose which provider request and response payloads Cinatra should persist locally for debugging.
        </p>
      </div>

      <form action={action} className="mt-6 flex flex-col gap-4">
        {providers.map((provider) => (
          <Label key={provider.id} className="flex items-start gap-3 rounded-control border border-line bg-surface-strong px-4 py-4">
            <Input type="hidden" name={shownLogsField(provider.enabled)} value={provider.id} />
            {/* The key: a box takes a new setting, also after somebody changed it. */}
            <Checkbox
              key={String(provider.enabled)}
              name={loggingFieldName(provider.id)}
              defaultChecked={provider.enabled}
              className="mt-1"
            />
            <span className="flex flex-col gap-1">
              <span className="text-sm font-semibold text-foreground">{provider.label}</span>
              <span className="text-sm leading-6 text-muted-foreground">{provider.description}</span>
              <code className="mt-1 rounded-control border border-line bg-surface-muted px-3 py-2 text-sm text-foreground">
                {provider.directory}
              </code>
            </span>
          </Label>
        ))}

        <FormActions main={<Button type="submit">Save logging administration</Button>}>
          {/* The button belongs to the form below. In this form it would be the
              first submit button, which is the default button of the form. */}
          <Button type="submit" form={CLEAR_FORM_ID} variant="destructive">
            Delete all log entries
          </Button>
        </FormActions>
      </form>
      <form id={CLEAR_FORM_ID} action={clearAction} className="hidden" />
    </section>
  );
}
