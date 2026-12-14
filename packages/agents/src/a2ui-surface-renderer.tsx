"use client";

// A general A2UI surface renderer (cinatra#5670). It draws what the surface
// reader accepts, the components of the surface catalogue (cinatra#5649:
// Column, Text, ChoicePicker, Button, CheckBox, TextField, DateTimeInput, and
// the custom LinkSuggestionText and LabelledValuePick), with the product's primitives, one
// drawing per component name (`A2UI_SURFACE_DRAWERS`, which a test holds equal
// to the catalogue's names; a custom component of the catalogue is drawn by
// the drawing this map holds under its name, else the surface is not drawn),
// and reports a pressed button's action as the reader resolves it.
// Every text is drawn as a text node, never as markup. It is mounted for a
// gate's choice surface (cinatra#5785) and a plain input step's form surface
// (cinatra#5649) through `GateSurfaceMount` of the step card's module
// (`agent-hitl-screen-card.tsx`), the one mount a screen that shows a run's
// paused step uses (the chat run card and the step card).
//
// A surface the reader refuses, and a surface whose action the reader refuses
// to resolve, are drawn as the product's line for a view that cannot be drawn;
// a refused action is not reported.
//
// Public entry: `@cinatra-ai/agents/a2ui-surface-renderer`.

import { useId, useMemo, useState, type ComponentType, type ReactNode } from "react";
import {
  A2UI_SURFACE_BOUNDS,
  A2UI_SURFACE_CATALOGUE,
  a2uiCustomValueProblem,
  a2uiFieldProblem,
  defaultComponentCheck,
  readA2UiSurface,
  resolveA2UiAction,
  type A2UiCatalogueComponentName,
  type A2UiCustomNode,
  type A2UiDefaultComponentName,
  type A2UiFieldNode,
  type A2UiJsonObject,
  type A2UiJsonValue,
  type A2UiSurfaceModel,
  type A2UiSurfaceNode,
} from "@cinatra-ai/agent-ui-protocol/surface-reader";
import { ArrowRight, CircleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/calendar";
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

// A button's child is a Text (the reader refuses any other), so this walk never enters a button.
function fieldsOf(node: A2UiSurfaceNode): A2UiFieldNode[] {
  if (node.component === "CheckBox" || node.component === "TextField" || node.component === "DateTimeInput") return [node];
  return node.component === "Column" ? node.children.flatMap(fieldsOf) : [];
}

function customsOf(node: A2UiSurfaceNode): A2UiCustomNode[] {
  if (node.component === "custom") return [node];
  return node.component === "Column" ? node.children.flatMap(customsOf) : [];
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
  /** The surface's inputs; an input's value (the person's, else the model's); a change of it. */
  fields: A2UiFieldNode[];
  valueOf: <F extends A2UiFieldNode>(f: F) => F["value"];
  setValue: <F extends A2UiFieldNode>(f: F, next: F["value"]) => void;
  /** The surface's custom components, and a component's value (the person's, else the model's). */
  customs: A2UiCustomNode[];
  customValueOf: (c: A2UiCustomNode) => A2UiJsonValue;
  /** Whether some input or custom component holds a value it cannot be answered with: computed once per render, shared by every button. */
  fieldsHeld: boolean;
  /** The problem of an input's value the person gave, from the same judgement; null for a value from the model. */
  shownProblem: (f: A2UiFieldNode) => string | null;
  failedRead: boolean;
  choiceSurface: boolean;
  questionRow: (question: NodeOf<"Text">) => ReactNode;
  draw: (node: A2UiSurfaceNode, inline: boolean, inAlert?: boolean) => ReactNode;
  /** The node's element id: its component id encoded, joined with "/", which the encoding never leaves. */
  elementId: string;
  inline: boolean;
  inAlert: boolean;
};

const problemIdOf = (elementId: string) => `${elementId}/problem`;

/**
 * The schema form's field around an input's control: the label (" *" when
 * required, else "(optional)", both kept out of the accessible name), the
 * control, then the problem of a value the person gave, in the destructive ink.
 */
function fieldFrame(node: NodeOf<"TextField" | "DateTimeInput">, elementId: string, problem: string | null, control: ReactNode): ReactNode {
  return (
    <div key={node.id} className="flex flex-col gap-2" data-a2ui-field="">
      <Label htmlFor={elementId} className="text-foreground">
        {node.label}
        {node.required ? <span aria-hidden="true"> *</span> : <span aria-hidden="true" className="ml-1 font-normal text-muted-foreground">(optional)</span>}
      </Label>
      {control}
      {problem === null ? null : (
        <p id={problemIdOf(elementId)} className="text-xs text-destructive">
          {problem}
        </p>
      )}
    </div>
  );
}

/** A link a person may pick in a `LinkSuggestionTextView`: its title and its address. */
type LinkSuggestion = { title: string; url: string };

/**
 * The look of a text with link suggestions (cinatra#5649), drawn only from
 * what it is given: its label, an optional description, then a pick of one of
 * the links by its title, or a text box when no link is given. Picking a link
 * answers `linkPrefix` followed by its address; the picked link is the one
 * whose address the value holds. No link is drawn as an anchor: an address is
 * only a pick's value, and only one the catalogue's schema checked as http(s).
 *
 * It is the look of the older call-to-action field renderer
 * (`cta-renderer.tsx`), which a test holds equal. The older renderer does not
 * import it: routes reach that renderer through the package entry but not
 * this module, so sharing it would add this module to their graphs. The older
 * renderer is deleted once no pinned flow asks for its kind.
 */
function LinkSuggestionTextView({
  controlId,
  label,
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
 * catalogue's schema accepts them, its value and its change. It reads its
 * properties through that schema again, so it draws nothing (and so the
 * surface holds no input) for properties the schema refuses, an address of
 * another scheme than http(s) included.
 */
function LinkSuggestionTextDrawing({ props, value, onValueChange, disabled, elementId }: A2UiCustomDrawingProps) {
  const read = A2UI_SURFACE_CATALOGUE.custom.LinkSuggestionText.properties.safeParse(props);
  if (!read.success) return null;
  const p = read.data;
  return (
    <LinkSuggestionTextView
      controlId={elementId}
      label={p.label}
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

/** An option a person may pick in a `LabelledValuePickView`: its value, its label and an optional description. */
type LabelledOption = { value: string; label: string; description?: string };

/**
 * The look of a pick of one value (cinatra#5649), drawn only from what it is
 * given: its label, the design system's Select (one closed control that opens
 * the list of options), then an optional description. Each option is one
 * line: its label, then its description, if given, after a space in the muted
 * ink; the closed control shows the picked option's line. Without an option it
 * draws the empty text in the control's place.
 */
function LabelledValuePickView({
  controlId,
  label,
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
 * catalogue's schema accepts them, its value and its change. It reads its
 * properties through that schema again, so it draws nothing (and so the
 * surface holds no input) for properties the schema refuses.
 */
function LabelledValuePickDrawing({ props, value, onValueChange, disabled, elementId }: A2UiCustomDrawingProps) {
  const read = A2UI_SURFACE_CATALOGUE.custom.LabelledValuePick.properties.safeParse(props);
  if (!read.success) return null;
  const p = read.data;
  return (
    <LabelledValuePickView
      controlId={elementId}
      label={p.label}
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

/** The names of the catalogue's custom part. */
type CustomComponentName = Exclude<A2UiCatalogueComponentName, A2UiDefaultComponentName>;

/**
 * The drawing of each component of the surface catalogue, by its name: the
 * one map from a name to its drawing. Its names are the catalogue's default
 * part (a test holds them equal), the components the reader accepts, and the
 * names of its custom part, each with its drawing (a component given the
 * properties and the value of its node; the type refuses a declared custom
 * name without one). Frozen, so no module can replace or add a drawing at run
 * time: a custom drawing is added HERE, beside its declaration in the catalogue.
 */
type Drawers = { readonly [K in A2UiDefaultComponentName]: (node: NodeOf<K>, at: DrawContext) => ReactNode } & {
  readonly [K in CustomComponentName]: A2UiCustomDrawing;
};

/**
 * The drawing the map holds for a custom component's name, or undefined: an
 * own member that is no default component's name and is a function.
 */
function customDrawingOf(name: string): A2UiCustomDrawing | undefined {
  if (!Object.hasOwn(A2UI_SURFACE_DRAWERS, name) || defaultComponentCheck(name) !== undefined) return undefined;
  const drawing: unknown = (A2UI_SURFACE_DRAWERS as Readonly<Record<string, unknown>>)[name];
  return typeof drawing === "function" ? (drawing as A2UiCustomDrawing) : undefined;
}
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
              {/* The message asks for a 14rem line before it shares its row: when the alert is narrower than that plus Try again, the button wraps under the message instead of squeezing it. */}
              <span className="min-w-0 grow basis-56">{rest.filter((c) => c.component === "Text").map((c) => draw(c, true))}</span>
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
  Button: (node, { model, disabled, onAction, refuseFrames, pickers, selectionOf, fields, valueOf, customs, customValueOf, fieldsHeld, choiceSurface, draw, inAlert }) => {
    // The pickers whose selection this button's action reads.
    const bound = pickers.flatMap((p) => (p.valuePath !== null && node.action.context.some((e) => e.path === p.valuePath) ? [{ p, path: p.valuePath }] : []));
    const short = bound.some(({ p }) => selectionOf(p).length < p.minSelected);
    const press = () => {
      const values = fields.map((f) => ({ path: f.valuePath, value: valueOf(f) }));
      // A custom component's value goes back as an input's does.
      const answered: { path: string; value: unknown }[] = [...values, ...customs.map((c) => ({ path: c.valuePath, value: customValueOf(c) }))];
      const result = resolveA2UiAction(model, node.id, bound.map(({ p, path }) => ({ path, selected: selectionOf(p) })), answered);
      if (!result.ok) {
        refuseFrames();
        return;
      }
      const context = Object.fromEntries(result.context.map((e) => [e.key, e.value]));
      onAction(result.fields.length === 0 ? { name: result.name, context } : { name: result.name, context, fields: Object.fromEntries(result.fields.map((f) => [f.path, f.value])) });
    };
    const control = (
      // Held while a picker is below its minimum or an input holds a value it cannot be answered with.
      <Button key={node.id} type="button" size={inAlert ? "sm" : undefined} variant={BUTTON_VARIANT[node.variant]} disabled={disabled || short || fieldsHeld} onClick={press}>
        {draw(node.child, true)}
        {choiceSurface && !inAlert ? <ArrowRight aria-hidden="true" className="h-3.5 w-3.5" /> : null}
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
  CheckBox: (node, { elementId, disabled, valueOf, setValue }) => (
    // The schema form's box row: the box, then its label beside it.
    <div key={node.id} className="flex items-start gap-3" data-a2ui-field="">
      <Checkbox id={elementId} checked={valueOf(node)} disabled={disabled} onCheckedChange={(on) => setValue(node, on === true)} />
      <Label htmlFor={elementId} className="text-foreground">
        {node.label}
      </Label>
    </div>
  ),
  TextField: (node, { elementId, disabled, valueOf, setValue, shownProblem }) => {
    // The problem describes the control, which states that it is required (the
    // label's mark is kept out of the accessible name) and that it is invalid.
    const problem = shownProblem(node);
    const shared = {
      id: elementId,
      value: valueOf(node),
      disabled,
      maxLength: A2UI_SURFACE_BOUNDS.textLength,
      className: "border-line",
      "aria-required": node.required || undefined,
      "aria-invalid": problem !== null || undefined,
      "aria-describedby": problem === null ? undefined : problemIdOf(elementId),
    };
    return fieldFrame(
      node,
      elementId,
      problem,
      node.variant === "longText" ? (
        <Textarea {...shared} rows={4} onChange={(e) => setValue(node, e.target.value)} />
      ) : (
        // A number is a text input with a numeric keyboard: it shows every value the reader's number check accepts as it is.
        <Input {...shared} type="text" inputMode={node.variant === "number" ? "decimal" : undefined} onChange={(e) => setValue(node, e.target.value)} />
      ),
    );
  },
  // The product's date picker: its calendar in a popover, opened from a button
  // in the input's chrome. A picked day is `YYYY-MM-DD`, the format the reader
  // reads and the submit answers.
  DateTimeInput: (node, { elementId, disabled, valueOf, setValue, shownProblem }) =>
    fieldFrame(node, elementId, shownProblem(node), <DatePicker id={elementId} className="border-line" value={valueOf(node)} disabled={disabled} onValueChange={(day) => setValue(node, day)} />),
  // The custom components: a drawing draws only from the properties it is
  // given; it fetches nothing, reads no host context and calls no server action.
  LinkSuggestionText: LinkSuggestionTextDrawing,
  LabelledValuePick: LabelledValuePickDrawing,
});

/**
 * The key of a person's input value: its surface, its component (a custom
 * component's catalogue name, which is never a default component's) and its
 * id, and the path it is bound to.
 */
const keptKey = (surfaceId: string, f: A2UiFieldNode | A2UiCustomNode): string =>
  JSON.stringify([surfaceId, f.component === "custom" ? f.name : f.component, f.id, f.valuePath]);

export function A2UiSurfaceRenderer({ frames, onAction, disabled, conformanceId }: A2UiSurfaceRendererProps) {
  const read = useMemo(() => readA2UiSurface(frames), [frames]);
  // The person's picks per picker id; until a first pick, the model's selection.
  // A Map, so that an id such as `constructor` or `__proto__` reads nothing inherited.
  const [picks, setPicks] = useState<ReadonlyMap<string, string[]>>(() => new Map());
  // The person's input values (keptKey), a checkbox's, a text field's and a
  // date input's alike, each with the reader's count of data model writes to its path when
  // it was given. A value is shown and answered only while that count is the
  // reader's count now: once the data model writes the path again, the model's
  // value is shown. Nothing is ever removed; an entry the count no longer
  // matches is simply not read. The run stream hook only appends to a
  // surface's frames, so the count only rises until a repeated createSurface
  // starts the list, and the count, again; `GateSurfaceMount` draws each
  // creation as a new instance, so a value given before it is not kept. A
  // custom component's value is kept the same way.
  const [given, setGiven] = useState<ReadonlyMap<string, { value: A2UiJsonValue; writes: number }>>(() => new Map());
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
  // The person's value of an input while it is current, else undefined.
  const keptOf = (f: A2UiFieldNode): A2UiJsonValue | undefined => {
    const kept = given.get(keptKey(model.surfaceId, f));
    return kept !== undefined && kept.writes === f.writes ? kept.value : undefined;
  };
  // The key holds the component, so a kept value is always of its input's kind.
  const valueOf = <F extends A2UiFieldNode>(f: F): F["value"] => (keptOf(f) ?? f.value) as F["value"];
  const setValue = <F extends A2UiFieldNode>(f: F, next: F["value"]) => setGiven((prev) => new Map(prev).set(keptKey(model.surfaceId, f), { value: next, writes: f.writes }));
  // Each input is judged once per render, by its own value only; every button
  // and every field reads the one result.
  const problems = new Map(fields.map((f) => [f, a2uiFieldProblem(f, valueOf(f))]));
  const shownProblem = (f: A2UiFieldNode): string | null => (keptOf(f) === undefined ? null : (problems.get(f) ?? null));

  // A custom component: drawn only by the drawing the map holds for its name
  // (a surface that names one without a drawing cannot be drawn), its value
  // kept as an input's is and judged by its value schema once per render.
  const customs = customsOf(model.root);
  if (customs.some((c) => customDrawingOf(c.name) === undefined)) return <Unavailable />;
  const customValueOf = (c: A2UiCustomNode): A2UiJsonValue => {
    const kept = given.get(keptKey(model.surfaceId, c));
    return kept !== undefined && kept.writes === c.writes ? kept.value : c.value;
  };
  const setCustomValue = (c: A2UiCustomNode, next: A2UiJsonValue) => setGiven((prev) => new Map(prev).set(keptKey(model.surfaceId, c), { value: next, writes: c.writes }));
  const fieldsHeld = [...problems.values()].some((p) => p !== null) || customs.some((c) => a2uiCustomValueProblem(c, customValueOf(c)) !== null);

  // The failed read's layout is the choice step's own: its surface for a
  // failed read holds no input (a question, the error text, a retry), and its
  // data says `read: "failed"`. A form with inputs (or custom components) whose
  // data holds `read` never enters it, nor the choice surface's question row and its arrow.
  const failedRead = fields.length === 0 && customs.length === 0 && model.data.read === "failed";
  // The reading of a choice surface (the translator's `read` "ok" or "failed"):
  // only its question row, detail lines and Continue take the list step's drawing.
  const choiceSurface = fields.length === 0 && customs.length === 0 && (model.data.read === "ok" || failedRead);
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
      // Every custom component of the surface has a drawing (checked above).
      const Drawing = customDrawingOf(node.name)!;
      return (
        <Drawing
          key={node.id}
          props={node.props}
          value={customValueOf(node)}
          onValueChange={(next) => setCustomValue(node, next)}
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
      customs,
      customValueOf,
      fieldsHeld,
      shownProblem,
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
