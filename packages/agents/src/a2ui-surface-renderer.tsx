"use client";

// A general A2UI surface renderer (cinatra#5670). It draws what the surface
// reader accepts, the components of the surface catalogue (cinatra#5649:
// Column, Text, ChoicePicker, Button, CheckBox), with the product's primitives, one
// drawing per component name (`A2UI_SURFACE_DRAWERS`, which a test holds equal
// to the catalogue's names), and reports a pressed button's action as the
// reader resolves it.
// Every text is drawn as a text node, never as markup. It is mounted by the
// run panel for a gate's choice surface (cinatra#5785).
//
// A surface the reader refuses, and a surface whose action the reader refuses
// to resolve, are drawn as the product's line for a view that cannot be drawn;
// a refused action is not reported.
//
// Public entry: `@cinatra-ai/agents/a2ui-surface-renderer`.

import { useId, useMemo, useState, type ReactNode } from "react";
import {
  a2uiFieldProblem,
  readA2UiSurface,
  resolveA2UiAction,
  type A2UiBinding,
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
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { StatusPill } from "@/components/ui/status-pill";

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

// A button's child is a Text (the reader refuses any other), so neither walk enters a button.
function fieldsOf(node: A2UiSurfaceNode): A2UiFieldNode[] {
  if (node.component === "CheckBox") return [node];
  return node.component === "Column" ? node.children.flatMap(fieldsOf) : [];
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
  /** The surface's pickers by their value path (each read once per render). */
  pickerAt: ReadonlyMap<string, Picker>;
  selectionOf: (p: Picker) => readonly string[];
  pick: (p: Picker, next: string[]) => void;
  /** The surface's inputs; an input's value (the person's, else the model's); a change of it. */
  fields: A2UiFieldNode[];
  valueOf: (f: A2UiFieldNode) => unknown;
  setValue: (f: A2UiFieldNode, next: boolean) => void;
  /** Whether some input holds a value it cannot be answered with: computed once per render, shared by every button. */
  fieldsHeld: boolean;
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
  Button: (node, { model, disabled, onAction, refuseFrames, pickerAt, selectionOf, fields, valueOf, fieldsHeld, choiceSurface, draw, inAlert }) => {
    // The pickers whose selection this button's action reads: one lookup per context key, each picker once.
    const bound = [...new Set(node.action.context.map((e) => e.path))].flatMap((path) => {
      const p = pickerAt.get(path);
      return p === undefined ? [] : [{ p, path }];
    });
    // Held while a picker is below its minimum or an input holds a value it cannot be answered with.
    const short = fieldsHeld || bound.some(({ p }) => selectionOf(p).length < p.minSelected);
    const press = () => {
      const result = resolveA2UiAction(
        model,
        node.id,
        bound.map(({ p, path }) => ({ path, selected: [...selectionOf(p)] })),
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
    const isPicked = new Set(selected);
    const optionId = (i: number) => `${elementId}/option-${i}`;
    const detailId = (i: number) => `${optionId(i)}/detail`;
    // Each option is a row card; a picked row takes the primary border.
    const option = (o: Picker["options"][number], i: number, control: ReactNode) => (
      <div
        key={o.value}
        className={`flex items-start gap-2.5 rounded-control border px-3 py-2.5 ${isPicked.has(o.value) ? "border-primary bg-primary/5" : "border-line bg-surface-strong"}`}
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
              checked={isPicked.has(o.value)}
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
      <Checkbox id={elementId} checked={valueOf(node) === true} disabled={disabled} onCheckedChange={(on) => setValue(node, on === true)} />
      <Label htmlFor={elementId} className="text-foreground">
        {node.label}
      </Label>
    </div>
  ),
});

/**
 * What a person changed on one surface: picks per picker id and checkbox
 * values per checkbox id, each with the reader's binding of its component
 * when it was made. An entry holds only while the surface id and that
 * binding (its count of changes and its path) are unchanged.
 */
type Kept = {
  surfaceId: string | null;
  picks: ReadonlyMap<string, { binding: A2UiBinding | undefined; picks: string[] }>;
  checked: ReadonlyMap<string, { binding: A2UiBinding | undefined; value: boolean }>;
};
const NO_KEPT: Kept = Object.freeze({ surfaceId: null, picks: new Map(), checked: new Map() });

/** The entries of a kept map whose component this model has not rebound since. */
const unrebound = <T extends { binding: A2UiBinding | undefined }>(entries: ReadonlyMap<string, T>, model: A2UiSurfaceModel) =>
  new Map(
    [...entries].filter(([id, e]) => {
      const now = model.bindings.get(id);
      return now !== undefined && e.binding !== undefined && now.changes === e.binding.changes && now.path === e.binding.path;
    }),
  );

export function A2UiSurfaceRenderer({ frames, onAction, disabled, conformanceId }: A2UiSurfaceRendererProps) {
  const read = useMemo(() => readA2UiSurface(frames), [frames]);
  // What the person changed; until a first change, the model's. Maps, so that
  // an id such as `constructor` or `__proto__` reads nothing inherited.
  const [kept, setKept] = useState<Kept>(NO_KEPT);
  // The frames whose action the reader refused; new frames draw again.
  const [refusedFrames, setRefusedFrames] = useState<unknown>(undefined);
  const domId = useId();
  // The one way all kept state ends: every path to the unavailable line, and another surface, calls it.
  const clearKept = () => setKept(NO_KEPT);

  if (!read.ok || (refusedFrames !== undefined && refusedFrames === frames)) {
    // A refused surface (a deleteSurface message included) or a refused action.
    if (kept !== NO_KEPT) clearKept();
    return <Unavailable />;
  }
  const model = read.model;
  const pickers = pickersOf(model.root);
  const fields = fieldsOf(model.root);
  // Another surface discards everything kept. A component the reader counts
  // as rebound (another path, another kind, or absent and back, however many
  // updates arrived together) loses what was kept for it: removed, not only
  // ignored. A data model update, or a definition with the same binding, keeps it.
  const sameSurface = kept.surfaceId === null || kept.surfaceId === model.surfaceId;
  const picks: Kept["picks"] = sameSurface ? unrebound(kept.picks, model) : NO_KEPT.picks;
  const checked: Kept["checked"] = sameSurface ? unrebound(kept.checked, model) : NO_KEPT.checked;
  if (!sameSurface) clearKept();
  else if (picks.size !== kept.picks.size || checked.size !== kept.checked.size) {
    setKept((prev) => ({ surfaceId: prev.surfaceId, picks: unrebound(prev.picks, model), checked: unrebound(prev.checked, model) }));
  }
  // Each picker's selection is read once per render, against a set of its
  // options: picks no longer among the options (the rows changed) are dropped.
  const selection = new Map(
    pickers.map((p) => {
      const options = new Set(p.options.map((o) => o.value));
      return [p.id, (picks.get(p.id)?.picks ?? p.selected).filter((v) => options.has(v))] as const;
    }),
  );
  const selectionOf = (p: Picker): readonly string[] => selection.get(p.id) ?? [];
  // A change is made under this model: it starts from what still holds under it.
  const change = (edit: (from: Pick<Kept, "picks" | "checked">) => Pick<Kept, "picks" | "checked">) =>
    setKept((prev) => {
      const same = prev.surfaceId === null || prev.surfaceId === model.surfaceId;
      return { surfaceId: model.surfaceId, ...edit(same ? { picks: unrebound(prev.picks, model), checked: unrebound(prev.checked, model) } : NO_KEPT) };
    });
  const pick = (p: Picker, next: string[]) =>
    change((from) => ({ picks: new Map(from.picks).set(p.id, { binding: model.bindings.get(p.id), picks: next }), checked: from.checked }));
  const pickerAt = new Map(pickers.flatMap((p) => (p.valuePath === null ? [] : [[p.valuePath, p] as const])));
  const valueOf = (f: A2UiFieldNode): unknown => checked.get(f.id)?.value ?? f.value;
  const setValue = (f: A2UiFieldNode, next: boolean) =>
    change((from) => ({ picks: from.picks, checked: new Map(from.checked).set(f.id, { binding: model.bindings.get(f.id), value: next }) }));
  // Each input is judged once per render; every button reads the one result.
  const fieldsHeld = fields.some((f) => a2uiFieldProblem(f, valueOf(f)) !== null);

  // The failed read's layout is the choice step's own: its surface for a
  // failed read holds no picker and no input (a question, the error text, a
  // retry), and its data says `read: "failed"`. A form's data alone (a
  // checkbox form whose data holds `read`) never enters it, nor the choice
  // surface's question row and its arrow.
  const noInput = pickers.length === 0 && fields.length === 0;
  const failedRead = noInput && model.data.read === "failed";
  // The reading of a choice surface (the translator's `read` "ok" or "failed"):
  // only its question row, detail lines and Continue take the list step's drawing.
  const choiceSurface = fields.length === 0 && (model.data.read === "ok" || failedRead);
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
      refuseFrames: () => {
        clearKept();
        setRefusedFrames(frames);
      },
      pickerAt,
      selectionOf,
      pick,
      fields,
      valueOf,
      setValue,
      fieldsHeld,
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
