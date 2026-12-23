"use client";

// The appearance screen's client half (cinatra#4730, #4731). Five cards: mode
// (the person's, applied at once through next-themes, the same road the command
// menu takes), theme pack (the instance's pack, saved with the overrides, and
// the person's own pack, applied at once without a reload, cinatra#4728), the
// theme builder ("Build
// from brand colours", #4731), the override diff on the pack as a table with its
// measured readings and the refusals at their rows, and the branding slot.
//
// The readings are live: every change of the draft goes to the preview road
// (POST /api/admin/appearance/preview), which runs the save road's validator
// and stores nothing, so the table shows the current draft's measurements and
// refusals, not only those of the last write. Saving PUTs the whole set to
// /api/admin/appearance; a 422 carries every refusal and nothing is stored.
//
// Import and export (#4731): "Export as JSON" downloads the draft in the
// stored record's shape (src/lib/theme/theme-file.ts). "Import JSON" reads a
// file, sends it to the preview road and loads it into the draft only when the
// validator passes it; else every refusal shows and the draft stays. The save
// road checks the draft again, so an import never skips a floor. The four
// `data-conformance-id` values are the ids of the design system's appearance
// manifest: theme-file, theme-file-export, theme-file-import, theme-file-refusals.
//
// The upload (#6666): each of the five branding URL fields has an upload
// control beside its input, in the same hidden-file-input pattern as "Import
// JSON". The file goes to POST /api/admin/appearance/branding-asset, which
// checks it, stores it in the draft pack's theme folder and answers with the
// instance path; that path goes into the field like a typed URL, and the save
// road checks and stores it.
//
// The fonts (#6708, new): a card with one family picker per font role (text,
// display, code). Each picker offers "Pack default" and the families the
// application bundles (src/lib/theme/operator-fonts.ts). A choice goes into the
// draft's `shared` overrides like any other token, so the preview, the save
// road and its validator handle it as they handle a colour.
//
// The preview (#4731): a sixth card frames the design fixtures page and paints
// the draft into it as the draft changes (./preview-frame.tsx), so the operator
// sees the draft on real components before a save.

import { useEffect, useMemo, useRef, useState, useTransition, type ChangeEvent } from "react";
import { useTheme } from "next-themes";
import { useMode } from "@cinatra-ai/sdk-ui/use-mode";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Select, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BoundedSelectContent } from "@/components/bounded-overlays";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "@/lib/cinatra-toast";
import { THEME_PACK_COOKIE, resolveThemePack, themePackCookie } from "@/lib/mode";
import { appearanceRows, appearanceSummary, formatMeasured, type AppearanceRow } from "@/lib/theme/appearance-view-model";
import { applyDerivedToDraft, type PreviewResponse } from "@/lib/theme/builder-view-model";
import {
  BRANDING_ASSET_UPLOAD_ROUTE,
  brandingAssetAccept,
  brandingAssetMaxBytes,
  brandingAssetTypeList,
  type BrandingAssetField,
} from "@/lib/theme/branding-asset";
import {
  OVERRIDE_SCOPES,
  THEME_PACKS,
  type OperatorBranding,
  type OperatorThemeSet,
  type OverrideScope,
} from "@/lib/theme/operator-theme";
import {
  FONT_ROLE_LABEL,
  FONT_ROLE_TOKENS,
  fontFamiliesFor,
  fontFamilyOf,
  type FontRoleToken,
} from "@/lib/theme/operator-fonts";
import {
  THEME_FILE_ACCEPT,
  THEME_FILE_MAX_BYTES,
  THEME_FILE_NAME,
  THEME_FILE_TYPE,
  importOutcome,
  parseThemeFile,
  serializeThemeFile,
} from "@/lib/theme/theme-file";
import { tokensOfKind } from "@/lib/theme/theme-pack-values";
import type { Measurement, Refusal } from "@/lib/theme/validate-overrides";

import { BrandBuilder, PREVIEW_ROUTE } from "./brand-builder";
import { PreviewFrame } from "./preview-frame";

type Props = {
  initialSet: OperatorThemeSet;
  initialMeasurements: Measurement[];
};

const MODE_CHOICES = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
] as const;

const PACK_LABEL: Record<(typeof THEME_PACKS)[number], string> = {
  neutral: "Neutral (the default)",
  retro: "Retro (the earlier look)",
};

/** The person's stored pack choice, read from the cookie the layout reads. */
function readPersonPack(): (typeof THEME_PACKS)[number] | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.split("; ").find((part) => part.startsWith(`${THEME_PACK_COOKIE}=`));
  const value = match?.slice(THEME_PACK_COOKIE.length + 1) ?? null;
  return (THEME_PACKS as readonly string[]).includes(value ?? "") ? (value as (typeof THEME_PACKS)[number]) : null;
}

/** Store the person's pack choice (null clears it) and paint the root with the pack that now applies. */
function writePersonPack(pack: (typeof THEME_PACKS)[number] | null, instancePack: string | null): void {
  document.cookie = themePackCookie(pack);
  document.documentElement.setAttribute("data-theme", resolveThemePack(pack, instancePack));
}

/** The picker value for "no choice": the role keeps the face of the pack. */
const PACK_DEFAULT_FONT = "pack-default";

const FONT_ROLE_HINT: Record<FontRoleToken, string> = {
  "--font-sans": "Body text, labels and controls.",
  "--font-display": "Headlines and the wordmark.",
  "--font-mono": "Code, IDs and table headers.",
};

const SCOPE_LABEL: Record<OverrideScope, string> = { shared: "both modes", light: "light", dark: "dark" };
const LIVE_CHECK_DEBOUNCE_MS = 250;

function cloneSet(set: OperatorThemeSet): OperatorThemeSet {
  return {
    pack: set.pack,
    overrides: { shared: { ...set.overrides.shared }, light: { ...set.overrides.light }, dark: { ...set.overrides.dark } },
    branding: { ...set.branding },
  };
}

export function AppearanceScreen({ initialSet, initialMeasurements }: Props) {
  const mode = useMode();
  const { theme: storedPreference, setTheme } = useTheme();

  const [stored, setStored] = useState(initialSet);
  const [draft, setDraft] = useState(() => cloneSet(initialSet));
  const [measurements, setMeasurements] = useState(initialMeasurements);
  const [refusals, setRefusals] = useState<Refusal[]>([]);
  const [expert, setExpert] = useState(false);
  const [personPack, setPersonPack] = useState<(typeof THEME_PACKS)[number] | null>(() => readPersonPack());

  /** Store the person's pack and repaint the root at once: the token blocks
   *  key on `data-theme`, so no code reloads. */
  function choosePersonPack(pack: (typeof THEME_PACKS)[number] | null) {
    writePersonPack(pack, stored.pack);
    setPersonPack(pack);
  }
  const [pending, start] = useTransition();

  const [newToken, setNewToken] = useState("");
  const [newScope, setNewScope] = useState<OverrideScope>("shared");
  const [newValue, setNewValue] = useState("");

  const fileInput = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [importMessages, setImportMessages] = useState<string[]>([]);

  const rows = useMemo(() => appearanceRows(stored, measurements, refusals, draft), [stored, measurements, refusals, draft]);

  // Live checks (#4731): the draft's readings come from the server's validator,
  // never from a client copy of the rules. The stored set needs no round trip:
  // its measurements arrived with the page or the last save.
  const draftKey = JSON.stringify({ overrides: draft.overrides, pack: draft.pack, expert });
  const storedKey = JSON.stringify({ overrides: stored.overrides, pack: stored.pack, expert });
  useEffect(() => {
    if (draftKey === storedKey) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(PREVIEW_ROUTE, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({ set: JSON.parse(draftKey), expert }),
        });
        if (!response.ok) return;
        const json = (await response.json()) as PreviewResponse;
        setMeasurements(json.measurements);
        setRefusals(json.refusals);
      } catch {
        // A failed preview leaves the last readings in place; the save road still decides.
      }
    }, LIVE_CHECK_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [draftKey, storedKey, expert]);

  function applyDerived(set: OperatorThemeSet) {
    setDraft((current) => applyDerivedToDraft(current, { set }));
    toast.success("Derived palette applied as draft. Save to store it.");
  }
  const settable = useMemo(
    () => [...tokensOfKind("colour"), ...tokensOfKind("radius"), ...(expert ? tokensOfKind("shadow") : [])],
    [expert],
  );

  function addOverride() {
    const token = newToken.trim();
    const value = newValue.trim();
    if (!token || !value) return;
    setDraft((current) => {
      const next = cloneSet(current);
      next.overrides[newScope] = { ...next.overrides[newScope], [token]: value };
      return next;
    });
    setNewToken("");
    setNewValue("");
  }

  /** Set one font role in the draft (`shared`: a font holds in both modes), or remove it for the pack default. */
  function chooseFont(token: FontRoleToken, familyId: string) {
    const family = fontFamiliesFor(token).find((candidate) => candidate.id === familyId);
    setDraft((current) => {
      const next = cloneSet(current);
      for (const scope of OVERRIDE_SCOPES) {
        const rest = { ...next.overrides[scope] };
        delete rest[token];
        next.overrides[scope] = rest;
      }
      if (family) next.overrides.shared = { ...next.overrides.shared, [token]: family.value };
      return next;
    });
    setRefusals((current) => current.filter((r) => r.token !== token));
  }

  function removeOverride(token: string) {
    setDraft((current) => {
      const next = cloneSet(current);
      for (const scope of OVERRIDE_SCOPES) {
        const rest = { ...next.overrides[scope] };
        delete rest[token];
        next.overrides[scope] = rest;
      }
      return next;
    });
    setRefusals((current) => current.filter((r) => r.token !== token && r.against !== token));
  }

  /** Download the draft as a JSON file, in the browser; nothing goes to the server. */
  function exportFile() {
    const blob = new Blob([serializeThemeFile(draft)], { type: THEME_FILE_TYPE });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = THEME_FILE_NAME;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  /** Check a chosen file on the preview road; only a file that passes becomes the draft. */
  async function importFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Clear the picker, so the same file can be chosen again after a fix.
    event.target.value = "";
    if (!file) return;
    setImportMessages([]);
    if (file.size > THEME_FILE_MAX_BYTES) {
      setImportMessages([`The file is larger than ${THEME_FILE_MAX_BYTES / 1024} KB.`]);
      return;
    }
    setImporting(true);
    try {
      const parsed = parseThemeFile(await file.text());
      if (!parsed.ok) {
        setImportMessages([parsed.message]);
        return;
      }
      const response = await fetch(PREVIEW_ROUTE, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ set: parsed.candidate, expert }),
      });
      const json = (await response.json()) as PreviewResponse & { error?: string };
      if (!response.ok) {
        setImportMessages([json.error ?? "Could not check the file."]);
        return;
      }
      const outcome = importOutcome(json);
      if (!outcome.ok) {
        setImportMessages(outcome.messages);
        toast.error(`Import refused: ${outcome.messages.length} ${outcome.messages.length === 1 ? "issue" : "issues"}. The draft did not change.`);
        return;
      }
      setDraft(cloneSet(outcome.set));
      setRefusals([]);
      toast.success("File imported as draft. Save to store it.");
    } catch {
      setImportMessages(["Could not read or check the file."]);
    } finally {
      setImporting(false);
    }
  }

  function setBranding(patch: Partial<OperatorBranding>) {
    setDraft((current) => ({ ...current, branding: { ...current.branding, ...patch } }));
  }

  function save() {
    start(async () => {
      try {
        const response = await fetch("/api/admin/appearance", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ set: draft, expert }),
        });
        const json = (await response.json()) as {
          set?: OperatorThemeSet;
          measurements?: Measurement[];
          refusals?: Refusal[];
          error?: string;
        };
        if (response.status === 422 && json.refusals) {
          setRefusals(json.refusals);
          toast.error(`Refused: ${json.refusals.length} ${json.refusals.length === 1 ? "issue" : "issues"}. Nothing was stored.`);
          return;
        }
        if (!response.ok || !json.set || !json.measurements) {
          toast.error(json.error ?? "Could not save the appearance.");
          return;
        }
        setStored(json.set);
        setDraft(cloneSet(json.set));
        setMeasurements(json.measurements);
        setRefusals([]);
        toast.success("Appearance saved. Reload to see it on every page.");
      } catch {
        toast.error("Could not save the appearance.");
      }
    });
  }

  function resetAll() {
    start(async () => {
      try {
        const response = await fetch("/api/admin/appearance", { method: "DELETE" });
        const json = (await response.json()) as { set?: OperatorThemeSet; error?: string };
        if (!response.ok || !json.set) {
          toast.error(json.error ?? "Could not reset the appearance.");
          return;
        }
        setStored(json.set);
        setDraft(cloneSet(json.set));
        setRefusals([]);
        toast.success("Appearance reset to the pack's defaults.");
      } catch {
        toast.error("Could not reset the appearance.");
      }
    });
  }

  const brandingRefusals = refusals.filter((r) => r.rule === "branding");

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Mode</CardTitle>
          <CardDescription>Light or dark, for you. System follows your device. The choice applies at once.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-2">
          {MODE_CHOICES.map((choice) => (
            <Button
              key={choice.value}
              type="button"
              variant={storedPreference === choice.value ? "default" : "outline"}
              aria-pressed={storedPreference === choice.value}
              onClick={() => setTheme(choice.value)}
            >
              {choice.label}
            </Button>
          ))}
          <span className="ml-2 text-sm text-muted-foreground" data-testid="resolved-mode">
            Resolved: {mode}
          </span>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Theme pack</CardTitle>
          <CardDescription>The look of this instance for everyone. Updates to the pack flow through your overrides.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-2">
          {THEME_PACKS.map((pack) => (
            <Button
              key={pack}
              type="button"
              variant={draft.pack === pack ? "default" : "outline"}
              aria-pressed={draft.pack === pack}
              onClick={() => setDraft((current) => ({ ...current, pack }))}
            >
              {PACK_LABEL[pack]}
            </Button>
          ))}
          <span className="ml-2 text-sm text-muted-foreground">Saved with the overrides.</span>
        </CardContent>
        <CardContent className="flex flex-wrap items-center gap-2" data-testid="person-pack">
          <span className="text-sm">For you:</span>
          {([null, ...THEME_PACKS] as const).map((pack) => (
            <Button
              key={pack ?? "instance"}
              type="button"
              variant={personPack === pack ? "default" : "outline"}
              aria-pressed={personPack === pack}
              onClick={() => choosePersonPack(pack)}
            >
              {pack ? PACK_LABEL[pack] : "The instance's pack"}
            </Button>
          ))}
          <span className="ml-2 text-sm text-muted-foreground">Applies at once, in this browser.</span>
        </CardContent>
      </Card>

      <Card data-testid="operator-fonts">
        <CardHeader>
          <CardTitle>Fonts</CardTitle>
          <CardDescription>
            The family of each font role, for everyone on this instance. Only the families this instance serves itself are
            offered, so no page loads a font from another site. Saved with the overrides.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup className="grid gap-4 md:grid-cols-3">
            {FONT_ROLE_TOKENS.map((token) => {
              const chosen = fontFamilyOf(token, draft.overrides.shared[token]);
              const id = `appearance-font-${token.slice("--font-".length)}`;
              return (
                <Field key={token}>
                  <FieldLabel htmlFor={id}>{FONT_ROLE_LABEL[token]}</FieldLabel>
                  <Select value={chosen?.id ?? PACK_DEFAULT_FONT} onValueChange={(value) => chooseFont(token, value)}>
                    <SelectTrigger id={id} className="w-full" data-testid={id}>
                      <SelectValue />
                    </SelectTrigger>
                    <BoundedSelectContent>
                      <SelectItem value={PACK_DEFAULT_FONT}>Pack default</SelectItem>
                      {fontFamiliesFor(token).map((family) => (
                        <SelectItem key={family.id} value={family.id}>
                          {family.label}
                        </SelectItem>
                      ))}
                    </BoundedSelectContent>
                  </Select>
                  <FieldDescription>{FONT_ROLE_HINT[token]}</FieldDescription>
                </Field>
              );
            })}
          </FieldGroup>
        </CardContent>
      </Card>

      <BrandBuilder onApply={applyDerived} pack={draft.pack} />

      <Card>
        <CardHeader>
          <CardTitle>Overrides</CardTitle>
          <CardDescription>
            A diff on top of the pack. Every value is checked on the server before it is stored: text at 4.5:1, boundaries and
            the focus ring at 3:1, the status colours kept apart. The readings below follow the draft as you edit it.{" "}
            {appearanceSummary(rows, stored)}.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Token</TableHead>
                <TableHead>Pack value</TableHead>
                <TableHead>Override</TableHead>
                <TableHead>Check</TableHead>
                <TableHead>State</TableHead>
                <TableHead className="w-0" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="text-muted-foreground">
                    No override. The instance renders the pack as shipped.
                  </TableCell>
                </TableRow>
              ) : (
                rows.map((row) => <OverrideRow key={row.token} row={row} onRemove={() => removeOverride(row.token)} />)
              )}
            </TableBody>
          </Table>

          <FieldGroup className="grid gap-3 md:grid-cols-[1fr_auto_1fr_auto] md:items-end">
            <Field>
              <FieldLabel htmlFor="appearance-token">Token</FieldLabel>
              <Input
                id="appearance-token"
                list="appearance-token-names"
                placeholder="--primary"
                value={newToken}
                onChange={(event) => setNewToken(event.target.value)}
              />
              <datalist id="appearance-token-names">
                {settable.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
            </Field>
            <Field>
              <FieldLabel htmlFor="appearance-scope">Applies in</FieldLabel>
              <NativeSelect
                id="appearance-scope"
                className="w-full"
                value={newScope}
                onChange={(event) => setNewScope(event.target.value as OverrideScope)}
              >
                {OVERRIDE_SCOPES.map((scope) => (
                  <option key={scope} value={scope}>
                    {SCOPE_LABEL[scope]}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field>
              <FieldLabel htmlFor="appearance-value">Value</FieldLabel>
              <Input
                id="appearance-value"
                placeholder="#rrggbb, an rgb or oklch colour, or a length such as 14px"
                value={newValue}
                onChange={(event) => setNewValue(event.target.value)}
              />
            </Field>
            <Button type="button" variant="outline" onClick={addOverride} disabled={!newToken.trim() || !newValue.trim()}>
              Add to diff
            </Button>
          </FieldGroup>

          {/* The drawing's action row: expert mode is a pressed button, not a form choice (specs/neutral/appearance.html). */}
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant={expert ? "secondary" : "outline"}
              aria-pressed={expert}
              onClick={() => setExpert((on) => !on)}
            >
              Expert mode
            </Button>
            <p className="text-sm text-muted-foreground">
              Admits the shadow tokens. The same checks run; expert mode never skips a floor.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3" data-testid="theme-file" data-conformance-id="theme-file">
            <Button
              type="button"
              variant="outline"
              data-conformance-id="theme-file-export"
              onClick={exportFile}
              disabled={refusals.length > 0}
              title={refusals.length > 0 ? "Fix the open issues first; a file with a refused value would not import" : undefined}
            >
              Export as JSON
            </Button>
            <Button
              type="button"
              variant="outline"
              data-conformance-id="theme-file-import"
              onClick={() => fileInput.current?.click()}
              disabled={pending || importing}
            >
              Import JSON
            </Button>
            <Input
              ref={fileInput}
              type="file"
              accept={THEME_FILE_ACCEPT}
              hidden
              aria-label="Import JSON file"
              onChange={importFile}
            />
            <p className="text-sm text-muted-foreground">
              The file holds the pack, the overrides and the branding of the draft. An imported file gets the same checks
              before it becomes the draft.
            </p>
          </div>
          {importMessages.length > 0 ? (
            <Alert variant="destructive" data-testid="import-refusals" data-conformance-id="theme-file-refusals">
              <AlertTitle>The file was not imported</AlertTitle>
              <AlertDescription>
                <ul className="list-disc pl-5">
                  {importMessages.map((message, index) => (
                    <li key={`${index}-${message}`}>{message}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}
        </CardContent>
      </Card>

      <PreviewFrame set={draft} initialMode={mode} />

      <Card>
        <CardHeader>
          <CardTitle>Branding</CardTitle>
          <CardDescription>
            Your name and your marks, shown to everyone on this instance. You may use your own mark; do not alter the Cinatra
            logo or use a name that can be confused with Cinatra. A small line &quot;built with Cinatra&quot; stays visible when the
            slot is filled; it has no switch.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup className="grid gap-4 md:grid-cols-3">
            <Field>
              <FieldLabel htmlFor="branding-name">Product name</FieldLabel>
              <Input
                id="branding-name"
                value={draft.branding.name ?? ""}
                onChange={(event) => setBranding({ name: event.target.value })}
                placeholder="Nordlicht Workspace"
              />
              <FieldDescription>Shown in the title bar and on the sign-in page.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="branding-mark">Mark URL</FieldLabel>
              <Input
                id="branding-mark"
                value={draft.branding.markUrl ?? ""}
                onChange={(event) => setBranding({ markUrl: event.target.value })}
                placeholder="https://cdn.example.com/mark.svg"
              />
              <BrandingUpload
                field="markUrl"
                label="Mark"
                theme={draft.pack}
                value={draft.branding.markUrl}
                onUploaded={(url) => setBranding({ markUrl: url })}
              />
              <FieldDescription>Square logo. https, or a path on this instance.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="branding-wordmark">Wordmark URL</FieldLabel>
              <Input
                id="branding-wordmark"
                value={draft.branding.wordmarkUrl ?? ""}
                onChange={(event) => setBranding({ wordmarkUrl: event.target.value })}
                placeholder="https://cdn.example.com/wordmark.svg"
              />
              <BrandingUpload
                field="wordmarkUrl"
                label="Wordmark"
                theme={draft.pack}
                value={draft.branding.wordmarkUrl}
                onUploaded={(url) => setBranding({ wordmarkUrl: url })}
              />
              <FieldDescription>Wide logo for the sidebar head and the sign-in page.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="branding-favicon">Favicon URL</FieldLabel>
              <Input
                id="branding-favicon"
                value={draft.branding.faviconUrl ?? ""}
                onChange={(event) => setBranding({ faviconUrl: event.target.value })}
                placeholder="https://cdn.example.com/favicon.svg"
              />
              <BrandingUpload
                field="faviconUrl"
                label="Favicon"
                theme={draft.pack}
                value={draft.branding.faviconUrl}
                onUploaded={(url) => setBranding({ faviconUrl: url })}
              />
              <FieldDescription>Icon of the browser tab. https, or a path on this instance.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="branding-dark-mark">Dark mark URL</FieldLabel>
              <Input
                id="branding-dark-mark"
                value={draft.branding.darkMarkUrl ?? ""}
                onChange={(event) => setBranding({ darkMarkUrl: event.target.value })}
                placeholder="https://cdn.example.com/mark-dark.svg"
              />
              <BrandingUpload
                field="darkMarkUrl"
                label="Dark mark"
                theme={draft.pack}
                value={draft.branding.darkMarkUrl}
                onUploaded={(url) => setBranding({ darkMarkUrl: url })}
              />
              <FieldDescription>Square logo for the dark mode. Empty: the dark mode shows the mark.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="branding-dark-wordmark">Dark wordmark URL</FieldLabel>
              <Input
                id="branding-dark-wordmark"
                value={draft.branding.darkWordmarkUrl ?? ""}
                onChange={(event) => setBranding({ darkWordmarkUrl: event.target.value })}
                placeholder="https://cdn.example.com/wordmark-dark.svg"
              />
              <BrandingUpload
                field="darkWordmarkUrl"
                label="Dark wordmark"
                theme={draft.pack}
                value={draft.branding.darkWordmarkUrl}
                onUploaded={(url) => setBranding({ darkWordmarkUrl: url })}
              />
              <FieldDescription>Wide logo for the dark mode. Empty: the dark mode shows the wordmark.</FieldDescription>
            </Field>
          </FieldGroup>
          {brandingRefusals.length > 0 ? (
            <ul className="mt-3 list-disc pl-5 text-sm text-destructive" data-testid="branding-refusals">
              {brandingRefusals.map((refusal) => (
                <li key={`${refusal.token}-${refusal.message}`}>{refusal.message}</li>
              ))}
            </ul>
          ) : null}
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          onClick={save}
          disabled={pending || refusals.length > 0}
          title={refusals.length > 0 ? `${refusals.length} ${refusals.length === 1 ? "issue is" : "issues are"} open; the server would refuse this draft` : undefined}
        >
          Save appearance{refusals.length > 0 ? ` (${refusals.length} open)` : ""}
        </Button>
        <Button type="button" variant="outline" onClick={resetAll} disabled={pending}>
          Remove all overrides and branding
        </Button>
      </div>
    </>
  );
}

function OverrideRow({ row, onRemove }: { row: AppearanceRow; onRemove: () => void }) {
  const stateLabel =
    row.state === "refused" ? "Refused" : row.state === "warning" ? "Warning" : row.state === "ok" ? "Passes" : "No check";
  return (
    <TableRow data-state={row.state} data-token={row.token}>
      <TableCell className="font-mono text-xs">{row.token}</TableCell>
      <TableCell className="font-mono text-xs text-muted-foreground">
        <div>light: {row.pack.light ?? "(none)"}</div>
        <div>dark: {row.pack.dark ?? "(none)"}</div>
      </TableCell>
      <TableCell className="font-mono text-xs">
        {OVERRIDE_SCOPES.filter((scope) => row.override[scope] !== undefined).map((scope) => (
          <div key={scope}>
            {SCOPE_LABEL[scope]}: {row.override[scope]}
          </div>
        ))}
      </TableCell>
      <TableCell className="text-xs">
        <div>light: {formatMeasured(row.measured.light)}</div>
        <div>dark: {formatMeasured(row.measured.dark)}</div>
        {row.refusals.length > 0 ? (
          <ul className="mt-1 list-disc pl-4 text-destructive" data-testid="row-refusals">
            {row.refusals.map((refusal) => (
              <li key={`${refusal.rule}-${refusal.mode ?? ""}-${refusal.against ?? ""}`}>{refusal.message}</li>
            ))}
          </ul>
        ) : null}
      </TableCell>
      <TableCell
        className={
          row.state === "refused"
            ? "text-destructive"
            : row.state === "warning"
              ? "text-mustard-ink"
              : row.state === "ok"
                ? "text-success"
                : "text-muted-foreground"
        }
      >
        {stateLabel}
      </TableCell>
      <TableCell>
        <Button type="button" variant="ghost" size="sm" onClick={onRemove}>
          Remove
        </Button>
      </TableCell>
    </TableRow>
  );
}

/**
 * The upload control of one branding field (#6666): a preview of the current
 * value, one outline button and the hidden file input it opens, the same
 * pattern as "Import JSON". A refused file shows its message at the field and
 * leaves the value as it was.
 */
function BrandingUpload({
  field,
  label,
  theme,
  value,
  onUploaded,
}: {
  field: BrandingAssetField;
  label: string;
  theme: string;
  value: string | undefined;
  onUploaded: (url: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const max = brandingAssetMaxBytes(field);
  // Preview only a value the slot could load, not each keystroke of a URL being typed.
  const preview = value && (value.startsWith("/") || value.startsWith("https://")) ? value : null;

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setMessage(null);
    if (file.size > max) {
      setMessage(`The file is larger than ${max / 1024} KB.`);
      return;
    }
    setUploading(true);
    try {
      const body = new FormData();
      body.set("theme", theme);
      body.set("field", field);
      body.set("file", file);
      const response = await fetch(BRANDING_ASSET_UPLOAD_ROUTE, { method: "POST", body });
      const json = (await response.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!response.ok || !json.url) {
        setMessage(json.error ?? "Could not upload the file.");
        return;
      }
      onUploaded(json.url);
      toast.success(`${label} uploaded as draft. Save to store it.`);
    } catch {
      setMessage("Could not upload the file.");
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="flex flex-col gap-1" data-testid={`branding-upload-${field}`}>
      <div className="flex items-center gap-3">
        <span className="grid size-10 flex-none place-items-center overflow-hidden rounded-md border bg-muted">
          {preview ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={preview} alt="" className="max-h-full max-w-full object-contain" />
          ) : null}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => input.current?.click()}
          disabled={uploading}
        >
          {uploading ? "Uploading" : value ? "Replace" : "Upload"}
        </Button>
        <span className="text-xs text-muted-foreground">
          {brandingAssetTypeList(field)}, up to {max / 1024} KB
        </span>
        <Input
          ref={input}
          type="file"
          accept={brandingAssetAccept(field)}
          hidden
          aria-label={`Upload ${label.toLowerCase()} file`}
          onChange={upload}
        />
      </div>
      {message ? <FieldError>{message}</FieldError> : null}
    </div>
  );
}
