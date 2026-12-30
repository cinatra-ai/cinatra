"use client";

// Renders a `schema-config` connector's declared setup surface WITHOUT shipping
// any connector React. Reads the validated `SchemaConfigSurface`
// vocabulary and composes shadcn primitives per field kind — so a connector that
// declares `cinatra.uiSurface:"schema-config"` configures hot at runtime.
// Named actions + status probes dispatch through the host-owned action endpoint
// (`/api/extensions/{installId}/actions/{actionId}`); extensions never define
// their own Server Actions.
//
// SECURITY: this renderer is pure presentation over a FAIL-CLOSED, parsed surface
// (`parseSchemaConfig` rejected any field carrying an unexpected/executable key).
// No field value is ever spread onto a DOM element or invoked — every value is
// rendered as text or used to choose a host-action id. `select.adminOnly` options
// are filtered against the HOST-evaluated `isAdmin` prop (the host re-rejects an
// admin-only value at the write handler — defense in depth).

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckIcon, CopyIcon, ListIcon, PlusIcon, Trash2Icon, Unplug } from "lucide-react";
// The Connect action's glyph is the first-party joined plug (cinatra#2356) —
// the SAME mark the status badge and the §I card grid draw for Connected.
import { PlugConnected } from "@cinatra-ai/sdk-ui/icons";
import type { ConnectSettings } from "@cinatra-ai/sdk-ui/connect";
import { NangoUserConnectButton } from "@cinatra-ai/sdk-ui/marketplace";
import { toast } from "@/lib/cinatra-toast";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldSet,
} from "@/components/ui/field";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  ConnectorSetupColumns,
  type ConnectorSetupConformanceId,
  type ConnectorSetupState,
} from "@cinatra-ai/sdk-ui/connector-setup-columns";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Button } from "@/components/ui/button";
import { StatusBadge, type StatusBadgeVariant } from "@/components/status-badge";
import { Spinner } from "@/components/ui/spinner";
import { AlertDescription, AlertTitle } from "@/components/ui/alert";
import { StatusAlert, type StatusAlertTone } from "@/components/status-alert";
import { BoundedSelectContent } from "@/components/bounded-overlays";
import {
  Select,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { StatusPill, type StatusPillStatus } from "@/components/ui/status-pill";
import { TabsListRow } from "@/components/tabs-list-row";
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs";
import { connectionRoleOf, HELP_TAB_ID, splitTextLinks } from "@/lib/extension-schema-config";
import type {
  NamedActionField,
  NangoConnectField,
  NonAdminView,
  ValueLineField,
  SchemaConfigField,
  SchemaConfigSurface,
  TextField,
  SecretField,
  SelectField,
  RecordListField,
  RecordListBadgeVariant,
  BannerTone,
  AdvisoryField,
  DynamicSelectOptionsField,
  BooleanField,
  NumberField,
  FreeListField,
} from "@/lib/extension-schema-config";

/** What the host hands the Connect button of a `nango-connect` field. */
export type SchemaConfigSignIn = {
  /** The key of the connection the sign-in saves (the field's `connectionKey`). */
  connectorKey: string;
  frontendConfig: ConnectSettings;
  /** The signed-in person's saved connection, when there is one: a sign-in renews it. */
  connectionId?: string;
};

export type SchemaConfigConnectorFormProps = {
  installId: string;
  packageName: string;
  surface: SchemaConfigSurface;
  /**
   * Whether the viewing actor is a platform admin — HOST-EVALUATED (never derived
   * in the package). Gates `select.adminOnly` options. The host write handler
   * re-rejects an admin-only value from a non-admin, so this is UX scoping only.
   */
  isAdmin?: boolean;
  /** Initial values for text / copyable-credential / select fields, keyed by field key. */
  initialValues?: Record<string, string>;
  /** For a surface with a `nango-connect` field. Absent → its Connect button is off. */
  signIn?: SchemaConfigSignIn;
  /**
   * Field kinds the host renders ELSEWHERE and therefore wants suppressed from
   * the form column. The Model-A setup page (design/specs/app-connectors.html
   * §II) lifts the connector's `status-probe` into the right-column
   * `ConnectionStatusCard`, so it passes `omitFieldKinds={["status-probe"]}` to
   * stop the same probe rendering twice. Filtering is generic and applies to
   * both the flat fields and every tab panel; a suppressed kind carries no form
   * input, so `collectFormInputs()` submission is unaffected.
   */
  omitFieldKinds?: SchemaConfigField["kind"][];
  /**
   * The connector's initial connected state (host readiness — the resolved
   * status-probe signal, the SAME `resolveConnectorBadgeState` seed the
   * right-column status card reads). Seeds the canonical Connect / Disconnect
   * pair: Disconnect is disabled until connected (design §II item 8). A
   * successful `role:"connect"` action flips it true; `role:"disconnect"` flips
   * it false. Absent → treated as not connected.
   */
  initialConnected?: boolean;
  /**
   * The right-column Connection status card (design §II — the narrower 236px
   * column of `ConnectorSetupColumns`). HOST-OWNED and input-free (it must not
   * carry named form controls — `collectFormInputs()` scans the whole form).
   * When present the form OWNS the §II content layout: on a flat surface it
   * renders the two-column grid directly; on a tabbed surface the grid becomes
   * the Setup panel's body so the tablist can sit ABOVE both columns at the
   * Wide width (the tablist is page-header chrome, never inside the content
   * column). Absent → single-column: a right column with nothing to put in it
   * would read worse than no column at all. Since cinatra#3214 the HOST passes
   * this card on EVERY schema-config connector's setup page — the drawing draws
   * one setup shape and names no probe-less exemption — so no product setup
   * surface reaches that branch; only a bare mount (a fixture, a unit test)
   * does.
   */
  aside?: React.ReactNode;
  /**
   * Host-owned content of the fixed SHARING tab — "who else may use each saved
   * connection" (design §II: "Two tabs are fixed and every connector carries
   * both: Setup first and Sharing second", and "sharing is decided on its own
   * tab, never inside Setup"). It is a PANEL of its own, so it is neither part
   * of the Setup body nor replaced by the Setup surface's loading / error
   * treatments.
   *
   * Like `aside` it MUST stay input-free of NAMED form controls: it renders
   * inside the form fieldset, and `collectFormInputs()` scans every named
   * descendant control.
   */
  sharingTab?: React.ReactNode;
  /**
   * Which §II setup surface this form IS: `connector-setup` (the single-
   * connection page) or `connector-multi-setup` (the Setup tab of a
   * many-connections connector, whose right column rolls the connections up
   * instead of showing one status). Forwarded to `ConnectorSetupColumns`,
   * which owns the conformance id — the two shapes share one layout.
   */
  conformanceId?: ConnectorSetupConformanceId;
  /**
   * Current state of the setup surface AND of any custom config tab
   * (`ready` | `loading` | `error`) — the state variants the spec declares on
   * `connector-setup` / `connector-multi-setup` / `connector-config-tab`. The
   * reserved Setup and Help tabs are unaffected.
   */
  conformanceState?: ConnectorSetupState;
};

type ActionResult = { ok: boolean; result?: unknown; error?: string };

/**
 * How long this surface waits for a named action before it stops waiting and
 * says so. Set ABOVE the host dispatch's own bound, so the server's own
 * give-up message normally wins and this is only the backstop for a request
 * that never comes back at all (a dropped connection, a wedged server). Before
 * this bound existed, a press on an action whose handler stopped left the
 * button greyed out forever with no spinner, no message and no way to tell
 * whether anything had happened.
 */
const ACTION_RESPONSE_TIMEOUT_MS = 45_000;

/** The bound as a signal, where the browser supports one. */
function actionTimeoutSignal(): AbortSignal | undefined {
  if (typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") return undefined;
  return AbortSignal.timeout(ACTION_RESPONSE_TIMEOUT_MS);
}

async function invokeAction(installId: string, actionId: string, input: unknown): Promise<ActionResult> {
  try {
    const res = await fetch(`/api/extensions/${encodeURIComponent(installId)}/actions/${encodeURIComponent(actionId)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input ?? {}),
      signal: actionTimeoutSignal(),
    });
    const body = (await res.json().catch(() => ({}))) as { result?: unknown; error?: string };
    return res.ok ? { ok: true, result: body.result } : { ok: false, error: body.error ?? `Request failed (${res.status}).` };
  } catch (e) {
    // An abort is the bound above, never a server answer: say what happened in
    // words the person can act on rather than surfacing "signal is aborted".
    const name = e && typeof e === "object" && "name" in e ? String((e as { name?: unknown }).name) : "";
    if (name === "TimeoutError" || name === "AbortError") {
      return {
        ok: false,
        error:
          "This action did not respond in time and was given up on. It may not have completed — " +
          "reload the page before you try again.",
      };
    }
    return { ok: false, error: e instanceof Error ? e.message : "Request failed." };
  }
}

/** The banner identity an action result asks the form to display (`{ banner }`). */
function bannerNameFromResult(result: unknown): string | null {
  if (result && typeof result === "object" && "banner" in result) {
    const b = (result as { banner?: unknown }).banner;
    return typeof b === "string" && b ? b : null;
  }
  return null;
}

/**
 * The server's OWN text on an action result (`{ message }`) — the dynamic
 * explanation a handler sends alongside its banner name (cinatra#2752). Schema
 * banner variants carry STATIC messages, so this is the only channel a handler
 * has for "why": it must never be discarded on a non-success outcome.
 */
function messageFromResult(result: unknown): string | null {
  if (result && typeof result === "object" && "message" in result) {
    const m = (result as { message?: unknown }).message;
    return typeof m === "string" && m.trim() ? m.trim() : null;
  }
  return null;
}

// A schema-declared banner tone → the cinatraToast variant it toasts as. The
// schema-declared banner variants are the STATIC toast messages an action result
// surfaces (cinatra#1109): a `{ banner: "<name>" }` result toasts that variant's
// message instead of rendering an in-form Alert.
const TONE_TO_TOAST: Record<BannerTone, "success" | "error" | "warning" | "info" | "message"> = {
  default: "message",
  destructive: "error",
  warning: "warning",
  success: "success",
  info: "info",
};

type BannerVariantEntry = { tone: BannerTone; message: string };

/** Flatten every schema-declared banner field's variants (base fields + tabs)
 *  into a name → {tone,message} lookup, so an action result's `{banner}` name
 *  resolves to the STATIC message to toast. */
function collectBannerVariants(surface: SchemaConfigSurface): Record<string, BannerVariantEntry> {
  const out: Record<string, BannerVariantEntry> = {};
  const scan = (fields: SchemaConfigField[]) => {
    for (const field of fields) {
      if (field.kind === "banner") {
        for (const v of field.variants) out[v.name] = { tone: v.tone, message: v.message };
      }
    }
  };
  scan(surface.fields);
  for (const tab of surface.tabs ?? []) scan(tab.fields);
  return out;
}

// The reserved values of the two FIXED tabs. A leading underscore can never be
// a connector tab id (the schema-config KEY_RE requires a leading letter), so
// neither ever collides with a declared tab.
const SETUP_TAB_VALUE = "__setup";
const SHARING_TAB_VALUE = "__sharing";
/** The fixed second tab's label (design §II — the same word on every connector). */
const SHARING_TAB_LABEL = "Sharing";

export function SchemaConfigConnectorForm({
  installId,
  packageName,
  surface,
  isAdmin = false,
  initialValues = {},
  signIn,
  omitFieldKinds,
  initialConnected = false,
  aside,
  sharingTab,
  conformanceId = "connector-setup",
  conformanceState = "ready",
}: SchemaConfigConnectorFormProps) {
  // Kinds the host suppresses from the form column (Model-A lifts `status-probe`
  // into the right-column status card). A Set for O(1) membership; empty/absent
  // omits nothing.
  const omit = omitFieldKinds && omitFieldKinds.length > 0 ? new Set(omitFieldKinds) : null;
  // Shared form-level state driven by action RESULTS:
  //  - `listEpoch`: bumped after every action, so record lists and the options of
  //    dynamic selects are fetched again.
  // Action OUTCOMES (the form-level banner variant + per-row Done/error) now
  // TOAST (cinatra#1109) instead of rendering an in-form Alert. Content-LOAD
  // failures (record-list / dynamic-select fetches) stay inline — they are a
  // persistent "couldn't load" state, not a one-shot action result.
  const [listEpoch, setListEpoch] = useState(0);
  // The Sharing tab (design §II) is a SERVER-rendered node the page hands in:
  // it is composed from the live connection identity rows at request time. A
  // successful action on THIS form can create or drop a connection (a
  // connector's own save road registers the identity row, cinatra#3460), so
  // without re-rendering the server half the Sharing tab keeps answering with
  // the PRE-save state — "no connection saved here yet" — until the person
  // reloads the page by hand (converge round 2, finding 1). `listEpoch` only
  // re-fetches the client-side record lists, so it cannot carry this.
  const router = useRouter();
  // Live connected state driving the canonical Connect / Disconnect pair.
  // Seeded from the host readiness signal; a successful role action mutates it.
  const [connected, setConnected] = useState<boolean>(initialConnected);
  // A new host reading replaces the local state: a sign-in in the connect window
  // is saved outside this form and arrives only with the refreshed page.
  const [hostConnected, setHostConnected] = useState(initialConnected);
  if (hostConnected !== initialConnected) {
    setHostConnected(initialConnected);
    setConnected(initialConnected);
  }
  const bannerVariants = useMemo(() => collectBannerVariants(surface), [surface]);

  const onActionResult = useCallback(
    (result: ActionResult) => {
      // EVERY non-success outcome funnels through here (cinatra#2752): a
      // transport failure, a schema-declared error banner, AND any banner name
      // the surface never declared. The text preference is server-first —
      // the handler's own `message`, then the schema-declared "error" variant's
      // static message, then the action's transport error, then a generic
      // fallback. The tone is the declared "error" variant's tone when it has
      // one, but NEVER a success tone: a failure may not be dressed as one.
      const fail = (message?: string | null) => {
        const declared = bannerVariants["error"];
        const tone = declared && TONE_TO_TOAST[declared.tone] !== "success"
          ? TONE_TO_TOAST[declared.tone]
          : "error";
        toast[tone](message ?? declared?.message ?? result.error ?? "Action failed.");
        setListEpoch((e) => e + 1);
      };

      // The handler's own text, whether it arrived on a transport failure body
      // or inside an `ok` result carrying an error banner.
      const serverMessage = messageFromResult(result.result);
      if (!result.ok) {
        fail(serverMessage);
        return;
      }
      // An `ok` transport says only that the ACTION RAN — not that it
      // succeeded. A handler that returns `{ banner: "error", message }`
      // instead of throwing (the appointment-schedules `addSchedule` shape)
      // used to land on `toast.success("Done.")` with its message discarded,
      // so every failed Add read as success. So:
      //   - a `{ banner: "<name>" }` result the surface DECLARES toasts that
      //     variant's tone (its static message, or the server's when it sent
      //     one on the error path);
      //   - a banner name the surface does NOT declare is an outcome this
      //     shell cannot interpret — it FAILS SAFE to the error path and never
      //     claims success;
      //   - a result with no banner name at all is the plain confirmation.
      const name = bannerNameFromResult(result.result);
      const v = name ? bannerVariants[name] : undefined;
      if (name && !v) {
        fail(serverMessage);
        return;
      }
      if (v) {
        // A declared variant OWNS its tone. Its static message is the default;
        // on the non-success tones the handler's own message wins, because
        // that is where the "why" lives and a static string cannot carry it.
        const tone = TONE_TO_TOAST[v.tone];
        const text = tone === "error" || tone === "warning" ? (serverMessage ?? v.message) : v.message;
        toast[tone](text);
      } else {
        toast.success("Done.");
      }
      // Any successful write may have changed the underlying rows — refresh lists.
      setListEpoch((e) => e + 1);
      // ...and the SERVER half with them, so the Sharing tab reflects a
      // connection this form just saved without a manual reload.
      router.refresh();
    },
    [bannerVariants, router],
  );

  // One field group — shared by the flat form and by each tab panel. Field
  // `key`s are globally unique (parser invariant), so row keys never collide.
  //
  // Canonical connection actions (design §II items 7/8/15/16): any `named-action`
  // carrying a `role` ("connect"/"disconnect") is LIFTED out of the normal
  // one-row-per-field flow and rendered together as ONE side-by-side
  // `ConnectionActionsRow`, at the slot of the FIRST role action. Role-less named
  // actions (e.g. the openai "Save skills administration") render unchanged.
  const renderGroup = (fields: SchemaConfigField[]) => {
    const shown = omit ? fields.filter((f) => !omit.has(f.kind)) : fields;
    const roleActions = shown.filter(
      (f): f is NamedActionField | NangoConnectField => !!connectionRoleOf(f),
    );
    const firstRoleIdx = shown.findIndex((f) => !!connectionRoleOf(f));
    return (
      <FieldGroup>
        {shown.map((field, i) => {
          if (connectionRoleOf(field)) {
            // Render the whole connection-actions row ONCE, at the first role slot.
            return i === firstRoleIdx ? (
              <ConnectionActionsRow
                key="__connection-actions"
                actions={roleActions}
                installId={installId}
                signIn={signIn}
                connected={connected}
                setConnected={setConnected}
                onActionResult={onActionResult}
              />
            ) : null;
          }
          return (
            <SchemaConfigFieldRow
              key={fieldKey(field, i)}
              field={field}
              installId={installId}
              isAdmin={isAdmin}
              initialValues={initialValues}
              connected={connected}
              listEpoch={listEpoch}
              onActionResult={onActionResult}
            />
          );
        })}
      </FieldGroup>
    );
  };

  // The tab strip is NEVER absent (design §II): Setup and Sharing are fixed on
  // every connector, and a connector's own tabs — Help last, already ordered by
  // the parser — extend the strip rather than introducing it.
  const declaredTabs = surface.tabs ?? [];

  // The Setup surface body. With a host `aside` the form owns the §II
  // two-column grid (fields | 236px status card). The host passes one for
  // EVERY schema-config connector since cinatra#3214, so the aside-less
  // single-column branch below is a bare-mount fallback rather than a product
  // shape — there is no probe-less layout any more. Sharing is NOT part of this
  // body: it is the fixed second tab's own panel (cinatra#3374).
  //
  // STATE FORWARDING IS UNCONDITIONAL (#2382 review note 1). It used to be
  // aside-GATED — a probe-less connector could be handed
  // `conformanceState="loading"` and render its fields as if nothing were
  // pending, while the custom config-tab panel below honoured the same prop
  // either way. The two now agree: a non-ready state ALWAYS routes through
  // ConnectorSetupColumns, which keeps the surface mounted with its
  // conformance id and swaps the body for the state's own treatment. The
  // aside only decides the READY shape (two columns vs one).
  const setupFields =
    surface.nonAdminView && !isAdmin ? (
      <NonAdminPanel view={surface.nonAdminView} connected={connected} values={initialValues} />
    ) : (
      renderGroup(surface.fields)
    );
  const showSetupColumns = Boolean(aside) || conformanceState !== "ready";
  const setupBody = (
    <>
      {showSetupColumns ? (
        <ConnectorSetupColumns
          conformanceId={conformanceId}
          state={conformanceState}
          fields={setupFields}
          aside={aside}
        />
      ) : (
        setupFields
      )}
    </>
  );

  // NOTE (design spec: app-connectors §II): the page header carries the
  // connector name + "Connector setup" subtitle, and "the form drops the
  // connector blurb" — so `surface.title` / `surface.description` are
  // deliberately NOT rendered here (they would duplicate the page header).
  return (
    // `data-connected` reflects the form's LIVE connection state — the same
    // `connected` that gates Disconnect. It is the surface's observable
    // "connect -> connected" outcome on a connector that declares NO
    // Disconnect (the multi-connection Setup tab: Connect only), where the
    // gated Disconnect cannot witness the transition.
    <FieldSet
      data-testid="schema-config-form"
      data-package={packageName}
      data-connected={connected ? "" : undefined}
    >
      {/* The FIXED tab strip (design spec: app-connectors §II). Two tabs are
          fixed and every connector carries both — Setup first, Sharing second
          ("who else may use each saved connection"); each declared tab follows,
          and the parser has already ordered the reserved Help tab LAST. The
          strip is therefore never absent: a custom tab extends it rather than
          introducing it. The tab row is page-header chrome: `TabsListRow` sits
          at the Wide column directly beneath the header (its etched rule runs
          right of the last tab — the page passes `divider={false}` so the rules
          never stack), ABOVE the Setup panel's two-column grid — never inside
          the content column. */}
      <Tabs defaultValue={SETUP_TAB_VALUE} className="gap-6">
        <TabsListRow>
          <TabsTrigger value={SETUP_TAB_VALUE}>Setup</TabsTrigger>
          <TabsTrigger value={SHARING_TAB_VALUE}>{SHARING_TAB_LABEL}</TabsTrigger>
          {declaredTabs.map((tab) => (
            <TabsTrigger key={tab.id} value={tab.id}>
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsListRow>
        {/* forceMount EVERY panel so collectFormInputs() — a live-DOM scan of
            the form — still sees inputs on inactive tabs. Radix unmounts
            inactive tab content by default, which would silently drop those
            values on submit. With forceMount Radix keeps the panel mounted but
            no longer sets `hidden`, so we hide the inactive ones ourselves via
            Radix's own `data-state` (display:none keeps inputs collectable). */}
        <TabsContent value={SETUP_TAB_VALUE} forceMount className="data-[state=inactive]:hidden">
          {setupBody}
        </TabsContent>
        {/* Sharing (§II): the connection-sharing panels the HOST composes and
            passes in. It is the only place the sharing question is answered, so
            it is a panel of its own and the Setup surface's loading / error
            treatments do not reach it. A person who has saved no connection
            here sees nothing on it yet — the host passes nothing. */}
        <TabsContent value={SHARING_TAB_VALUE} forceMount className="data-[state=inactive]:hidden">
          {sharingTab}
        </TabsContent>
        {declaredTabs.map((tab) =>
          tab.id === HELP_TAB_ID ? (
            // Reserved Help tab (§II): read-only setup how-to at the Narrow
            // width — bare prose, no form, no Save. Rendered by HelpPanel
            // (advisories become labeled sections; input-bearing
            // kinds are not rendered, so they never enter the submit scan).
            <TabsContent
              key={tab.id}
              value={tab.id}
              forceMount
              className="data-[state=inactive]:hidden"
            >
              <HelpPanel fields={tab.fields} installId={installId} />
            </TabsContent>
          ) : (
            // Custom config tab (§II, surface `connector-config-tab`):
            // content narrows to the Narrow width (max-w-xl · 576px),
            // flush-left beneath the Wide tablist. The panel carries the
            // conformance id + the surface's current state; the two
            // non-ready variants replace the field group IN PLACE so the
            // surface stays mounted (same treatment as ConnectorSetupColumns).
            <TabsContent
              key={tab.id}
              value={tab.id}
              forceMount
              className="data-[state=inactive]:hidden"
            >
              <div
                data-conformance-id="connector-config-tab"
                data-state={conformanceState}
                className="max-w-xl"
              >
                {conformanceState === "loading" ? (
                  <p
                    data-slot="connector-config-tab-loading"
                    aria-busy="true"
                    className="text-sm text-muted-foreground"
                  >
                    Loading settings…
                  </p>
                ) : conformanceState === "error" ? (
                  <FieldError data-slot="connector-config-tab-error">
                    These settings could not be loaded.
                  </FieldError>
                ) : (
                  renderGroup(tab.fields)
                )}
              </div>
            </TabsContent>
          ),
        )}
      </Tabs>
    </FieldSet>
  );
}

/** A declared text with its links; a text without a link stays exactly as it is. */
function LinkedText({ text }: { text: string }) {
  return splitTextLinks(text).map((part, i) => {
    if (typeof part === "string") return <Fragment key={i}>{part}</Fragment>;
    const outside = part.href.startsWith("/") ? {} : { target: "_blank", rel: "noopener noreferrer" };
    return (
      <Link key={i} href={part.href} className="underline underline-offset-4 hover:text-foreground" {...outside}>
        {part.label}
      </Link>
    );
  });
}

/** The Setup tab of a person who is not an administrator (`nonAdminView`). */
function NonAdminPanel({
  view,
  connected,
  values,
}: {
  view: NonAdminView;
  connected: boolean;
  values: Record<string, string>;
}) {
  let missing = false;
  const text = view.connected.replace(/\{([a-zA-Z][\w-]*)\}/g, (_, key: string) => {
    const value = Object.hasOwn(values, key) ? values[key] : "";
    if (!value) missing = true;
    return value;
  });
  return (
    <p
      data-testid="non-admin-view"
      className="rounded-panel border border-dashed border-line bg-surface-muted px-5 py-5 text-sm text-muted-foreground"
    >
      {/* A text that names a value which did not load would read as broken. */}
      {!connected ? view.notConnected : missing ? "Only an administrator can change this connection." : text}
    </p>
  );
}

const subscribeToNothing = () => () => {};

function ValueLineRow({ field, value }: { field: ValueLineField; value?: string }) {
  // The reader's time zone is known only in the browser, so the server draws no time.
  const time = useSyncExternalStore(
    subscribeToNothing,
    () => {
      const date = new Date(value ?? "");
      return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
    },
    () => "",
  );
  const shown = field.format === "datetime" ? time : value;
  if (!shown) return null;
  return (
    <p
      data-testid={`value-line-${field.key}`}
      className={
        field.format === "datetime"
          ? "text-xs uppercase tracking-kicker text-muted-foreground"
          : "text-sm text-muted-foreground"
      }
    >
      {field.label} {shown}
    </p>
  );
}

function fieldKey(field: SchemaConfigField, i: number): string {
  return "key" in field ? field.key : `${field.kind}-${i}`;
}

function SchemaConfigFieldRow({
  field,
  installId,
  isAdmin,
  initialValues,
  connected,
  listEpoch,
  onActionResult,
}: {
  field: SchemaConfigField;
  installId: string;
  isAdmin: boolean;
  initialValues: Record<string, string>;
  connected: boolean;
  listEpoch: number;
  onActionResult: (result: ActionResult) => void;
}) {
  switch (field.kind) {
    case "text":
      return (
        <Field>
          <FieldLabel htmlFor={field.key}>{field.label}</FieldLabel>
          <Input id={field.key} name={field.key} type={field.format} placeholder={field.placeholder} defaultValue={initialValues[field.key]} required={field.required} />
          {field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
        </Field>
      );
    case "secret":
      return (
        <Field>
          <FieldLabel htmlFor={field.key}>{field.label}</FieldLabel>
          <Input id={field.key} name={field.key} type="password" autoComplete="off" placeholder={(connected ? field.connectedPlaceholder : undefined) ?? field.placeholder ?? "••••••••"} required={field.required} />
          <FieldDescription><LinkedText text={field.description ?? "Write-only — the stored value is never shown again."} /></FieldDescription>
        </Field>
      );
    case "copyable-credential":
      return <CopyableCredentialRow field={field} value={initialValues[field.key]} />;
    case "value-line":
      return <ValueLineRow field={field} value={initialValues[field.key]} />;
    case "status-probe":
      return <StatusProbeRow field={field} installId={installId} />;
    case "named-action":
      return <NamedActionRow field={field} installId={installId} onActionResult={onActionResult} />;
    case "repeatable-list":
      return <RepeatableListRow field={field} />;
    case "select":
      return <SelectRow field={field} isAdmin={isAdmin} initialValue={initialValues[field.key]} />;
    case "record-list":
      return <RecordListRow field={field} installId={installId} listEpoch={listEpoch} onActionResult={onActionResult} />;
    case "banner":
      // Schema-declared banner variants are surfaced as TOASTs when an action
      // result selects one (see onActionResult), not as an in-form Alert.
      return null;
    case "advisory":
      return <AdvisoryRow field={field} installId={installId} />;
    case "dynamic-select-options":
      return <DynamicSelectRow field={field} installId={installId} listEpoch={listEpoch} initialValue={initialValues[field.key]} />;
    case "boolean":
      return <BooleanRow field={field} initialValue={initialValues[field.key]} />;
    case "number":
      return <NumberRow field={field} initialValue={initialValues[field.key]} />;
    case "free-list":
      return <FreeListRow field={field} initialValue={initialValues[field.key]} />;
    default:
      return null;
  }
}

function CopyableCredentialRow({ field, value }: { field: Extract<SchemaConfigField, { kind: "copyable-credential" }>; value?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = useCallback(async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard denied — no-op */
    }
  }, [value]);
  return (
    <Field>
      <FieldLabel htmlFor={field.key}>{field.label}</FieldLabel>
      <InputGroup>
        <InputGroupInput id={field.key} readOnly value={value ?? ""} className="font-mono" />
        <InputGroupAddon align="inline-end">
          <InputGroupButton type="button" size="icon-xs" onClick={copy} aria-label={`Copy ${field.label}`} disabled={!value}>
            {copied ? <CheckIcon /> : <CopyIcon />}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      {field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
    </Field>
  );
}

const PROBE_TO_PILL: Record<"idle" | "checking" | "ok" | "error", StatusPillStatus> = {
  idle: "idle",
  checking: "running",
  ok: "approved",
  error: "failed",
};

function StatusProbeRow({ field, installId }: { field: Extract<SchemaConfigField, { kind: "status-probe" }>; installId: string }) {
  const [state, setState] = useState<"idle" | "checking" | "ok" | "error">("idle");
  const [detail, setDetail] = useState<string | null>(null);
  const check = useCallback(async () => {
    setState("checking");
    setDetail(null);
    const r = await invokeAction(installId, field.actionId, {});
    setState(r.ok ? "ok" : "error");
    // Bounded, non-technical (see the record-list note): never the raw
    // action-dispatch text.
    setDetail(r.ok ? null : "This check couldn't run right now.");
  }, [installId, field.actionId]);
  return (
    <Field orientation="horizontal">
      <FieldLabel>{field.label}</FieldLabel>
      <FieldContent className="flex-row items-center gap-3">
        <Button type="button" variant="outline" onClick={check} disabled={state === "checking"}>
          Check
        </Button>
        <StatusPill status={PROBE_TO_PILL[state]} />
        {detail ? <FieldDescription>{detail}</FieldDescription> : field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
      </FieldContent>
    </Field>
  );
}

function NamedActionRow({
  field,
  installId,
  onActionResult,
}: {
  field: Extract<SchemaConfigField, { kind: "named-action" }>;
  installId: string;
  onActionResult: (result: ActionResult) => void;
}) {
  const [pending, setPending] = useState(false);
  const [open, setOpen] = useState(false);
  // The confirm button lives in a PORTAL (outside the form), so the input scan
  // anchors on the TRIGGER, which is inside this form (see collectFormInputs).
  const triggerRef = useRef<HTMLButtonElement>(null);
  const run = useCallback(async (origin: Element | null) => {
    setPending(true);
    const r = await invokeAction(installId, field.actionId, collectFormInputs(origin));
    setPending(false);
    setOpen(false);
    // The outcome (Done. / error / schema-declared banner variant) TOASTs via
    // onActionResult — no in-form "Done."/error text.
    onActionResult(r);
  }, [field.actionId, installId, onActionResult]);
  // The button IS the action: its text is the declared label, with NO FieldLabel
  // row echoing the same text above it (design §II — the form drops the
  // per-action section labels; a custom tab "ends in its own Save").
  if (!field.confirm) {
    return (
      <Field>
        <FieldContent>
          {/* While the action is in flight the button carries the SPINNER the rest
              of the app uses for a pending press (the instance save button, the
              setup Continue button). A greyed-out button alone is not feedback: it reads
              exactly like a button that refused the press. */}
          <Button type="button" className="self-start" onClick={(e) => void run(e.currentTarget)} disabled={pending} aria-busy={pending}>
            {field.label}
            {/* The spinner sits on the primary ground, where the Spinner's own
                text-primary stroke would be the same colour as the button: take
                the colour override the component documents for exactly this
                case, or the wait is invisible. */}
            {pending ? <Spinner className="text-primary-foreground" /> : null}
          </Button>
          {field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
        </FieldContent>
      </Field>
    );
  }
  // A declared `confirm` opens an AlertDialog — never a bare browser prompt
  // (cinatra#3231; connectors surface §II). The declared text is the dialog's
  // body; the action keeps its own label on the confirm button, in the primary
  // (not destructive) treatment — a confirmed named action is consequential,
  // not necessarily destructive.
  return (
    <Field>
      <FieldContent>
        <AlertDialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
          <AlertDialogTrigger asChild>
            <Button ref={triggerRef} type="button" className="self-start" disabled={pending} aria-busy={pending}>
              {field.label}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{field.label}?</AlertDialogTitle>
              <AlertDialogDescription>{field.confirm}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="default"
                data-testid="named-action-confirm"
                disabled={pending}
                aria-busy={pending}
                onClick={(e) => {
                  // Keep the dialog mounted through the async action; `run`
                  // closes it once the request resolves.
                  e.preventDefault();
                  void run(triggerRef.current);
                }}
              >
                {field.label}
                {pending ? <Spinner className="text-primary-foreground" /> : null}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        {field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
      </FieldContent>
    </Field>
  );
}

/**
 * The canonical connection-actions row (design/specs/app-connectors.html §II,
 * "One connection" — items 7/8/15/16). Renders the `role`-bearing named actions
 * SIDE BY SIDE, never stacked: Connect (indigo primary, plug leadingIcon) on the
 * left, Disconnect (destructive red, unplug leadingIcon) on the right. Disconnect
 * is disabled until the connector is connected, and its confirmation is a neutral
 * AlertDialog (never a bare prompt). The icons are the SAME PlugConnected /
 * Unplug the status badge + §I card grid use (cinatra#2356 — the joined plug
 * replaces `PlugZap` on the Connect action; Disconnect and its confirm keep
 * `Unplug`), so the whole surface speaks one status language (item 33).
 */
function ConnectionActionsRow({
  actions,
  installId,
  signIn,
  connected,
  setConnected,
  onActionResult,
}: {
  actions: Array<NamedActionField | NangoConnectField>;
  installId: string;
  signIn?: SchemaConfigSignIn;
  connected: boolean;
  setConnected: (v: boolean) => void;
  onActionResult: (result: ActionResult) => void;
}) {
  // Canonical order is Connect then Disconnect regardless of declared order.
  const connect = actions.find((a) => connectionRoleOf(a) === "connect");
  const disconnect = actions.find(
    (a): a is NamedActionField => connectionRoleOf(a) === "disconnect",
  );
  const row = (
    <div data-testid="connection-actions" className="flex flex-wrap gap-2.5 pt-2">
      {connect?.kind === "nango-connect" ? (
        <SignInButton field={connect} installId={installId} signIn={signIn} connected={connected} />
      ) : connect ? (
        <ConnectButton
          field={connect}
          installId={installId}
          connected={connected}
          onConnected={() => setConnected(true)}
          onActionResult={onActionResult}
        />
      ) : null}
      {disconnect ? (
        <DisconnectButton
          field={disconnect}
          installId={installId}
          connected={connected}
          onDisconnected={() => setConnected(false)}
          onActionResult={onActionResult}
        />
      ) : null}
    </div>
  );
  return connect?.kind === "nango-connect" && connect.description ? (
    <Field>
      {row}
      <FieldDescription><LinkedText text={connect.description} /></FieldDescription>
    </Field>
  ) : (
    row
  );
}

/** Connect of a sign-in at a provider: the host's one connect window and save road. */
function SignInButton({
  field,
  installId,
  signIn,
  connected,
}: {
  field: NangoConnectField;
  installId: string;
  signIn?: SchemaConfigSignIn;
  connected: boolean;
}) {
  const ready = useReadyAnswer(installId, field.readyActionId);
  return (
    <NangoUserConnectButton
      connectorKey={signIn?.connectorKey ?? ""}
      reconnectConnectionId={signIn?.connectionId}
      nangoFrontendConfig={signIn?.frontendConfig}
      connected={connected}
      connectLabel={field.label}
      reconnectLabel={field.connectedLabel ?? field.label}
      leadingIcon={<PlugConnected />}
      disabled={!signIn || ready !== true}
    />
  );
}

/** Connect (role:"connect") — indigo primary + the joined plug. Saves the form inputs. */
function ConnectButton({
  field,
  installId,
  connected,
  onConnected,
  onActionResult,
}: {
  field: NamedActionField;
  installId: string;
  connected: boolean;
  onConnected: () => void;
  onActionResult: (result: ActionResult) => void;
}) {
  const ready = useReadyAnswer(installId, field.readyActionId);
  const [pending, setPending] = useState(false);
  const run = useCallback(async (e: React.MouseEvent<HTMLButtonElement>) => {
    // Scope the input scan to THIS button's own form (see collectFormInputs).
    const origin = e.currentTarget;
    setPending(true);
    const r = await invokeAction(installId, field.actionId, collectFormInputs(origin));
    setPending(false);
    if (r.ok) onConnected();
    onActionResult(r);
  }, [installId, field.actionId, onConnected, onActionResult]);
  return (
    <Button type="button" data-testid="connector-connect" onClick={run} disabled={pending || ready !== true}>
      <PlugConnected />
      {(connected ? field.connectedLabel : undefined) ?? field.label}
    </Button>
  );
}

/**
 * Disconnect (role:"disconnect") — destructive red + unplug, disabled until
 * connected. Its confirmation is a neutral AlertDialog (title "Disconnect
 * connector?", connector-neutral body); `field.confirm` is intentionally NOT
 * used (the dialog is the sole confirmation path, per the vocabulary precedence).
 */
function DisconnectButton({
  field,
  installId,
  connected,
  onDisconnected,
  onActionResult,
}: {
  field: NamedActionField;
  installId: string;
  connected: boolean;
  onDisconnected: () => void;
  onActionResult: (result: ActionResult) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  // The confirm button lives in a PORTAL (outside the form), so it cannot
  // resolve its own form via closest(). Anchor the input scan to the TRIGGER,
  // which is inside this form. (See collectFormInputs.)
  const triggerRef = useRef<HTMLButtonElement>(null);
  const confirm = useCallback(async () => {
    setPending(true);
    const r = await invokeAction(installId, field.actionId, collectFormInputs(triggerRef.current));
    setPending(false);
    setOpen(false);
    if (r.ok) onDisconnected();
    onActionResult(r);
  }, [installId, field.actionId, onDisconnected, onActionResult]);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      {/* asChild trigger (not a bare Button) so Radix owns the trigger ref and
          restores focus to it on Cancel/close — a plain controlled Button leaves
          focus on <body>. `disabled` gates opening until connected. */}
      <AlertDialogTrigger asChild>
        <Button
          ref={triggerRef}
          type="button"
          variant="destructive"
          data-testid="connector-disconnect"
          disabled={!connected}
        >
          <Unplug />
          {field.label}
        </Button>
      </AlertDialogTrigger>
      {/* The confirmation as design/specs/app-connectors.html §II draws it
          ("Example — disconnect · confirmation"; cinatra#3297). The shared
          content keeps the --paper ground (bg-background) and its hairline
          border; the drawing's own box is 16/18/15 padding, a 10px corner, a
          400px measure and its deep shadow. The strong hairline rule stands
          under the TITLE, between the title and the description, so title
          and description share a plain block rather than the shared header,
          whose etched rule would stand under the text. The buttons sit
          right-aligned 10px apart: Cancel is the drawing's outline (the
          surface ground under the strong hairline border, in both palettes)
          beside the red confirm, whose border is the red at 24% and whose
          unplug is 14px (the shared Button's own unsized-icon rule, set to
          size-3.5, so the glyph stays the same bare one the trigger draws). */}
      <AlertDialogContent className="data-[size=default]:max-w-[min(400px,calc(100%-2rem))] rounded-[10px] p-[16px_18px_15px] shadow-[0_24px_60px_rgba(21,33,58,0.34)] data-[size=default]:sm:max-w-[400px]">
        <div>
          {/* The drawing's 15px title and 13px text (cinatra#4123) are the
              named --text-confirm-title and --text-confirm-body roles. Each
              stands on its own plain wrapper with a plain className, never
              cn(): the app's tailwind-merge reads an unknown text-* token as a
              colour, so inside the shared title's or description's cn() it
              would drop the colour or lose to the primitive's text-lg/text-sm.
              The title and the text take the wrapper's size through
              text-[length:inherit] (the one bracket size the lint allows),
              which tailwind-merge does read as a size, so the primitive's
              text-lg/text-sm give way. It stands FIRST in each list: a size
              class displaces an EARLIER leading-* in tailwind-merge. */}
          <div className="text-confirm-title">
            <AlertDialogTitle className="text-[length:inherit] mb-[10px] border-b border-line-strong pb-[9px] font-display leading-normal font-extrabold text-foreground italic">
              Disconnect connector?
            </AlertDialogTitle>
          </div>
          <div className="text-confirm-body">
            <AlertDialogDescription className="text-[length:inherit] leading-[1.55]">
              Disconnect this connector and remove its saved configuration? It will stop working
              until you connect it again.
            </AlertDialogDescription>
          </div>
        </div>
        <AlertDialogFooter className="flex-row justify-end gap-2.5">
          {/* Each button holds the classes of this call site: a class on the
              cancel or the action itself does not replace a class of the
              variant. */}
          <AlertDialogCancel asChild disabled={pending}>
            <Button
              variant="outline"
              className="border-line-strong bg-surface text-foreground dark:border-line-strong dark:bg-surface"
            >
              Cancel
            </Button>
          </AlertDialogCancel>
          <AlertDialogAction
            asChild
            variant="destructive"
            data-testid="connector-disconnect-confirm"
            disabled={pending}
            onClick={(e) => {
              // Keep the dialog mounted through the async action; we close it
              // ourselves in `confirm` once the request resolves.
              e.preventDefault();
              void confirm();
            }}
          >
            <Button
              variant="destructive"
              className="border-destructive/24 [&_svg:not([class*='size-'])]:size-3.5"
            >
              <Unplug />
              {field.label}
            </Button>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * Collect the named text/secret/select inputs in the form into a flat JSON
 * object for a write named action (e.g. createServer). Reads from the live form
 * DOM (the renderer is uncontrolled for these fields). Never includes a field
 * whose name contains "[" (repeatable-list rows are out of scope for a flat
 * create action).
 *
 * `origin` is the element that triggered the action (the action's own button)
 * and is REQUIRED (#2382 review note 3). The collection is scoped to THAT
 * button's own form via `closest()` — a document-wide `querySelector` would
 * silently pick the FIRST schema-config form on the page, so on any page
 * rendering more than one connector form an action would submit a DIFFERENT
 * connector's field values.
 *
 * The parameter was optional, with the document-wide scan surviving as the
 * `undefined` branch "for a caller that opts out entirely". No caller ever
 * did: all three pass an origin. Keeping an unreachable path whose ONLY
 * behaviour is the cross-form leak this function exists to prevent was an
 * invitation for a future call site to reintroduce it, so the branch is gone
 * and the type no longer admits it.
 *
 * FAIL CLOSED whenever the origin resolves to no form — including a `null`
 * origin (a ref that never attached, which is why the parameter stays
 * nullable): submitting SOME OTHER connector's configuration is strictly worse
 * than submitting nothing, so those cases yield {}.
 */
function collectFormInputs(origin: Element | null): Record<string, string> {
  if (typeof document === "undefined") return {};
  const form = origin?.closest<HTMLElement>('[data-testid="schema-config-form"]') ?? null;
  if (!form) return {};
  const out: Record<string, string> = {};
  form
    .querySelectorAll<HTMLInputElement | HTMLSelectElement>("input[name], select[name]")
    .forEach((el) => {
      const name = el.getAttribute("name");
      if (!name || name.includes("[")) return;
      out[name] = el.value;
    });
  return out;
}

function RepeatableListRow({ field }: { field: Extract<SchemaConfigField, { kind: "repeatable-list" }> }) {
  const [rows, setRows] = useState<number[]>([0]);
  const addRow = useCallback(() => setRows((r) => [...r, (r[r.length - 1] ?? 0) + 1]), []);
  const removeRow = useCallback((id: number) => setRows((r) => (r.length > 1 ? r.filter((x) => x !== id) : r)), []);
  return (
    <Field>
      <FieldLabel>{field.label}</FieldLabel>
      <FieldContent className="gap-3">
        {rows.map((id) => (
          <Field key={id} orientation="horizontal" className="items-end">
            {field.itemFields.map((item: TextField | SecretField) => (
              <Field key={item.key} className="flex-1">
                <FieldLabel htmlFor={`${field.key}-${id}-${item.key}`}>{item.label}</FieldLabel>
                <Input
                  id={`${field.key}-${id}-${item.key}`}
                  name={`${field.key}[${id}].${item.key}`}
                  type={item.kind === "secret" ? "password" : (item.format ?? "text")}
                  autoComplete="off"
                />
              </Field>
            ))}
            <Button type="button" variant="outline" size="icon" onClick={() => removeRow(id)} aria-label={`Remove ${field.itemLabel ?? "item"}`} disabled={rows.length <= 1}>
              <Trash2Icon />
            </Button>
          </Field>
        ))}
        <Button type="button" variant="outline" size="sm" className="self-start" onClick={addRow}>
          <PlusIcon data-icon="inline-start" />
          Add {field.itemLabel ?? "item"}
        </Button>
      </FieldContent>
      {field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
    </Field>
  );
}

function SelectRow({
  field,
  isAdmin,
  initialValue,
}: {
  field: SelectField;
  isAdmin: boolean;
  initialValue?: string;
}) {
  // Filter admin-only options against the HOST-evaluated isAdmin flag — a
  // non-admin never sees (nor can pick) an admin-only option. The host write
  // handler re-rejects an admin-only value, so this is UX scoping only.
  const visibleOptions = field.options.filter((o) => isAdmin || !o.adminOnly);
  const fallback = visibleOptions[0]?.value;
  const initial =
    initialValue && visibleOptions.some((o) => o.value === initialValue)
      ? initialValue
      : field.defaultValue && visibleOptions.some((o) => o.value === field.defaultValue)
        ? field.defaultValue
        : fallback;
  const [value, setValue] = useState<string | undefined>(initial);
  return (
    <Field>
      <FieldLabel htmlFor={field.key}>{field.label}</FieldLabel>
      {/* Hidden input carries the selected value into collectFormInputs(). */}
      <Input type="hidden" name={field.key} value={value ?? ""} readOnly />
      <Select value={value} onValueChange={setValue}>
        <SelectTrigger id={field.key} aria-label={field.label}>
          <SelectValue placeholder={field.label} />
        </SelectTrigger>
        <BoundedSelectContent>
          {visibleOptions.map((opt) => (
            <SelectItem key={opt.value} value={opt.value}>
              {opt.label}
            </SelectItem>
          ))}
        </BoundedSelectContent>
      </Select>
      {field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
    </Field>
  );
}

const BADGE_VARIANT_MAP: Record<RecordListBadgeVariant, StatusBadgeVariant> = {
  outline: "outline",
  secondary: "secondary",
  destructive: "destructive",
  success: "success",
  warning: "warning",
  info: "info",
  ghost: "ghost",
  // No Badge "muted" variant — map to the closest neutral.
  muted: "secondary",
};

type RecordRow = Record<string, unknown> & { id?: unknown };

/** Normalize a list action result into an array of row objects. Accepts
 *  `{ servers }`, `{ items }`, `{ rows }`, or a bare array. */
function rowsFromListResult(result: unknown): RecordRow[] {
  if (Array.isArray(result)) return result.filter((r): r is RecordRow => !!r && typeof r === "object");
  if (result && typeof result === "object") {
    for (const key of ["servers", "items", "rows"]) {
      const v = (result as Record<string, unknown>)[key];
      if (Array.isArray(v)) return v.filter((r): r is RecordRow => !!r && typeof r === "object");
    }
  }
  return [];
}

function rowText(row: RecordRow, key: string): string {
  const v = row[key];
  return typeof v === "string" ? v : v == null ? "" : String(v);
}
function rowTruthy(row: RecordRow, key: string): boolean {
  const v = row[key];
  return v === true || (typeof v === "string" && v.length > 0);
}

/**
 * The record-list field (cinatra#3231 brought it onto the ratified drawing):
 *   - zero rows render the drawing's Empty state — "@/components/ui/empty":
 *     centred, the dashed-circle icon, the 14px headline (`emptyState`) over
 *     the 12px helper (`emptyStateDetail.helper`), and ONE primary action
 *     ("Always include a single primary action button — never just empty
 *     text") that moves focus to the field's own add control — the first
 *     input of the add form in this same generated setup form;
 *   - the per-row delete is a destructive action on the setup page, so it
 *     opens an AlertDialog — "a Cancel outline beside the red … confirm —
 *     never a bare browser prompt" (connectors surface §II), the same
 *     primitives Disconnect uses above; its copy stays connector-neutral;
 *   - the field header carries the label and nothing else: the drawing gives
 *     the generated form no per-field header control. The list still reloads
 *     on mount and after every write through the shared list epoch.
 */
function RecordListRow({
  field,
  installId,
  listEpoch,
  onActionResult,
}: {
  field: RecordListField;
  installId: string;
  listEpoch: number;
  onActionResult: (result: ActionResult) => void;
}) {
  const [rows, setRows] = useState<RecordRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // The row whose delete awaits confirmation; drives the ONE AlertDialog below.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const fieldRef = useRef<HTMLDivElement>(null);

  // The fetch body. Returns the resolved state; the caller decides whether to
  // apply it (so the mount/epoch effect can ignore a stale response after
  // unmount). Sets `loading` ASYNCHRONOUSLY (after a microtask) so it is never a
  // synchronous setState inside the effect body.
  const fetchRows = useCallback(async () => {
    await Promise.resolve();
    setLoading(true);
    setError(null);
    const r = await invokeAction(installId, field.listActionId, {});
    setLoading(false);
    return r;
  }, [installId, field.listActionId]);

  const applyResult = useCallback((r: ActionResult) => {
    if (r.ok) {
      setRows(rowsFromListResult(r.result));
    } else {
      setRows([]);
      // Bounded, non-technical. The raw action-dispatch text names package ids
      // and action ids: operator jargon that must not land in a setup field.
      // The declared empty state below still renders, so the field keeps its
      // own guidance while the list is unavailable.
      setError("This list couldn't be loaded right now.");
    }
  }, []);

  // Reload on mount and whenever a write bumps the shared epoch. The fetch's
  // first setState runs after a microtask (see fetchRows), and a stale response
  // is dropped if the row unmounted mid-flight.
  useEffect(() => {
    let active = true;
    void (async () => {
      const r = await fetchRows();
      if (active) applyResult(r);
    })();
    return () => {
      active = false;
    };
  }, [fetchRows, applyResult, listEpoch]);

  const confirmDelete = useCallback(async () => {
    const id = confirmDeleteId;
    if (!field.deleteActionId || id === null) return;
    setConfirmDeleteId(null);
    setDeletingId(id);
    const r = await invokeAction(installId, field.deleteActionId, { id });
    setDeletingId(null);
    onActionResult(r); // bumps the epoch → reload
  }, [confirmDeleteId, field.deleteActionId, installId, onActionResult]);

  // The Empty state's single primary action: move keyboard focus to the add
  // form's first enabled control in this same generated form — the first
  // control that FOLLOWS this field in document order (the add form is
  // declared after the list it feeds; a field declared before the list is not
  // the list's own add control). The field itself carries no input.
  const focusAddControl = useCallback(() => {
    const fieldEl = fieldRef.current;
    const form = fieldEl?.closest<HTMLElement>('[data-testid="schema-config-form"]');
    if (!fieldEl || !form) return;
    const candidates = form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      'input:not([type="hidden"]), select, textarea',
    );
    for (const el of Array.from(candidates)) {
      if (el.disabled || fieldEl.contains(el)) continue;
      if ((fieldEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) === 0) continue;
      el.focus();
      return;
    }
  }, []);

  const helper = field.emptyStateDetail?.helper;
  const actionLabel = field.emptyStateDetail?.actionLabel ?? "Add entry";

  return (
    <Field ref={fieldRef} data-testid={`record-list-${field.listActionId}`}>
      <div data-testid="record-list-header">
        <FieldLabel>{field.label}</FieldLabel>
      </div>
      {field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
      <FieldContent className="gap-2">
        {error ? (
          <StatusAlert tone="destructive" data-testid="record-list-error">
            <AlertDescription>{error}</AlertDescription>
          </StatusAlert>
        ) : null}
        {rows === null && loading ? (
          <FieldDescription>Loading…</FieldDescription>
        ) : rows && rows.length === 0 ? (
          <Empty data-testid="record-list-empty" className="border border-line">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ListIcon aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>{field.emptyState}</EmptyTitle>
              {helper ? <EmptyDescription className="text-xs">{helper}</EmptyDescription> : null}
            </EmptyHeader>
            <EmptyContent>
              <Button type="button" onClick={focusAddControl}>
                <PlusIcon />
                {actionLabel}
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          (rows ?? []).map((row, i) => {
            const id = typeof row.id === "string" ? row.id : null;
            return (
              <div
                key={id ?? i}
                data-testid="record-list-item"
                className="flex items-start justify-between gap-3 rounded-md border border-border p-3"
              >
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="truncate text-sm font-medium">{rowText(row, field.itemTitleKey)}</div>
                  {field.itemSubtitleKey ? (
                    <div className="truncate text-xs text-muted-foreground">{rowText(row, field.itemSubtitleKey)}</div>
                  ) : null}
                  <div className="flex flex-wrap gap-1 pt-1">
                    {field.itemBadges
                      // A showsValue badge is gated on its RENDERED text, not on
                      // rowTruthy: a whitespace-only value would otherwise draw a
                      // visually empty badge carrying only its sr-only qualifier.
                      .filter((b) =>
                        b.showsValue ? rowText(row, b.key).trim().length > 0 : rowTruthy(row, b.key),
                      )
                      .map((b) => (
                        <StatusBadge key={b.key} variant={BADGE_VARIANT_MAP[b.variant]}>
                          {b.showsValue ? (
                            <>
                              <span className="sr-only">{`${b.label}: `}</span>
                              <span data-testid="record-list-badge-value">{rowText(row, b.key)}</span>
                            </>
                          ) : (
                            b.label
                          )}
                        </StatusBadge>
                      ))}
                  </div>
                </div>
                {field.deleteActionId && id ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-label={`Delete ${rowText(row, field.itemTitleKey) || "entry"}`}
                    disabled={deletingId === id}
                    onClick={() => setConfirmDeleteId(id)}
                  >
                    <Trash2Icon />
                  </Button>
                ) : null}
              </div>
            );
          })
        )}
      </FieldContent>
      {field.deleteActionId ? (
        <AlertDialog
          open={confirmDeleteId !== null}
          onOpenChange={(open) => {
            if (!open) setConfirmDeleteId(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete this entry?</AlertDialogTitle>
              <AlertDialogDescription>
                Remove this entry from the list? This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                data-testid="record-list-delete-confirm"
                onClick={(e) => {
                  // Close it ourselves once the id is read (see confirmDelete).
                  e.preventDefault();
                  void confirmDelete();
                }}
              >
                <Trash2Icon />
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </Field>
  );
}

const BANNER_TONE_TO_VARIANT: Record<BannerTone, StatusAlertTone> = {
  default: "default",
  destructive: "destructive",
  warning: "warning",
  success: "success",
  info: "info",
};

/** Shared readiness probe: runs `probeActionId` once and resolves the
 *  host-computed `{ ready }` verdict (`null` while in flight, fail-closed to
 *  `false`; `true` when no action is declared). Used by the inline AdvisoryRow,
 *  the Help-tab sections AND the Connect buttons. */
function useReadyAnswer(installId: string, probeActionId: string | undefined): boolean | null {
  const [ready, setReady] = useState<boolean | null>(null);
  useEffect(() => {
    if (!probeActionId) return;
    let cancelled = false;
    void (async () => {
      const r = await invokeAction(installId, probeActionId, {});
      if (cancelled) return;
      const v =
        r.ok && r.result && typeof r.result === "object" && "ready" in r.result
          ? (r.result as { ready?: unknown }).ready === true
          : false;
      setReady(v);
    })();
    return () => {
      cancelled = true;
    };
  }, [installId, probeActionId]);
  return probeActionId ? ready : true;
}

function AdvisoryRow({ field, installId }: { field: AdvisoryField; installId: string }) {
  const ready = useReadyAnswer(installId, field.probeActionId);
  const text = ready ? field.whenReady : field.whenNotReady;
  if (ready === null || !text) return null;
  return (
    <StatusAlert data-testid="schema-config-advisory" tone={BANNER_TONE_TO_VARIANT[field.tone]}>
      <AlertTitle>{field.label}</AlertTitle>
      <AlertDescription><LinkedText text={text} /></AlertDescription>
    </StatusAlert>
  );
}

/**
 * design/specs/app-connectors.html §II (design#201): schema-declared Help
 * is bare prose at Narrow width. Each advisory keeps its label as the heading
 * and its literal text as the paragraph. Readiness and read-only filtering are
 * unchanged; no connector markup is parsed or executed here.
 */
function HelpPanel({ fields, installId }: { fields: SchemaConfigField[]; installId: string }) {
  const advisories = fields.filter((f): f is AdvisoryField => f.kind === "advisory");
  if (advisories.length === 0) return null;
  return (
    <div data-testid="help-prose" className="flex max-w-xl flex-col gap-5">
      {advisories.map((field, i) => (
        <HelpSection key={`${field.probeActionId}-${i}`} field={field} installId={installId} />
      ))}
    </div>
  );
}

function HelpSection({ field, installId }: { field: AdvisoryField; installId: string }) {
  const ready = useReadyAnswer(installId, field.probeActionId);
  const text = ready ? field.whenReady : field.whenNotReady;
  if (ready !== null && !text) return null;
  return (
    <section data-testid="help-section" className="flex flex-col gap-1">
      <h3 className="m-0 font-display text-sm font-semibold leading-5 text-foreground">{field.label}</h3>
      <p className="m-0 font-sans text-sm leading-6 text-muted-foreground">
        {ready === null || !text ? null : <LinkedText text={text} />}
      </p>
    </section>
  );
}

type FetchedOption = { value: string; label: string };

/**
 * Normalize a dynamic-options action result into `{value,label}[]`. Accepts a
 * bare array, `{ options: [...] }`, or `{ items: [...] }`. Fail-closed: every
 * entry MUST carry a string `value` and `label`; anything else is dropped, and
 * duplicate values are de-duped (first wins). Values/labels are rendered as text
 * only — never spread onto a DOM element.
 */
function optionsFromResult(result: unknown): FetchedOption[] {
  let arr: unknown[] = [];
  if (Array.isArray(result)) arr = result;
  else if (result && typeof result === "object") {
    for (const key of ["options", "items"]) {
      const v = (result as Record<string, unknown>)[key];
      if (Array.isArray(v)) {
        arr = v;
        break;
      }
    }
  }
  const out: FetchedOption[] = [];
  const seen = new Set<string>();
  for (const o of arr) {
    if (!o || typeof o !== "object") continue;
    const value = (o as Record<string, unknown>).value;
    const label = (o as Record<string, unknown>).label;
    if (typeof value !== "string" || !value || typeof label !== "string" || !label) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push({ value, label });
  }
  return out;
}

/**
 * A select whose options are ACTION-SOURCED (cinatra#782). On mount and after every
 * action of the form (a saved key can change what is on offer) it dispatches
 * `optionsAction` through the SAME host action endpoint (`invokeAction`) — no new
 * endpoint — and renders loading / error / empty / populated states. The hidden
 * `input[name=key]` carries the selected value into `collectFormInputs`, mirroring
 * the static `SelectRow`. A stale response after remount/action change is dropped
 * (active-flag pattern, like `RecordListRow`).
 */
function DynamicSelectRow({
  field,
  installId,
  listEpoch,
  initialValue,
}: {
  field: DynamicSelectOptionsField;
  installId: string;
  listEpoch: number;
  initialValue?: string;
}) {
  const [options, setOptions] = useState<FetchedOption[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Seeded with the HYDRATED saved value (cinatra#1082 item 4). The options
  // load can fail, hang, or come back empty — in every one of those states no
  // picker renders, so the user cannot have chosen anything and the hidden
  // input must still carry the saved value. Submitting an empty value from a
  // field nobody could touch asks the connector to rewrite saved configuration
  // (the openai `listModels` case: the options action calls the live provider
  // and fails on a rejected key, yet the form is still saveable).
  const [value, setValue] = useState<string | undefined>(initialValue || undefined);
  // The option the USER has chosen. It outranks the hydrated value while a (re)load is
  // running, and it stays after it: a save reloads the options before the page brings the
  // newly saved value. That value ends it, and so do options that lack it. A load that
  // fails or offers nothing says nothing about it.
  const picked = useRef<string | undefined>(undefined);
  const loadedFor = useRef(initialValue);

  useEffect(() => {
    let active = true;
    const newlyHydrated = loadedFor.current !== initialValue;
    // Without options to choose from the field keeps what it has: the user's choice, else
    // the saved value, else the option it showed. An unloadable picker must not rewrite
    // any of them, and the connector checks what it gets.
    const keepValue = () => {
      const choice = picked.current;
      setValue((shown) => choice || initialValue || (newlyHydrated ? undefined : shown));
    };
    void (async () => {
      // Defer the first setState past a microtask so it is never a synchronous
      // setState inside the effect body (mirrors RecordListRow.fetchRows).
      await Promise.resolve();
      if (!active) return;
      setLoading(true);
      setError(null);
      // Without a choice, a fresh options load starts from the CURRENT hydrated value,
      // so a re-render carrying newly hydrated values never submits the previous
      // one while the load is in flight (or hangs indefinitely).
      keepValue();
      const r = await invokeAction(installId, field.optionsAction, {});
      if (!active) return;
      setLoading(false);
      if (newlyHydrated) picked.current = undefined;
      loadedFor.current = initialValue;
      const opts = r.ok ? optionsFromResult(r.result) : [];
      setOptions(opts);
      // Bounded, non-technical: never the raw action-dispatch text (see the
      // render branch below for why).
      if (!r.ok) setError("options-unavailable");
      if (opts.length === 0) {
        keepValue();
        return;
      }
      if (!opts.some((o) => o.value === picked.current)) picked.current = undefined;
      // The user's choice counts first, then the saved value, even if the list omits it.
      // Without either, use the declared default if offered, then the first option.
      const pick =
        picked.current ||
        initialValue ||
        (field.defaultValue && opts.some((o) => o.value === field.defaultValue) && field.defaultValue) ||
        opts[0].value;
      setValue(pick);
    })();
    return () => {
      active = false;
    };
  }, [installId, field.optionsAction, field.defaultValue, initialValue, listEpoch]);

  return (
    <Field data-testid={`dynamic-select-${field.optionsAction}`}>
      <FieldLabel htmlFor={field.key}>{field.label}</FieldLabel>
      {/* Hidden input carries the selected value into collectFormInputs(). */}
      <Input type="hidden" name={field.key} value={value ?? ""} readOnly />
      {options === null && loading ? (
        <FieldDescription data-testid="dynamic-select-loading">Loading options…</FieldDescription>
      ) : error ? (
        // The options action FAILED. The declared placeholder is the field's own
        // guidance, and it is exactly what the operator needs while the list is
        // unavailable, so it STAYS. Replacing it with the failure was the defect:
        // the setup page then read as broken and lost its next step.
        //
        // The failure itself is reported as a short, bounded note. The raw
        // server text is deliberately NOT rendered: an action-dispatch message
        // is operator jargon (it names package ids and action ids), and a field
        // in a setup form is the wrong place for it. The server log is the
        // operator signal, exactly as it is for a classified install failure.
        <>
          <FieldDescription data-testid="dynamic-select-empty">
            {field.placeholder ?? "No options available."}
          </FieldDescription>
          <FieldDescription data-testid="dynamic-select-error">
            This list couldn&rsquo;t be loaded right now.
          </FieldDescription>
        </>
      ) : options === null || loading ? (
        <FieldDescription data-testid="dynamic-select-loading">Loading options…</FieldDescription>
      ) : options.length === 0 ? (
        <FieldDescription data-testid="dynamic-select-empty">
          {field.placeholder ?? "No options available."}
        </FieldDescription>
      ) : (
        <Select
          value={value}
          onValueChange={(v) => {
            picked.current = v;
            setValue(v);
          }}
        >
          <SelectTrigger id={field.key} aria-label={field.label}>
            <SelectValue placeholder={field.placeholder ?? field.label} />
          </SelectTrigger>
          <BoundedSelectContent>
            {initialValue && !options.some((opt) => opt.value === initialValue) && (
              <SelectItem value={initialValue}>{initialValue}</SelectItem>
            )}
            {options.map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </BoundedSelectContent>
        </Select>
      )}
      {field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
    </Field>
  );
}

/**
 * An on / off choice, drawn as a checkbox (design: app-connectors §II, the
 * config tab's on / off rows; app-components, "Switches are reserved for
 * immediate-effect settings; checkboxes for confirmable form choices"). The
 * value is written only when one of the form's own action buttons runs, so it
 * is a form choice, never a switch. Only the HIDDEN input carries a `name`,
 * serializing `"true"`/`"false"` into `collectFormInputs` (the visible
 * checkbox is nameless); the host write handler parses the exact string, not
 * truthiness. The box comes first with its label beside it, and the description
 * sits below that line at the row's left edge. The box takes its id from
 * `useId`, because its accessible name comes only from the label's `htmlFor`:
 * an id derived from the key could match a sibling field's key or the same row
 * of another mounted form, and the label would then point at that element.
 */
function BooleanRow({ field, initialValue }: { field: BooleanField; initialValue?: string }) {
  const initial = initialValue !== undefined ? initialValue === "true" : field.defaultValue ?? false;
  const [checked, setChecked] = useState<boolean>(initial);
  const boxId = useId();
  return (
    <Field className="gap-1">
      {/* Hidden input is the ONLY named element — collectFormInputs reads it. */}
      <Input type="hidden" name={field.key} value={checked ? "true" : "false"} readOnly />
      <div className="flex items-center gap-2">
        <Checkbox id={boxId} checked={checked} onCheckedChange={(next) => setChecked(next === true)} />
        <FieldLabel htmlFor={boxId}>{field.label}</FieldLabel>
      </div>
      {field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
    </Field>
  );
}

/**
 * A numeric input with optional min/max/step. Uncontrolled so `collectFormInputs`
 * reads `el.value`; the min/max/step attributes are UX only — the host write
 * handler is the authoritative clamp.
 */
function NumberRow({ field, initialValue }: { field: NumberField; initialValue?: string }) {
  return (
    <Field>
      <FieldLabel htmlFor={field.key}>{field.label}</FieldLabel>
      <Input
        id={field.key}
        name={field.key}
        type="number"
        inputMode="numeric"
        min={field.min}
        max={field.max}
        step={field.step}
        placeholder={field.placeholder}
        required={field.required}
        defaultValue={initialValue ?? (field.defaultValue !== undefined ? String(field.defaultValue) : undefined)}
      />
      {field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
    </Field>
  );
}

/**
 * An add/remove editor for a free-form string list. The visible entry inputs are
 * NAMELESS; a single hidden `input[name=key]` carries the non-empty entries as a
 * JSON `string[]` so it round-trips through `collectFormInputs` (which skips
 * indexed `key[i]` names). The host write handler `JSON.parse`s + re-validates it.
 */
function FreeListRow({ field, initialValue }: { field: FreeListField; initialValue?: string }) {
  const parseInitial = (): string[] => {
    if (!initialValue) return [""];
    try {
      const parsed = JSON.parse(initialValue);
      if (Array.isArray(parsed)) {
        const strings = parsed.filter((s): s is string => typeof s === "string");
        return strings.length > 0 ? strings : [""];
      }
    } catch {
      /* not JSON — start empty */
    }
    return [""];
  };
  const [entries, setEntries] = useState<string[]>(parseInitial);
  const setEntry = useCallback((i: number, v: string) => {
    setEntries((prev) => prev.map((e, idx) => (idx === i ? v : e)));
  }, []);
  const addEntry = useCallback(() => setEntries((prev) => [...prev, ""]), []);
  const removeEntry = useCallback(
    (i: number) => setEntries((prev) => (prev.length > 1 ? prev.filter((_, idx) => idx !== i) : [""])),
    [],
  );
  const serialized = JSON.stringify(entries.map((e) => e.trim()).filter((e) => e.length > 0));
  return (
    <Field>
      <FieldLabel>{field.label}</FieldLabel>
      {/* Single hidden input carries the whole list as JSON into collectFormInputs. */}
      <Input type="hidden" name={field.key} value={serialized} readOnly />
      <FieldContent className="gap-2">
        {entries.map((entry, i) => (
          <Field key={i} orientation="horizontal" className="items-end">
            <Input
              className="flex-1"
              aria-label={`${field.itemLabel ?? field.label} ${i + 1}`}
              placeholder={field.placeholder}
              value={entry}
              onChange={(e) => setEntry(i, e.target.value)}
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={() => removeEntry(i)}
              aria-label={`Remove ${field.itemLabel ?? "entry"}`}
              disabled={entries.length <= 1}
            >
              <Trash2Icon />
            </Button>
          </Field>
        ))}
        <Button type="button" variant="outline" size="sm" className="self-start" onClick={addEntry}>
          <PlusIcon data-icon="inline-start" />
          Add {field.itemLabel ?? "entry"}
        </Button>
      </FieldContent>
      {field.description ? <FieldDescription><LinkedText text={field.description} /></FieldDescription> : null}
    </Field>
  );
}
