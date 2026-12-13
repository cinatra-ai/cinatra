"use client";

// A general A2UI surface renderer (cinatra#5670). It draws what the surface
// reader accepts, the components of the surface catalogue (cinatra#5649:
// Column, Text, ChoicePicker, Button, TextField, CheckBox),
// with the product's primitives, one
// drawing per component name (`A2UI_SURFACE_DRAWERS`, which a test holds equal
// to the catalogue's names), and reports a pressed button's action as the
// reader resolves it.
// Every text is drawn as a text node, never as markup. It is mounted for a
// gate's choice surface (cinatra#5785) and for a plain input step's form
// surface (cinatra#5649) through `GateSurfaceMount` below, the one mount a
// screen that shows a run's paused step uses (today the chat run card).
//
// A surface the reader refuses, and a surface whose action the reader refuses
// to resolve, are drawn as the product's line for a view that cannot be drawn;
// a refused action is not reported.
//
// Public entry: `@cinatra-ai/agents/a2ui-surface-renderer`.

import { useId, useMemo, useState, type ReactNode } from "react";
import {
  A2UI_SURFACE_BOUNDS,
  a2uiFieldProblem,
  readA2UiSurface,
  resolveA2UiAction,
  type A2UiDefaultComponentName,
  type A2UiFieldNode,
  type A2UiJsonValue,
  type A2UiSurfaceModel,
  type A2UiSurfaceNode,
} from "@cinatra-ai/agent-ui-protocol/surface-reader";
import { ArrowRight, CircleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { StatusPill } from "@/components/ui/status-pill";
import { Textarea } from "@/components/ui/textarea";
import { a2uiGateSurfaceId } from "@cinatra-ai/agent-ui-protocol";
import type { LlmAttachmentRef } from "@cinatra-ai/llm";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "./agent-builder-ids";
import { HITL_FIELDS_REGION_CLASS, hitlFieldPresentationFor } from "./agent-hitl-screen-card";
import {
  buildChatGateSubmitPayload,
  buildFormSurfaceGatePayload,
  choiceGateAnswerFromAction,
  gateSchemaTakesFormSurface,
  hitlGateIdentityKey,
  isSetupGateTaskId,
} from "./hitl-gate-submit";
import { ReviewGateBlocked } from "./review-gate-states";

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
  Button: (node, { model, disabled, onAction, refuseFrames, pickers, selectionOf, fields, valueOf, choiceSurface, draw, inAlert }) => {
    // The pickers whose selection this button's action reads.
    const bound = pickers.flatMap((p) => (p.valuePath !== null && node.action.context.some((e) => e.path === p.valuePath) ? [{ p, path: p.valuePath }] : []));
    // Held while a picker is below its minimum or an input breaks one of its checks.
    const short = bound.some(({ p }) => selectionOf(p).length < p.minSelected) || fields.some((f) => a2uiFieldProblem(f, valueOf(f)) !== null);
    const press = () => {
      const result = resolveA2UiAction(
        model,
        node.id,
        bound.map(({ p, path }) => ({ path, selected: selectionOf(p) })),
        fields.map((f) => ({ path: f.valuePath, value: valueOf(f) })),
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

export function A2UiSurfaceRenderer({ frames, onAction, disabled, conformanceId }: A2UiSurfaceRendererProps) {
  const read = useMemo(() => readA2UiSurface(frames), [frames]);
  // The person's picks per picker id; until a first pick, the model's selection.
  // A Map, so that an id such as `constructor` or `__proto__` reads nothing inherited.
  const [picks, setPicks] = useState<ReadonlyMap<string, string[]>>(() => new Map());
  // The person's values per input id (a changed input shows its error); until a first change, the model's value.
  const [typed, setTyped] = useState<ReadonlyMap<string, string | boolean>>(() => new Map());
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

// ---------------------------------------------------------------------------
// THE GATE'S SURFACE: ONE MOUNT FOR EVERY SCREEN THAT DRAWS A PAUSED STEP
// (cinatra#5649). A paused step that has a published surface (a declared
// choice, cinatra#5785, or a plain input step's form) is drawn by the renderer
// above, and the surface's own button is the step's send. The choice of the
// surface, the answer read from the pressed action and the region it is drawn
// in are this one copy; each screen hands in only its own send core (the chat
// run card's is its gate submit core). A step without such a surface is not
// drawn here and keeps its screen.
// ---------------------------------------------------------------------------

/** A paused step as a screen that draws it holds it. */
export type GateSurfaceGate = {
  reviewTaskId: string;
  xRenderer: string;
  schema: unknown;
  fieldName?: string | null;
};

/** The surface a paused step is drawn as. */
export type GateSurface = { kind: "choice" | "form"; frames: unknown };

/**
 * The surface of the paused step, from the run's surfaces by surface id (the
 * run stream's `a2uiSurfaces`), or undefined. A choice surface takes the step
 * over; a form surface takes over only a plain input step of the run (the
 * schema form's step, not a setup question) whose schema takes it. Any other
 * surface published under the same id (a table, an output's review) leaves
 * the step its own screen.
 */
export function selectGateSurface(args: {
  runId: string;
  gate: GateSurfaceGate | null | undefined;
  surfaces: Readonly<Record<string, unknown>> | undefined;
}): GateSurface | undefined {
  const { gate, surfaces } = args;
  if (!gate || !surfaces) return undefined;
  const surfaceId = a2uiGateSurfaceId(args.runId, gate.reviewTaskId);
  if (!Object.prototype.hasOwnProperty.call(surfaces, surfaceId)) return undefined;
  const frames = surfaces[surfaceId];
  if (isA2UiChoiceSurface(frames)) return { kind: "choice", frames };
  if (
    gate.xRenderer === SCHEMA_FIELD_FALLBACK_RENDERER_ID &&
    !isSetupGateTaskId(gate.reviewTaskId) &&
    isA2UiFormSurface(frames) &&
    gateSchemaTakesFormSurface(gate.schema)
  ) {
    return { kind: "form", frames };
  }
  return undefined;
}

/** What a surface's pressed action sends: the step's payload, and whether a success consumes pending attachments. */
export type GateSurfaceSend = { payload: Record<string, unknown>; clearAttachmentsOnSuccess: boolean };

/**
 * The answer of a pressed action on the step's surface. A choice answers with
 * the picked row ids and their titles (`choiceGateAnswerFromAction`), as a
 * step approval; a form answers with the payload the schema form sends for the
 * same input (`buildFormSurfaceGatePayload`). Null: the action carries no
 * selection and nothing is sent. "refused": the answer cannot be read; nothing
 * is sent and the line for a view that cannot be drawn takes the surface's place.
 */
export function gateSurfaceAnswer(args: {
  surface: GateSurface["kind"];
  gate: GateSurfaceGate;
  action: A2UiSurfaceAction;
  pendingAttachments: ReadonlyArray<LlmAttachmentRef>;
}): GateSurfaceSend | "refused" | null {
  const { action, gate } = args;
  if (args.surface === "choice") {
    if (!Object.prototype.hasOwnProperty.call(action.context, "selected")) return null;
    const answer = choiceGateAnswerFromAction(action);
    if (answer === null) return "refused";
    const { payload } = buildChatGateSubmitPayload({
      reviewTaskId: gate.reviewTaskId,
      value: answer,
      buffered: {},
      pendingAttachments: args.pendingAttachments,
    });
    return { payload, clearAttachmentsOnSuccess: true };
  }
  const payload = buildFormSurfaceGatePayload({ schema: gate.schema, action });
  return payload === null ? "refused" : { payload, clearAttachmentsOnSuccess: false };
}

/**
 * The step's surface, drawn in the run card's field region: the blocked state
 * when the step is gone, the line for a view that cannot be drawn after a
 * refused answer, else the surface (a new instance for each step, so no pick
 * carries over), disabled while the answer is being sent.
 */
export function GateSurfaceMount({
  surface,
  gate,
  submitting,
  blocked = null,
  readPendingAttachments,
  onSend,
}: {
  surface: GateSurface;
  gate: GateSurfaceGate;
  submitting: boolean;
  blocked?: Parameters<typeof ReviewGateBlocked>[0]["reason"] | null;
  /** The screen's pending attachments, read when the action is pressed; none when absent. */
  readPendingAttachments?: () => ReadonlyArray<LlmAttachmentRef>;
  onSend: (send: GateSurfaceSend) => void | Promise<void>;
}) {
  const gateKey = hitlGateIdentityKey(gate);
  const [refusedGate, setRefusedGate] = useState<string | null>(null);
  const presentation = hitlFieldPresentationFor("run_card");
  return (
    <div
      className={HITL_FIELDS_REGION_CLASS[presentation]}
      data-conformance-id="hitl-screen-fields"
      data-field-presentation={presentation}
      data-a2ui-gate-surface=""
    >
      {blocked ? (
        <ReviewGateBlocked reason={blocked} />
      ) : refusedGate === gateKey ? (
        <p className="text-sm text-muted-foreground" data-a2ui-surface="unavailable">
          {A2UI_SURFACE_UNAVAILABLE_TEXT}
        </p>
      ) : (
        <A2UiSurfaceRenderer
          key={gateKey}
          frames={surface.frames}
          onAction={(action) => {
            const answer = gateSurfaceAnswer({
              surface: surface.kind,
              gate,
              action,
              pendingAttachments: readPendingAttachments?.() ?? [],
            });
            if (answer === null) return;
            if (answer === "refused") {
              setRefusedGate(gateKey);
              return;
            }
            void onSend(answer);
          }}
          disabled={submitting}
          // The list step's anchor of the artifact review spec (section I)
          // for the reading drawn: several picks, or a list not read.
          conformanceId={choiceSurfaceListStepAnchor(surface.frames) ?? undefined}
        />
      )}
    </div>
  );
}
