"use client";

// A general A2UI surface renderer (cinatra#5670). It draws what the surface
// reader accepts, the components of the surface catalogue (cinatra#5649:
// Column, Text, ChoicePicker, Button, TextField, CheckBox, and each custom
// component the catalogue declares, by `A2UI_SURFACE_CUSTOM_DRAWERS`: today
// LinkSuggestionText, SearchableRowPick and LabelledValuePick),
// with the product's primitives, one
// drawing per component name (`A2UI_SURFACE_DRAWERS`, which a test holds equal
// to the catalogue's names), and reports a pressed button's action as the
// reader resolves it.
// Every text is drawn as a text node, never as markup. It is mounted by the
// run panel for a gate's choice surface (cinatra#5785), for a plain input
// step's form surface and for a step's custom component surface (cinatra#5649).
//
// A surface the reader refuses, and a surface whose action the reader refuses
// to resolve, are drawn as the product's line for a view that cannot be drawn;
// a refused action is not reported.
//
// Public entry: `@cinatra-ai/agents/a2ui-surface-renderer`.

import { Fragment, useId, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { COMPONENT_STEP_VALUE_PATH } from "@cinatra-ai/agent-ui-protocol/choice-translator";
import {
  A2UI_COMPONENT_STEP_COMPONENT_ID,
  A2UI_SURFACE_BOUNDS,
  A2UI_SURFACE_CATALOGUE,
  a2uiCustomValueProblem,
  a2uiFieldProblem,
  readA2UiSurface,
  resolveA2UiAction,
  type A2UiCustomNode,
  type A2UiDefaultComponentName,
  type A2UiFieldNode,
  type A2UiJsonObject,
  type A2UiJsonValue,
  type A2UiSurfaceCatalogue,
  type A2UiSurfaceModel,
  type A2UiSurfaceNode,
} from "@cinatra-ai/agent-ui-protocol/surface-reader";
import { ArrowRight, CircleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import { Textarea } from "@/components/ui/textarea";

/** The product's line for a view that cannot be drawn (src/app/artifacts/[id]/error.tsx). */
export const A2UI_SURFACE_UNAVAILABLE_TEXT = "This view could not be rendered";

/**
 * The label of the disabled Continue a failed read draws under its alert
 * (artifact review spec, section I, run-list-step-error). A failed read's
 * surface carries no submit action, so the control the step would have is
 * drawn unavailable, in the host's own word for it.
 */
export const A2UI_FAILED_READ_CONTINUE_TEXT = "Continue";

/**
 * The waiting pill a choice surface draws beside its question (artifact review
 * spec, section I: run-list-step-multi-pick and run-list-step-error draw
 * "Awaiting your picks", the one-pick step "Awaiting your pick"). The wording
 * follows the step's selection, which the surface's data model states.
 */
export const A2UI_CHOICE_WAITING_ONE_TEXT = "Awaiting your pick";
export const A2UI_CHOICE_WAITING_SEVERAL_TEXT = "Awaiting your picks";

export type A2UiSurfaceAction = {
  name: string;
  context: Record<string, A2UiJsonValue>;
  /** The surface's inputs by their value path, as answered; only where the surface has an input. */
  fields?: Record<string, A2UiJsonValue>;
};

export type A2UiSurfaceRendererProps = {
  /** The unchecked frames of one surface, in order (the run stream hook's `a2uiSurfaces[id]`). */
  frames: unknown;
  /** Called with a pressed button's action name and its context, each binding resolved. */
  onAction: (action: A2UiSurfaceAction) => void;
  /** Disables every option and every button. */
  disabled: boolean;
  /**
   * The design spec anchor of the reading the caller draws (cinatra#5785). It
   * is put on the drawn surface only, never on the line for a view that cannot
   * be drawn.
   */
  conformanceId?: string;
  /**
   * The catalogue the frames are read against and the drawings of its custom
   * components. The product's screens pass neither and so use the product's
   * catalogue and its frozen map of drawings; only a test passes its own.
   */
  catalogue?: A2UiSurfaceCatalogue;
  customDrawers?: Readonly<Record<string, A2UiCustomDrawing>>;
};

/**
 * What the drawing of a custom component is given: the properties its schema
 * accepted (data the surface carries), its value and a way to change it. It
 * is given nothing of the run, the step or the surface, and fetches nothing.
 */
export type A2UiCustomDrawingProps = {
  props: A2UiJsonObject;
  value: A2UiJsonValue;
  onValueChange: (next: A2UiJsonValue) => void;
  disabled: boolean;
  /** An element id of its own, unique on the page. */
  elementId: string;
};
export type A2UiCustomDrawing = ComponentType<A2UiCustomDrawingProps>;

/** The components a choice surface is made of (the choice translator's): an input of a form makes no choice surface. */
const CHOICE_SURFACE_COMPONENTS: ReadonlySet<string> = new Set<A2UiDefaultComponentName>(["Column", "Text", "ChoicePicker", "Button"]);

function plainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Whether the frames of a gate's surface are a choice surface as core's choice
 * translator publishes it (cinatra#5785): every component it defines is one of
 * the choice surface's kinds (Column, Text, ChoicePicker, Button), and its
 * latest whole data model states the choice's read (`read` "ok" or "failed")
 * over a list of `rows`. Any other surface published for a gate (a form, a
 * table, a review of an output) is not, and the gate keeps its own screen.
 */
export function isA2UiChoiceSurface(frames: unknown): boolean {
  if (!Array.isArray(frames)) return false;
  let data: Record<string, unknown> | null = null;
  let components = 0;
  for (const frame of frames) {
    const message = plainObject(plainObject(frame)?.message);
    if (message === null) return false;
    const update = plainObject(message.updateComponents);
    if (update !== null) {
      if (!Array.isArray(update.components)) return false;
      for (const c of update.components) {
        const kind = plainObject(c)?.component;
        if (typeof kind !== "string" || !CHOICE_SURFACE_COMPONENTS.has(kind)) return false;
        components += 1;
      }
    }
    const model = plainObject(message.updateDataModel);
    if (model !== null && (model.path === undefined || model.path === "/")) data = plainObject(model.value);
  }
  return components > 0 && data !== null && (data.read === "ok" || data.read === "failed") && Array.isArray(data.rows);
}

/** The components a plain input step's form surface is made of (cinatra#5649). */
const FORM_SURFACE_COMPONENTS: ReadonlySet<string> = new Set<A2UiDefaultComponentName>(["Column", "Text", "TextField", "CheckBox", "ChoicePicker", "Button"]);

/**
 * Whether the frames of a gate's surface are a form surface as core's form
 * compiler publishes it (cinatra#5649): every component it defines is one of
 * the form's kinds, and its latest whole data model holds the form's lists of
 * `names` and `values` and no `rows` (so it is no choice surface). The run
 * panel draws it only for a gate whose schema takes the form.
 */
export function isA2UiFormSurface(frames: unknown): boolean {
  if (!Array.isArray(frames)) return false;
  let data: Record<string, unknown> | null = null;
  let components = 0;
  for (const frame of frames) {
    const message = plainObject(plainObject(frame)?.message);
    if (message === null) return false;
    const update = plainObject(message.updateComponents);
    if (update !== null) {
      if (!Array.isArray(update.components)) return false;
      for (const c of update.components) {
        const kind = plainObject(c)?.component;
        if (typeof kind !== "string" || !FORM_SURFACE_COMPONENTS.has(kind)) return false;
        components += 1;
      }
    }
    const model = plainObject(message.updateDataModel);
    if (model !== null && (model.path === undefined || model.path === "/")) data = plainObject(model.value);
  }
  return components > 0 && data !== null && Array.isArray(data.names) && Array.isArray(data.values) && !Object.hasOwn(data, "rows");
}

/** The default components a step's custom component surface holds beside its one component (cinatra#5649). */
const COMPONENT_SURFACE_FRAME: ReadonlySet<string> = new Set<A2UiDefaultComponentName>(["Column", "Text", "Button"]);

/**
 * Whether the frames of a gate's surface are the surface of a step that names
 * a custom component, as core's step compiler publishes it (cinatra#5649):
 * exactly one component of the step's own id, which is no default component,
 * the others a column, texts and buttons, and a latest whole data model that
 * holds the component's value and nothing of a form or a choice. Whether the
 * catalogue declares that component is the reader's reading when it is drawn.
 */
export function isA2UiComponentSurface(frames: unknown): boolean {
  if (!Array.isArray(frames)) return false;
  let data: Record<string, unknown> | null = null;
  const asked = new Set<string>();
  for (const frame of frames) {
    const message = plainObject(plainObject(frame)?.message);
    if (message === null) return false;
    const update = plainObject(message.updateComponents);
    if (update !== null) {
      if (!Array.isArray(update.components)) return false;
      for (const c of update.components) {
        const component = plainObject(c);
        const kind = component?.component;
        if (typeof kind !== "string") return false;
        if (COMPONENT_SURFACE_FRAME.has(kind)) continue;
        if (component?.id !== A2UI_COMPONENT_STEP_COMPONENT_ID || Object.hasOwn(A2UI_SURFACE_CATALOGUE.default, kind)) return false;
        asked.add(kind);
      }
    }
    const model = plainObject(message.updateDataModel);
    if (model !== null && (model.path === undefined || model.path === "/")) data = plainObject(model.value);
  }
  return asked.size === 1 && data !== null && Object.keys(data).length === 1 && Object.hasOwn(data, COMPONENT_STEP_VALUE_PATH.slice(1));
}

/** The list step anchors of the artifact review spec (section I) a choice surface draws. */
export type ChoiceSurfaceListStepAnchor = "run-list-step-multi-pick" | "run-list-step-error";

/**
 * The list step anchor a choice surface's frames draw (cinatra#5785), or null:
 * "run-list-step-error" when its latest whole data model states a failed read,
 * "run-list-step-multi-pick" when its read is "ok" and it defines a
 * ChoicePicker that takes several picks. A one-pick picker, an empty list and
 * any frames that are not a choice surface draw no list step anchor.
 */
export function choiceSurfaceListStepAnchor(frames: unknown): ChoiceSurfaceListStepAnchor | null {
  if (!isA2UiChoiceSurface(frames)) return null;
  let read: unknown = null;
  let multiple = false;
  for (const frame of frames as unknown[]) {
    const message = plainObject(plainObject(frame)?.message);
    const update = plainObject(message?.updateComponents);
    if (update !== null && Array.isArray(update.components)) {
      for (const c of update.components) {
        const component = plainObject(c);
        if (component?.component === "ChoicePicker" && component.variant === "multipleSelection") multiple = true;
      }
    }
    const model = plainObject(message?.updateDataModel);
    if (model !== null && (model.path === undefined || model.path === "/")) read = plainObject(model.value)?.read;
  }
  if (read === "failed") return "run-list-step-error";
  return read === "ok" && multiple ? "run-list-step-multi-pick" : null;
}

type Picker = Extract<A2UiSurfaceNode, { component: "ChoicePicker" }>;

function pickersOf(node: A2UiSurfaceNode): Picker[] {
  if (node.component === "ChoicePicker") return [node];
  if (node.component === "Column") return node.children.flatMap(pickersOf);
  return node.component === "Button" ? pickersOf(node.child) : [];
}

const isField = (node: A2UiSurfaceNode): node is A2UiFieldNode =>
  node.component === "TextField" || node.component === "CheckBox";

function fieldsOf(node: A2UiSurfaceNode): A2UiFieldNode[] {
  if (isField(node)) return [node];
  if (node.component === "Column") return node.children.flatMap(fieldsOf);
  return node.component === "Button" ? fieldsOf(node.child) : [];
}

function customsOf(node: A2UiSurfaceNode): A2UiCustomNode[] {
  if (node.component === "custom") return [node];
  if (node.component === "Column") return node.children.flatMap(customsOf);
  return node.component === "Button" ? customsOf(node.child) : [];
}

/**
 * The scaffolding of one input, as the product's schema form draws a field:
 * its label (the required mark, or "(optional)", kept out of the accessible
 * name), the control, then the error text in the destructive ink.
 */
function FieldFrame({ controlId, label, required, error, errorId, children }: { controlId: string; label: string | null; required: boolean; error: string | null; errorId: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2" data-a2ui-field="">
      {label === null ? null : (
        <Label htmlFor={controlId} className="text-foreground">
          {label}
          {required ? <span aria-hidden="true"> *</span> : <span aria-hidden="true" className="ml-1 font-normal text-muted-foreground">(optional)</span>}
        </Label>
      )}
      {children}
      {error === null ? null : (
        <p id={errorId} className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

const TEXT_CLASS = {
  h1: "text-xl font-semibold",
  h2: "text-lg font-semibold",
  h3: "text-base font-semibold",
  h4: "text-sm font-semibold",
  h5: "text-sm font-semibold",
  caption: "text-xs text-muted-foreground",
  body: "text-sm",
} as const;
const HEADING_LEVEL = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, caption: null, body: null } as const;
const BUTTON_VARIANT = { primary: "default", default: "outline", borderless: "ghost" } as const;

function Unavailable() {
  return (
    <p className="text-sm text-muted-foreground" data-a2ui-surface="unavailable">
      {A2UI_SURFACE_UNAVAILABLE_TEXT}
    </p>
  );
}

type NodeOf<K extends string> = Extract<A2UiSurfaceNode, { component: K }>;

/** What the drawing of one component reads: the surface's state, and the node's own place. */
type DrawContext = {
  model: A2UiSurfaceModel;
  disabled: boolean;
  onAction: (action: A2UiSurfaceAction) => void;
  /** Marks these frames as refused: the reader refused a pressed button's action. */
  refuseFrames: () => void;
  pickers: Picker[];
  selectionOf: (p: Picker) => string[];
  pick: (p: Picker, next: string[]) => void;
  /** The surface's inputs; an input's value (the person's, else the model's); a change of it; its shown error. */
  fields: A2UiFieldNode[];
  valueOf: (f: A2UiFieldNode) => unknown;
  setValue: (f: A2UiFieldNode, next: string | boolean) => void;
  /** The error text of an input the person has changed, or null. */
  shownError: (f: A2UiFieldNode) => string | null;
  /** The surface's custom components, a component's value (the person's, else the model's), and the catalogue they are read against. */
  customs: A2UiCustomNode[];
  customValueOf: (c: A2UiCustomNode) => A2UiJsonValue;
  catalogue: A2UiSurfaceCatalogue;
  failedRead: boolean;
  choiceSurface: boolean;
  questionRow: (question: NodeOf<"Text">) => ReactNode;
  draw: (node: A2UiSurfaceNode, inline: boolean, inAlert?: boolean) => ReactNode;
  /** The node's element id: its component id encoded, joined with "/", which the encoding never leaves. */
  elementId: string;
  inline: boolean;
  inAlert: boolean;
};

/**
 * The drawing of each default component of the surface catalogue, by its
 * name: the one map from a name to its drawing. Its names are the catalogue's
 * default part (a test holds them equal), the components the reader accepts.
 * Frozen, so no module can replace or add a drawing at run time.
 */
type Drawers = { readonly [K in A2UiDefaultComponentName]: (node: NodeOf<K>, at: DrawContext) => ReactNode };
export const A2UI_SURFACE_DRAWERS: Drawers = Object.freeze<Drawers>({
  Column: (node, { model, failedRead, choiceSurface, questionRow, draw }) => {
    if (failedRead && node === model.root) {
      // A list that could not be read (spec: run-list-step-error): the
      // question, then the host's message as an alert in the empty message's
      // place (any retry the step declares inside it), then Continue
      // unavailable over a hairline.
      const [question, ...rest] = node.children;
      return (
        <div key={node.id} className="flex flex-col gap-3">
          {question === undefined ? null : question.component === "Text" ? questionRow(question) : draw(question, false)}
          {/* The design keeps the message in ink; only the icon and the border are red. */}
          <Alert variant="destructive" className="text-foreground *:data-[slot=alert-description]:text-foreground">
            <CircleAlert aria-hidden="true" />
            <AlertDescription className="flex flex-wrap items-start justify-between gap-3 text-foreground">
              <span className="min-w-0 flex-1">{rest.filter((c) => c.component === "Text").map((c) => draw(c, true))}</span>
              {rest.filter((c) => c.component === "Button").map((c) => draw(c, false, true))}
            </AlertDescription>
          </Alert>
          <div className="flex justify-end border-t border-line pt-3">
            <Button type="button" variant="default" disabled>
              {A2UI_FAILED_READ_CONTINUE_TEXT}
              <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      );
    }
    if (choiceSurface && node === model.root && node.children[0]?.component === "Text") {
      const [question, ...rest] = node.children;
      return (
        <div key={node.id} className="flex flex-col gap-3">
          {questionRow(question as NodeOf<"Text">)}
          {rest.map((child) => draw(child, false))}
        </div>
      );
    }
    return (
      <div key={node.id} className="flex flex-col gap-3">
        {node.children.map((child) => draw(child, false))}
      </div>
    );
  },
  Text: (node, { elementId, inline }) => {
    const level = HEADING_LEVEL[node.variant];
    const Tag = inline ? "span" : "p";
    return (
      <Tag key={node.id} id={elementId} className={TEXT_CLASS[node.variant]} {...(level === null ? {} : { role: "heading", "aria-level": level })}>
        {node.text}
      </Tag>
    );
  },
  Button: (node, { model, disabled, onAction, refuseFrames, pickers, selectionOf, fields, valueOf, customs, customValueOf, catalogue, choiceSurface, draw, inAlert }) => {
    // The pickers whose selection this button's action reads.
    const bound = pickers.flatMap((p) => (p.valuePath !== null && node.action.context.some((e) => e.path === p.valuePath) ? [{ p, path: p.valuePath }] : []));
    // Held while a picker is below its minimum, an input breaks one of its checks or a custom component holds a value its schema refuses.
    const short =
      bound.some(({ p }) => selectionOf(p).length < p.minSelected) ||
      fields.some((f) => a2uiFieldProblem(f, valueOf(f)) !== null) ||
      customs.some((c) => a2uiCustomValueProblem(c, customValueOf(c), catalogue) !== null);
    const press = () => {
      const result = resolveA2UiAction(
        model,
        node.id,
        bound.map(({ p, path }) => ({ path, selected: selectionOf(p) })),
        [...fields.map((f) => ({ path: f.valuePath, value: valueOf(f) })), ...customs.map((c) => ({ path: c.valuePath, value: customValueOf(c) }))],
        catalogue,
      );
      if (!result.ok) {
        refuseFrames();
        return;
      }
      const context = Object.fromEntries(result.context.map((e) => [e.key, e.value]));
      onAction(result.fields.length === 0 ? { name: result.name, context } : { name: result.name, context, fields: Object.fromEntries(result.fields.map((f) => [f.path, f.value])) });
    };
    const control = (
      <Button key={node.id} type="button" size={inAlert ? "sm" : undefined} variant={BUTTON_VARIANT[node.variant]} disabled={disabled || short} onClick={press}>
        {draw(node.child, true)}
        {/* The gate's primary Continue carries its arrow, on a choice or a form surface alike. */}
        {(choiceSurface || node.variant === "primary") && !inAlert ? <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" /> : null}
      </Button>
    );
    // A button inside the failed read's alert is its Try again, drawn small.
    if (inAlert) return control;
    return (
      // The control floor every gate page draws: right-aligned over a hairline.
      <div key={node.id} className="flex justify-end border-t border-line pt-3">
        {control}
      </div>
    );
  },
  ChoicePicker: (node, { elementId, disabled, selectionOf, pick }) => {
    const selected = selectionOf(node);
    const optionId = (i: number) => `${elementId}/option-${i}`;
    const detailId = (i: number) => `${optionId(i)}/detail`;
    // Each option is a row card; a picked row takes the primary border.
    const option = (o: Picker["options"][number], i: number, control: ReactNode) => (
      <div
        key={o.value}
        className={`flex items-start gap-2.5 rounded-control border px-3 py-2.5 ${selected.includes(o.value) ? "border-primary bg-primary/5" : "border-line bg-surface-strong"}`}
      >
        {control}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Label htmlFor={optionId(i)} className="font-semibold text-foreground">
            {o.label}
          </Label>
          {o.detail === null ? null : (
            <span id={detailId(i)} className="font-mono text-fact-line text-muted-foreground">
              {o.detail}
            </span>
          )}
        </div>
      </div>
    );
    const described = (o: Picker["options"][number], i: number) => (o.detail === null ? undefined : detailId(i));
    if (!node.multiple) {
      return (
        <RadioGroup key={node.id} className="gap-2" aria-label={node.label ?? undefined} value={selected[0] ?? ""} onValueChange={(v) => pick(node, [v])} disabled={disabled}>
          {node.options.map((o, i) => option(o, i, <RadioGroupItem id={optionId(i)} value={o.value} aria-describedby={described(o, i)} />))}
        </RadioGroup>
      );
    }
    return (
      <div key={node.id} role="group" aria-label={node.label ?? undefined} className="grid gap-2">
        {node.options.map((o, i) =>
          option(
            o,
            i,
            <Checkbox
              id={optionId(i)}
              checked={selected.includes(o.value)}
              disabled={disabled}
              aria-describedby={described(o, i)}
              onCheckedChange={(on) => pick(node, on === true ? [...selected, o.value] : selected.filter((v) => v !== o.value))}
            />,
          ),
        )}
      </div>
    );
  },
  TextField: (node, { elementId, disabled, valueOf, setValue, shownError }) => {
    const error = shownError(node);
    const errorId = `${elementId}/error`;
    const value = String(valueOf(node));
    const shared = {
      id: elementId,
      value,
      disabled,
      maxLength: A2UI_SURFACE_BOUNDS.textLength,
      className: "border-line",
      "aria-required": node.required || undefined,
      "aria-invalid": error !== null || undefined,
      "aria-describedby": error === null ? undefined : errorId,
    };
    return (
      <FieldFrame key={node.id} controlId={elementId} label={node.label} required={node.required} error={error} errorId={errorId}>
        {node.variant === "longText" ? (
          <Textarea {...shared} rows={3} onChange={(e) => setValue(node, e.target.value)} />
        ) : (
          <Input {...shared} type={node.variant === "number" ? "number" : "text"} inputMode={node.variant === "number" ? "decimal" : undefined} onChange={(e) => setValue(node, e.target.value)} />
        )}
      </FieldFrame>
    );
  },
  CheckBox: (node, { elementId, disabled, valueOf, setValue }) => (
    // The schema form's box row: the box, then its label beside it.
    <div key={node.id} className="flex items-start gap-3" data-a2ui-field="">
      <Checkbox id={elementId} checked={valueOf(node) === true} disabled={disabled} onCheckedChange={(on) => setValue(node, on === true)} />
      <Label htmlFor={elementId} className="text-foreground">
        {node.label}
      </Label>
    </div>
  ),
});

/** A link a person may pick in a `LinkSuggestionTextView`: its title and its address. */
type LinkSuggestion = { title: string; url: string };

/**
 * The look of a text with link suggestions (cinatra#5649), drawn only from
 * what it is given: its label (with the required mark), an optional
 * description, then a pick of one of the links by its title, or a text box
 * when no link is given. Picking a link answers `linkPrefix` followed by its
 * address; the picked link is the one whose address the value holds.
 *
 * It is the look of the older call-to-action field renderer
 * (`cta-renderer.tsx`), which a test holds equal. The older renderer does not
 * import it: three API routes reach that renderer through the package entry
 * but not this module, so sharing it would add this module to their graphs,
 * which are at their ceilings. The older renderer is deleted once no pinned
 * flow asks for its kind.
 */
function LinkSuggestionTextView({
  controlId,
  label,
  required,
  description,
  placeholder,
  pickPlaceholder,
  links,
  linkPrefix,
  value,
  onChange,
  disabled,
}: {
  controlId: string;
  label: string;
  required: boolean;
  description?: string;
  placeholder?: string;
  pickPlaceholder: string;
  links: readonly LinkSuggestion[];
  linkPrefix: string;
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
}) {
  const pickedUrl = links.find((l) => value.includes(l.url))?.url ?? "";
  const pick = (url: string) => {
    const link = links.find((l) => l.url === url);
    onChange(link ? `${linkPrefix}${link.url}` : "");
  };
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={controlId} className="text-foreground">
        {label}
        {required && <span className="ml-1 text-destructive">*</span>}
      </Label>
      {description && <p className="text-xs text-muted-foreground">{description}</p>}

      {links.length > 0 ? (
        <Select value={pickedUrl} onValueChange={pick} disabled={disabled}>
          <SelectTrigger id={controlId} className="border-line">
            <SelectValue placeholder={pickPlaceholder} />
          </SelectTrigger>
          <SelectContent>
            {links.map((l) => (
              <SelectItem key={l.url} value={l.url}>
                {l.title}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <Textarea id={controlId} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} placeholder={placeholder} rows={3} className="border-line" />
      )}
    </div>
  );
}

/** The pick's placeholder when the step gives none. */
export const LINK_SUGGESTION_PICK_PLACEHOLDER = "Select a link";

/**
 * The drawing of the catalogue's `LinkSuggestionText`: its properties as the
 * schema accepted them, its value and its change. It draws nothing (so the
 * surface holds no input) for properties the schema does not accept.
 */
function LinkSuggestionTextDrawing({ props, value, onValueChange, disabled, elementId }: A2UiCustomDrawingProps) {
  const read = A2UI_SURFACE_CATALOGUE.custom.LinkSuggestionText.properties.safeParse(props);
  if (!read.success) return null;
  const p = read.data;
  return (
    <LinkSuggestionTextView
      controlId={elementId}
      label={p.label}
      required={p.required === true}
      description={p.description}
      placeholder={p.placeholder}
      pickPlaceholder={p.pickPlaceholder ?? LINK_SUGGESTION_PICK_PLACEHOLDER}
      links={p.links}
      linkPrefix={p.linkPrefix ?? ""}
      value={typeof value === "string" ? value : ""}
      onChange={onValueChange}
      disabled={disabled}
    />
  );
}

/** A row a person may pick in a `SearchableRowPickView`: its id, its title, an optional badge and optional facts. */
type PickableRow = { id: string; title: string; badge?: string; facts?: readonly string[] };

/**
 * The look of a pick of one row with a search (cinatra#5649), drawn only from
 * what it is given: its label (with the required mark) and an optional
 * description, a search field that narrows the given rows by their title in
 * the browser, then each row as a card (its title, its badge, its facts on one
 * line) that a person presses to pick it; the picked row is the one whose id
 * the value holds. Without a row, or without a row that matches the search,
 * it draws the matching text in a card.
 *
 * It is the look of the older list pick renderer (`list-picker-renderer.tsx`)
 * as it replays a step, which a test holds equal. The older renderer does not
 * import it, for the reason given at `LinkSuggestionTextView`.
 */
function SearchableRowPickView({
  label,
  required,
  description,
  searchPlaceholder,
  emptyText,
  noMatchText,
  rows,
  value,
  onChange,
  disabled,
}: {
  label: string;
  required: boolean;
  description?: string;
  searchPlaceholder: string;
  emptyText: string;
  noMatchText: string;
  rows: readonly PickableRow[];
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
}) {
  const [search, setSearch] = useState("");
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q === "" ? rows : rows.filter((r) => r.title.toLowerCase().includes(q));
  }, [rows, search]);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="font-sans text-sm font-bold text-foreground">
          {label}
          {required ? " *" : ""}
        </span>
      </div>
      {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Input type="search" placeholder={searchPlaceholder} value={search} onChange={(e) => setSearch(e.target.value)} disabled={disabled} className="sm:max-w-sm" aria-label={searchPlaceholder} />
      </div>

      {shown.length === 0 ? (
        <Card className="border-line bg-surface">
          <CardContent className="py-6 text-center text-sm text-muted-foreground">{rows.length === 0 ? emptyText : noMatchText}</CardContent>
        </Card>
      ) : (
        <div className="flex flex-col gap-2">
          {shown.map((row) => {
            const picked = value === row.id;
            const facts = row.facts ?? [];
            return (
              <Card
                key={row.id}
                role="button"
                tabIndex={disabled ? -1 : 0}
                aria-pressed={picked}
                data-selected={picked ? "true" : "false"}
                onClick={() => {
                  if (!disabled) onChange(row.id);
                }}
                onKeyDown={(e) => {
                  if (disabled) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onChange(row.id);
                  }
                }}
                className={["cursor-pointer transition-colors", picked ? "border-primary bg-primary/5" : "border-line bg-surface hover:border-primary/50", disabled ? "opacity-50 cursor-not-allowed" : ""].filter(Boolean).join(" ")}
              >
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <span className="flex-1 truncate">{row.title}</span>
                    {row.badge === undefined ? null : <Badge variant="secondary">{row.badge}</Badge>}
                  </CardTitle>
                </CardHeader>
                {facts.length === 0 ? null : (
                  <CardContent className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                    {facts.map((fact, i) => (
                      <Fragment key={i}>
                        {i === 0 ? null : <span aria-hidden="true">·</span>}
                        <span>{fact}</span>
                      </Fragment>
                    ))}
                  </CardContent>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** The texts of a `SearchableRowPick` when the step gives none. */
export const SEARCHABLE_ROW_PICK_TEXTS = Object.freeze({
  searchPlaceholder: "Search by name",
  emptyText: "Nothing to pick from yet.",
  noMatchText: "Nothing matches your search.",
});

/**
 * The drawing of the catalogue's `SearchableRowPick`: its properties as the
 * schema accepted them, its value and its change. It draws nothing (so the
 * surface holds no input) for properties the schema does not accept.
 */
function SearchableRowPickDrawing({ props, value, onValueChange, disabled }: A2UiCustomDrawingProps) {
  const read = A2UI_SURFACE_CATALOGUE.custom.SearchableRowPick.properties.safeParse(props);
  if (!read.success) return null;
  const p = read.data;
  return (
    <SearchableRowPickView
      label={p.label}
      required={p.required === true}
      description={p.description}
      searchPlaceholder={p.searchPlaceholder ?? SEARCHABLE_ROW_PICK_TEXTS.searchPlaceholder}
      emptyText={p.emptyText ?? SEARCHABLE_ROW_PICK_TEXTS.emptyText}
      noMatchText={p.noMatchText ?? SEARCHABLE_ROW_PICK_TEXTS.noMatchText}
      rows={p.rows}
      value={typeof value === "string" ? value : ""}
      onChange={onValueChange}
      disabled={disabled}
    />
  );
}

/** An option a person may pick in a `LabelledValuePickView`: its value, its label and an optional description. */
type LabelledOption = { value: string; label: string; description?: string };

/**
 * The look of a pick of one value (cinatra#5649), drawn only from what it is
 * given: its label (with the required mark), the design system's Select (one
 * closed control that opens the list of options), then an optional
 * description. Each option is one line: its label, then its description, if
 * given, after a space in the muted ink; the closed control shows the picked
 * option's line. Without an option it draws the empty text in the control's
 * place.
 */
function LabelledValuePickView({
  controlId,
  label,
  required,
  description,
  placeholder,
  emptyText,
  options,
  value,
  onChange,
  disabled,
}: {
  controlId: string;
  label: string;
  required: boolean;
  description?: string;
  placeholder: string;
  emptyText: string;
  options: readonly LabelledOption[];
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={controlId} className="text-foreground">
        {label}
        {required ? " *" : ""}
      </Label>
      {options.length === 0 ? (
        <p id={controlId} className="text-sm text-muted-foreground">
          {emptyText}
        </p>
      ) : (
        <Select value={value} onValueChange={onChange} disabled={disabled}>
          <SelectTrigger id={controlId} className="border-line">
            <SelectValue placeholder={placeholder} />
          </SelectTrigger>
          <SelectContent>
            {options.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
                {o.description === undefined ? null : <span className="text-muted-foreground"> {o.description}</span>}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
    </div>
  );
}

/** The texts of a `LabelledValuePick` when the step gives none. */
export const LABELLED_VALUE_PICK_TEXTS = Object.freeze({
  placeholder: "Select an option",
  emptyText: "Nothing to pick from yet.",
});

/**
 * The drawing of the catalogue's `LabelledValuePick`: its properties as the
 * schema accepted them, its value and its change. It draws nothing (so the
 * surface holds no input) for properties the schema does not accept.
 */
function LabelledValuePickDrawing({ props, value, onValueChange, disabled, elementId }: A2UiCustomDrawingProps) {
  const read = A2UI_SURFACE_CATALOGUE.custom.LabelledValuePick.properties.safeParse(props);
  if (!read.success) return null;
  const p = read.data;
  return (
    <LabelledValuePickView
      controlId={elementId}
      label={p.label}
      required={p.required === true}
      description={p.description}
      placeholder={p.placeholder ?? LABELLED_VALUE_PICK_TEXTS.placeholder}
      emptyText={p.emptyText ?? LABELLED_VALUE_PICK_TEXTS.emptyText}
      options={p.options}
      value={typeof value === "string" ? value : ""}
      onChange={onValueChange}
      disabled={disabled}
    />
  );
}

/**
 * The drawing of each custom component of the surface catalogue, by its name.
 * Its names are the catalogue's custom part: the type refuses a declared name
 * without a drawing, and a test holds the two equal (`a2uiCustomDrawingGaps`).
 * Frozen: a drawing is added HERE, beside its declaration in the catalogue,
 * and nowhere at run time. A drawing draws only from the properties it is
 * given: it fetches nothing, reads no host context and calls no server action.
 */
type CustomDrawers = { readonly [K in keyof typeof A2UI_SURFACE_CATALOGUE.custom]: A2UiCustomDrawing };
export const A2UI_SURFACE_CUSTOM_DRAWERS: CustomDrawers = Object.freeze<CustomDrawers>({
  LinkSuggestionText: LinkSuggestionTextDrawing,
  SearchableRowPick: SearchableRowPickDrawing,
  LabelledValuePick: LabelledValuePickDrawing,
});

/**
 * Where a catalogue's custom part and a map of custom drawings differ: the
 * declared names without a drawing and the drawings of no declared name. Both
 * are empty when the two are equal, which a test holds for the product's.
 */
export function a2uiCustomDrawingGaps(
  catalogue: Pick<A2UiSurfaceCatalogue, "custom"> = A2UI_SURFACE_CATALOGUE,
  drawers: Readonly<Record<string, unknown>> = A2UI_SURFACE_CUSTOM_DRAWERS,
): { undrawn: string[]; undeclared: string[] } {
  const drawn = (name: string) => Object.hasOwn(drawers, name) && typeof drawers[name] === "function";
  return {
    undrawn: Object.keys(catalogue.custom).filter((name) => !drawn(name)),
    undeclared: Object.keys(drawers).filter((name) => !Object.hasOwn(catalogue.custom, name)),
  };
}

export function A2UiSurfaceRenderer({
  frames,
  onAction,
  disabled,
  conformanceId,
  catalogue = A2UI_SURFACE_CATALOGUE,
  customDrawers = A2UI_SURFACE_CUSTOM_DRAWERS,
}: A2UiSurfaceRendererProps) {
  const read = useMemo(() => readA2UiSurface(frames, catalogue), [frames, catalogue]);
  // The person's picks per picker id; until a first pick, the model's selection.
  // A Map, so that an id such as `constructor` or `__proto__` reads nothing inherited.
  const [picks, setPicks] = useState<ReadonlyMap<string, string[]>>(() => new Map());
  // The person's values per input id (a changed input shows its error); until a first change, the model's value.
  // A custom component's value is kept here too, under its component id.
  const [typed, setTyped] = useState<ReadonlyMap<string, A2UiJsonValue>>(() => new Map());
  // The frames whose action the reader refused; new frames draw again.
  const [refusedFrames, setRefusedFrames] = useState<unknown>(undefined);
  const domId = useId();

  if (!read.ok || (refusedFrames !== undefined && refusedFrames === frames)) return <Unavailable />;
  const model = read.model;
  const pickers = pickersOf(model.root);
  // Picks no longer among the options (the rows changed) are dropped.
  const selectionOf = (p: Picker) => (picks.get(p.id) ?? p.selected).filter((v) => p.options.some((o) => o.value === v));
  const pick = (p: Picker, next: string[]) => setPicks((prev) => new Map(prev).set(p.id, next));
  const fields = fieldsOf(model.root);
  const valueOf = (f: A2UiFieldNode): unknown => (typed.has(f.id) ? typed.get(f.id) : f.value);
  const setValue = (f: A2UiFieldNode, next: string | boolean) => setTyped((prev) => new Map(prev).set(f.id, next));
  const shownError = (f: A2UiFieldNode) => (typed.has(f.id) ? a2uiFieldProblem(f, typed.get(f.id)) : null);
  const customs = customsOf(model.root);
  const customValueOf = (c: A2UiCustomNode): A2UiJsonValue => (typed.has(c.id) ? typed.get(c.id)! : c.value);
  // A custom component is drawn only by the drawing the map holds for its name;
  // a surface that names one without a drawing cannot be drawn.
  const drawingOf = (c: A2UiCustomNode): A2UiCustomDrawing | undefined => {
    const drawing = Object.hasOwn(customDrawers, c.name) ? customDrawers[c.name] : undefined;
    return typeof drawing === "function" ? drawing : undefined;
  };
  if (customs.some((c) => drawingOf(c) === undefined)) return <Unavailable />;

  const failedRead = model.data.read === "failed";
  // The reading of a choice surface (the translator's `read` "ok" or "failed"):
  // only its question row, detail lines and Continue take the list step's drawing.
  const choiceSurface = model.data.read === "ok" || failedRead;
  const severalPicks = model.data.selection === "several" || pickers.some((p) => p.multiple);

  // The list step's question row: the declared question in bold 14px with the
  // waiting pill beside it (spec: the `rundetail` header of run-list-step-*).
  const questionRow = (question: Extract<A2UiSurfaceNode, { component: "Text" }>): ReactNode => (
    <div key={`${question.id}-row`} className="flex flex-wrap items-center gap-2.5" data-a2ui-question-row="">
      <span id={`${domId}/${encodeURIComponent(question.id)}`} className="font-sans text-sm font-bold text-foreground">
        {question.text}
      </span>
      <StatusPill status="hold" glyph="dot" className="font-sans text-xs">
        {severalPicks ? A2UI_CHOICE_WAITING_SEVERAL_TEXT : A2UI_CHOICE_WAITING_ONE_TEXT}
      </StatusPill>
    </div>
  );

  const draw = (node: A2UiSurfaceNode, inline: boolean, inAlert = false): ReactNode => {
    // The component id is encoded and every part is joined with "/", which the
    // encoding never leaves, so no two components or options share an element id.
    const elementId = `${domId}/${encodeURIComponent(node.id)}`;
    if (node.component === "custom") {
      const Drawing = drawingOf(node)!;
      return (
        <Drawing
          key={node.id}
          props={node.props}
          value={customValueOf(node)}
          onValueChange={(next) => setTyped((prev) => new Map(prev).set(node.id, next))}
          disabled={disabled}
          elementId={elementId}
        />
      );
    }
    const drawer = A2UI_SURFACE_DRAWERS[node.component] as (node: A2UiSurfaceNode, at: DrawContext) => ReactNode;
    return drawer(node, {
      model,
      disabled,
      onAction,
      refuseFrames: () => setRefusedFrames(frames),
      pickers,
      selectionOf,
      pick,
      fields,
      valueOf,
      setValue,
      shownError,
      customs,
      customValueOf,
      catalogue,
      failedRead,
      choiceSurface,
      questionRow,
      draw,
      elementId,
      inline,
      inAlert,
    });
  };

  return (
    <div data-a2ui-surface="drawn" data-conformance-id={conformanceId}>
      {draw(model.root, false)}
    </div>
  );
}
