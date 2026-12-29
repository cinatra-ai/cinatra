"use client";

// SetupPage draws a connector's setup page given as data (cinatra#6005). The
// data and its checker are in `./setup-page-nodes`.
//
// Ships ONLY from the `@cinatra-ai/sdk-ui/setup-page` subpath, never from the
// `.` or `/marketplace` barrels (see "Exports" in the package's AGENTS.md).
//
// It composes the shared pieces of this package and brings no look of its own.
// Where the data leaves a drawing question open, it does what the application's
// declared-form renderer does.
//
// The connection status of a card is what the supplied page says, and nothing
// else. The drawer stores no answer of an action and shows none: the answer is
// the promise that the caller's own callback returns. When a status has changed,
// the caller supplies a new page. The first page built on this drawer (stage 2
// of cinatra#6005) supplies a new page after an action.
//
// A card runs one action at a time: while its Check, Connect or Disconnect runs,
// all three are disabled. While the check runs, the card reads "checking". The
// run stays with its card until the promise settles, whatever a newly supplied
// page says meanwhile (see `mayBeCardOf`).
//
// An action reads the value of an input from the control itself, so it receives
// what the person sees. Typed text and the shown tabs carry over to a newly
// supplied page by field name and tab id; an open confirmation does not. A
// secret field is not controlled, so what is typed into it never stands in its
// value attribute.

import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { RefreshCwIcon, SaveIcon, Unplug } from "lucide-react";

import { ConnectionStatusCard } from "./connection-status-card";
import { ConnectorSetupColumns } from "./connector-setup-columns";
import { ConnectorSetupPage } from "./connector-setup-page";
import { PlugConnected } from "./icons";
import { overlayCollisionPadding } from "./lib/overlay-collision";
import { LoadingSpinner } from "./loading-spinner";
import { SectionHeader } from "./section-header";
import {
  checkSetupPage,
  type SetupPageActionButtonNode,
  type SetupPageAnyNode,
  type SetupPageColumnsNode,
  type SetupPageFieldNode,
  type SetupPageNode,
  type SetupPageSecretFieldNode,
  type SetupPageStatusCardNode,
  type SetupPageTabsNode,
} from "./setup-page-nodes";
import { Tabs, TabsContent, TabsListRow, TabsTrigger } from "./tabs";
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
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldSet } from "./ui/field";
import { Input } from "./ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

/** What an action answers. `ok` is true when it succeeded. The drawer does not read it. */
export type SetupPageActionResult = { ok: boolean };

/**
 * Runs one registered action. `values` holds the field values of the page by
 * field name. The caller tells the person the outcome, supplies a new page when
 * a status has changed, and bounds the wait: the button stays busy until the
 * promise settles. A rejected promise only frees the buttons.
 */
export type SetupPageRunAction = (
  actionId: string,
  values: Record<string, string>,
) => Promise<SetupPageActionResult>;

export type SetupPageProps = {
  /** The page. It is checked again here; a page that fails draws the refusal state. */
  page: SetupPageNode;
  /**
   * Names the page among all pages of the application, for example the install
   * id of the connector. Typed values are dropped when it changes, and a running
   * action is remembered under it.
   */
  pageKey: string;
  onRunAction: SetupPageRunAction;
};

/** An action of a button, and what the drawn page says about cards. */
type Press = {
  actionId: string;
  /** The actions of each card of the button: the card it reads, and each card that declares its action. */
  cards: readonly (readonly string[])[];
  /** The actions of all other cards of the page. */
  others: readonly string[];
  /** True when a card of the page has this action as its check. */
  check: boolean;
};

/** A confirmed Disconnect, and its button on the page. */
type Leaving = Press & { button: HTMLButtonElement | null };

/** An action that runs now, with what the page said at the press. */
type Run = Press & { pageKey: string };

// The actions that run now. They live in the module, not in a drawn page, so
// leaving a page and coming back cannot start one twice.
const running = new Set<Run>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Reads the running actions, and draws anew when what it reads changes. */
const useRuns = (read: () => boolean) => useSyncExternalStore(subscribe, read, () => false);

const runsOf = (pageKey: string) => [...running].filter((run) => run.pageKey === pageKey);

/** The running action and every action its cards had at the press. */
const idsOf = (run: Press): readonly string[] => [run.actionId, ...run.cards.flat()];

const meets = (some: readonly string[], others: readonly string[]) => some.some((id) => others.includes(id));

/**
 * True when a card with these actions may be a card of the run. A newly supplied
 * page can drop, rename and move actions, and action ids are all it says about
 * which card is which. So a run on a card does not look for that card: a card
 * counts as another one only when it shows that, by holding an action that
 * another card had at the press and none of the run's.
 */
function mayBeCardOf(run: Press, card: readonly string[]): boolean {
  if (meets(card, idsOf(run))) return true;
  return run.cards.length > 0 && !meets(card, run.others);
}

/** True while a run holds this button: a run of its action, or a run on one of its cards. */
const isHeld = (pageKey: string, { actionId, cards }: Press) =>
  runsOf(pageKey).some((run) => idsOf(run).includes(actionId) || cards.some((card) => mayBeCardOf(run, card)));

/** True while this action itself runs. */
const isPending = (pageKey: string, actionId: string) => runsOf(pageKey).some((run) => run.actionId === actionId);

/**
 * True while a card reads "checking": its check action runs; or a check runs
 * that no card of the drawn page declares any more, and this card may be its.
 */
const isChecking = (
  pageKey: string,
  checkActionId: string | undefined,
  card: readonly string[],
  isDeclared: (actionId: string) => boolean,
) =>
  runsOf(pageKey).some(
    (run) => run.actionId === checkActionId || (run.check && !isDeclared(run.actionId) && mayBeCardOf(run, card)),
  );

/**
 * Runs an action unless a run holds its button; false then, and nothing was
 * started. Nothing of the answer is kept here.
 */
async function runOnce(pageKey: string, press: Press, start: () => Promise<unknown>): Promise<boolean> {
  if (isHeld(pageKey, press)) return false;
  const run: Run = { ...press, pageKey };
  running.add(run);
  listeners.forEach((listener) => listener());
  try {
    await start();
  } catch {
    // The promise is the caller's own: the caller tells the person.
  } finally {
    running.delete(run);
    listeners.forEach((listener) => listener());
  }
  return true;
}

type InputNode = SetupPageFieldNode | SetupPageSecretFieldNode;

/**
 * The field nodes, the tab ids of each tabs group, the status card that the role
 * buttons of each `columns` read, the cards that a Disconnect button reads, the actions of each card (its check action and
 * the Connect and Disconnect buttons that read it), and the press of a button.
 */
function readPage(page: SetupPageNode) {
  const inputs: InputNode[] = [];
  const groups: string[][] = [];
  const cards = new Map<SetupPageColumnsNode, SetupPageStatusCardNode>();
  const roles: { actionId: string; role: "connect" | "disconnect"; columns?: SetupPageColumnsNode }[] = [];
  const walk = (nodes: readonly SetupPageAnyNode[], columns?: SetupPageColumnsNode) => {
    for (const node of nodes) {
      if (node.component === "field" || node.component === "secret-field") inputs.push(node);
      else if (node.component === "action-button") {
        if (node.props.role) roles.push({ actionId: node.props.actionId, role: node.props.role, columns });
      } else if (node.component === "tabs") {
        groups.push(node.children.map((tab) => tab.props.id));
        walk(node.children);
      } else if (node.component === "tab") walk(node.children);
      else if (node.component === "columns") {
        for (const child of node.children) {
          if (child.component === "status-card") cards.set(node, child);
        }
        walk(node.children, node);
      }
    }
  };
  walk(page.children);
  /** The card a role button of these columns reads; outside columns, the only card. */
  const cardFor = (columns?: SetupPageColumnsNode) =>
    columns ? cards.get(columns) : cards.size === 1 ? [...cards.values()][0] : undefined;
  const actions = new Map<SetupPageStatusCardNode, string[]>();
  for (const card of cards.values()) actions.set(card, card.props.checkActionId ? [card.props.checkActionId] : []);
  const disconnectable = new Set<SetupPageStatusCardNode>();
  for (const { actionId, role, columns } of roles) {
    const card = cardFor(columns);
    if (!card) continue;
    actions.get(card)?.push(actionId);
    if (role === "disconnect") disconnectable.add(card);
  }
  const actionsOf = (card: SetupPageStatusCardNode | undefined): readonly string[] =>
    (card && actions.get(card)) ?? [];
  /** The press of a button of this action; `read` is the card that a role button or a Check reads. */
  const press = (actionId: string, read?: SetupPageStatusCardNode): Press => {
    const all = [...actions.keys()];
    const own = all.filter((card) => card === read || actionsOf(card).includes(actionId));
    return {
      actionId,
      cards: own.map(actionsOf),
      others: all.filter((card) => !own.includes(card)).flatMap(actionsOf),
      check: all.some((card) => card.props.checkActionId === actionId),
    };
  };
  return { inputs, groups, cardFor, actionsOf, disconnectable, press };
}

/** A value the person typed or chose, and the kind of field it was given to. */
type Typed = { kind: string; value: string };

const kindOf = (node: InputNode): string => (node.component === "secret-field" ? "secret" : node.props.kind);

/**
 * The typed values that a newly supplied page can still take: a field of the
 * same name and kind, and for a select an option it still offers. All else is
 * dropped for good, so a field that a later page brings back starts afresh.
 */
function stillTaken(typed: ReadonlyMap<string, Typed>, inputs: readonly InputNode[]): Map<string, Typed> {
  const kept = new Map<string, Typed>();
  for (const node of inputs) {
    const entry = typed.get(node.props.name);
    if (!entry || entry.kind !== kindOf(node)) continue;
    if (node.component === "field" && node.props.kind === "select") {
      if (!node.props.options.some((option) => option.value === entry.value)) continue;
    }
    kept.set(node.props.name, entry);
  }
  return kept;
}

/** What the drawer keeps about the supplied page. A newly supplied page replaces the record. */
type Kept = {
  page: SetupPageNode;
  /**
   * Typed text and choices, by field name. It draws a control, and fills a secret
   * field that is drawn anew; an action does not read an input from it.
   */
  typed: ReadonlyMap<string, Typed>;
  /** The id of the shown tab of each tabs group, from the first drawing on. */
  shownTabs: readonly string[];
  /** The button node of this page whose confirmation is open. */
  confirming?: SetupPageActionButtonNode;
};

/**
 * The record of a supplied page. From the record before it, it takes over the
 * typed values and, by id, the shown tabs; a group whose shown tab is gone shows
 * its first tab and keeps that one.
 */
function keptFor(page: SetupPageNode, { inputs, groups }: ReturnType<typeof readPage>, before?: Kept): Kept {
  return {
    page,
    typed: stillTaken(before?.typed ?? new Map(), inputs),
    shownTabs: groups.map((ids) => ids.find((id) => before?.shownTabs.includes(id)) ?? ids[0]),
  };
}

type Draw = {
  pageKey: string;
  idPrefix: string;
  /** The value of a field: what was typed, else what the page gives. */
  valueFor: (node: InputNode) => string;
  setValue: (node: InputNode, value: string) => void;
  /** Runs the action with the field values as the page shows them now; false when it did not start. */
  run: (press: Press) => Promise<boolean>;
  press: ReturnType<typeof readPage>["press"];
  cardFor: ReturnType<typeof readPage>["cardFor"];
  actionsOf: ReturnType<typeof readPage>["actionsOf"];
  disconnectable: ReturnType<typeof readPage>["disconnectable"];
  /** The confirmed Disconnect, until the Connect of its card has taken its place or the person went on. */
  leavingRef: RefObject<Leaving | null>;
  shownTabOf: (node: SetupPageTabsNode) => string;
  showTab: (node: SetupPageTabsNode, id: string) => void;
  isConfirming: (node: SetupPageActionButtonNode) => boolean;
  /** Opens or closes the confirmation of a button. Closing closes only its own. */
  setConfirming: (node: SetupPageActionButtonNode, open: boolean) => void;
};

/** The status card. Check sends no field value, as the application's card does. */
function StatusCard({
  card,
  draw,
  check,
}: {
  card: SetupPageStatusCardNode;
  draw: Draw;
  check: SetupPageRunAction;
}) {
  const { status, label, checkActionId } = card.props;
  const checking = useRuns(() =>
    isChecking(draw.pageKey, checkActionId, draw.actionsOf(card), (actionId) => draw.press(actionId).check),
  );
  const held = useRuns(() => checkActionId !== undefined && isHeld(draw.pageKey, draw.press(checkActionId, card)));
  return (
    <ConnectionStatusCard
      status={checking ? "checking" : status}
      // The page's label belongs to the status the page gave.
      label={checking ? undefined : label}
      action={
        checkActionId ? (
          <Button
            type="button"
            variant="outline"
            disabled={held}
            onClick={() =>
              void runOnce(draw.pageKey, draw.press(checkActionId, card), () => check(checkActionId, {}))
            }
          >
            <RefreshCwIcon />
            Check
          </Button>
        ) : undefined
      }
    />
  );
}

/** A button without a role, with its own confirmation when the page asks for one. */
function ActionButton({ node, draw }: { node: SetupPageActionButtonNode; draw: Draw }) {
  const { actionId, label, confirm, description } = node.props;
  const press = draw.press(actionId);
  const pending = useRuns(() => isPending(draw.pageKey, actionId));
  const held = useRuns(() => isHeld(draw.pageKey, press));
  const open = draw.isConfirming(node);
  const setOpen = (next: boolean) => draw.setConfirming(node, next);
  const run = async () => {
    if (await draw.run(press)) setOpen(false);
  };
  return (
    <Field>
      <FieldContent>
        {confirm ? (
          <AlertDialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
            <AlertDialogTrigger asChild>
              <Button type="button" className="self-start" disabled={held} aria-busy={pending}>
                {label}
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{label}?</AlertDialogTitle>
                <AlertDialogDescription>{confirm}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  disabled={held}
                  aria-busy={pending}
                  onClick={(event) => {
                    // The dialog stays open until the action has answered.
                    event.preventDefault();
                    void run();
                  }}
                >
                  {label}
                  {pending ? <LoadingSpinner className="text-primary-foreground" /> : null}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        ) : (
          <Button type="button" className="self-start" disabled={held} aria-busy={pending} onClick={() => void run()}>
            {label}
            {pending ? <LoadingSpinner className="text-primary-foreground" /> : null}
          </Button>
        )}
        {description ? <FieldDescription>{description}</FieldDescription> : null}
      </FieldContent>
    </Field>
  );
}

type RoleButtonProps = {
  node: SetupPageActionButtonNode;
  draw: Draw;
  card: SetupPageStatusCardNode | undefined;
};

/**
 * On a connected card that a Disconnect button reads too, wherever that button
 * stands, the connect action saves the fields again: Save, with the disk.
 */
function ConnectButton({ node, draw, card }: RoleButtonProps) {
  const { actionId, label } = node.props;
  const { leavingRef } = draw;
  const saves = card?.props.status === "connected" && draw.disconnectable.has(card);
  const press = draw.press(actionId, card);
  const held = useRuns(() => isHeld(draw.pageKey, press));
  const button = useRef<HTMLButtonElement>(null);
  // The focus was on Disconnect or in its dialog and is lost when they go, so
  // Connect takes it as soon as it can be pressed. Focus that stands elsewhere stays.
  const ofCard = card ? draw.actionsOf(card) : undefined;
  const savedRef = useRef(false);
  useEffect(() => {
    if (saves) savedRef.current = true;
    if (saves || held) return;
    const saved = savedRef.current;
    savedRef.current = false;
    const leaving = leavingRef.current;
    if (!leaving || !ofCard || !mayBeCardOf(leaving, ofCard)) return;
    // Cards can share an action id, also the disconnect action. Where another
    // card may be meant, only the Connect that was the Save takes the focus.
    const shared = leaving.cards.length > 1 || leaving.others.includes(actionId);
    if (shared && !(saved && idsOf(leaving).includes(actionId))) return;
    leavingRef.current = null;
    if (!document.activeElement || document.activeElement === document.body) button.current?.focus();
  }, [saves, held, ofCard, actionId, leavingRef]);
  return (
    <Button ref={button} type="button" disabled={held} onClick={() => void draw.run(press)}>
      {saves ? <SaveIcon /> : <PlugConnected />}
      {saves ? "Save" : label}
    </Button>
  );
}

/** Drawn only while its status card says connected; it always asks first. */
function DisconnectButton({ node, draw, card }: RoleButtonProps) {
  const { actionId, label } = node.props;
  const { leavingRef } = draw;
  const button = useRef<HTMLButtonElement>(null);
  const press = draw.press(actionId, card);
  const pending = useRuns(() => isPending(draw.pageKey, actionId));
  const held = useRuns(() => isHeld(draw.pageKey, press));
  const open = draw.isConfirming(node);
  const setOpen = (next: boolean) => draw.setConfirming(node, next);
  const run = async () => {
    if (await draw.run(press)) setOpen(false);
  };
  return (
    <AlertDialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <AlertDialogTrigger asChild>
        <Button ref={button} type="button" variant="destructive" disabled={held}>
          <Unplug />
          {label}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect connector?</AlertDialogTitle>
          <AlertDialogDescription>
            Disconnect this connector and remove its saved configuration? It will stop working until you connect it
            again.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={held}
            onClick={(event) => {
              event.preventDefault();
              leavingRef.current = { ...press, button: button.current };
              void run();
            }}
          >
            <Unplug />
            {label}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function InputField({ node, draw }: { node: InputNode; draw: Draw }) {
  const { name, label, description } = node.props;
  const id = `${draw.idPrefix}${name}`;
  const value = draw.valueFor(node);
  // A secret field is not controlled: React writes the value of a controlled
  // input into its value attribute too. What was typed before the field was
  // drawn anew is put into the control alone.
  const [carried] = useState(value);
  const fill = useCallback(
    (element: HTMLInputElement | null) => {
      if (element && !element.value) element.value = carried;
    },
    [carried],
  );
  let control;
  if (node.component === "secret-field") {
    control = (
      <Input
        ref={fill}
        id={id}
        name={name}
        type="password"
        autoComplete="off"
        placeholder="••••••••"
        required={node.props.required}
        onChange={(event) => draw.setValue(node, event.target.value)}
      />
    );
  } else if (node.props.kind === "select") {
    control = (
      <Select value={value} onValueChange={(next) => draw.setValue(node, next)}>
        <SelectTrigger id={id} aria-label={label}>
          <SelectValue placeholder={label} />
        </SelectTrigger>
        <SelectContent position="popper" collisionPadding={overlayCollisionPadding()}>
          {node.props.options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  } else {
    control = (
      <Input
        id={id}
        name={name}
        type={node.props.kind === "url" ? "url" : "text"}
        placeholder={node.props.placeholder}
        required={node.props.required}
        value={value}
        onChange={(event) => draw.setValue(node, event.target.value)}
      />
    );
  }
  const help =
    description ??
    (node.component === "secret-field" ? "Write-only — the stored value is never shown again." : undefined);
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {control}
      {help ? <FieldDescription>{help}</FieldDescription> : null}
    </Field>
  );
}

/**
 * Two columns: the status card on the right, all else on the left. The
 * application's form draws its setup body the same way.
 */
function Columns({ node, draw, check }: { node: SetupPageColumnsNode; draw: Draw; check: SetupPageRunAction }) {
  const card = draw.cardFor(node);
  return (
    <ConnectorSetupColumns
      fields={
        <NodeList
          nodes={node.children.filter((child) => child.component !== "status-card")}
          columns={node}
          draw={draw}
          check={check}
        />
      }
      aside={card ? <StatusCard card={card} draw={draw} check={check} /> : null}
    />
  );
}

/**
 * The tabs. A tab without columns holds the narrow width of a connector's own
 * tab; a tab with columns is as wide as the page, like the Setup tab.
 */
function TabSet({ node, draw, check }: { node: SetupPageTabsNode; draw: Draw; check: SetupPageRunAction }) {
  const open = draw.shownTabOf(node);
  return (
    <Tabs value={open} onValueChange={(id) => draw.showTab(node, id)} className="gap-6">
      <TabsListRow>
        {node.children.map((tab) => (
          <TabsTrigger key={tab.props.id} value={tab.props.id}>
            {tab.props.label}
          </TabsTrigger>
        ))}
      </TabsListRow>
      {node.children.map((tab) => {
        const list = <NodeList nodes={tab.children} draw={draw} check={check} />;
        return (
          <TabsContent
            key={tab.props.id}
            value={tab.props.id}
            forceMount
            className="data-[state=inactive]:hidden"
          >
            {tab.children.some((child) => child.component === "columns") ? (
              list
            ) : (
              <div className="max-w-xl">{list}</div>
            )}
          </TabsContent>
        );
      })}
    </Tabs>
  );
}

/**
 * One list of children. The buttons of the list that carry a role stand in one
 * row at the right end, where the first of them stands, and only those that work
 * now: Connect while nothing is connected, then Disconnect and Save. A card
 * without a disconnect button keeps its Connect: there it adds a connection.
 */
function NodeList({
  nodes,
  columns,
  draw,
  check,
}: {
  nodes: readonly SetupPageAnyNode[];
  columns?: SetupPageColumnsNode;
  draw: Draw;
  check: SetupPageRunAction;
}) {
  const roles = nodes.filter(
    (node): node is SetupPageActionButtonNode => node.component === "action-button" && node.props.role !== undefined,
  );
  const card = draw.cardFor(columns);
  const disconnects = card?.props.status === "connected" ? roles.filter((button) => button.props.role === "disconnect") : [];
  const connects = roles.filter((button) => button.props.role === "connect");
  // Keys count within a kind, so a moved field or button keeps its own state.
  const seen: Record<string, number> = {};
  const nth = (kind: string) => `${kind}:${(seen[kind] = (seen[kind] ?? 0) + 1)}`;
  return (
    <FieldGroup>
      {nodes.map((node) => {
        switch (node.component) {
          case "text":
            return node.props.title ? (
              <SectionHeader key={nth("text")} size="sm" title={node.props.title} description={node.props.text} />
            ) : (
              <FieldDescription key={nth("text")}>{node.props.text}</FieldDescription>
            );
          case "field":
          case "secret-field":
            // Keyed by kind too: a control never passes from one kind of field to another.
            return <InputField key={`input:${kindOf(node)}:${node.props.name}`} node={node} draw={draw} />;
          case "action-button":
            if (!node.props.role) {
              return <ActionButton key={nth(`action:${node.props.actionId}`)} node={node} draw={draw} />;
            }
            return node === roles[0] && disconnects.length + connects.length > 0 ? (
              <div key="connection-actions" className="flex flex-wrap justify-end gap-2.5 pt-2">
                {disconnects.map((button, i) => (
                  <DisconnectButton key={`disconnect:${button.props.actionId}:${i}`} node={button} draw={draw} card={card} />
                ))}
                {connects.map((button, i) => (
                  <ConnectButton key={`connect:${button.props.actionId}:${i}`} node={button} draw={draw} card={card} />
                ))}
              </div>
            ) : null;
          case "columns":
            return <Columns key={nth("columns")} node={node} draw={draw} check={check} />;
          case "tabs":
            return <TabSet key={nth("tabs")} node={node} draw={draw} check={check} />;
          default:
            return null;
        }
      })}
    </FieldGroup>
  );
}

/** A checked page with the values typed into it. */
function CheckedPage({ page, pageKey, onRunAction }: SetupPageProps) {
  const idPrefix = useId();
  const layout = useMemo(() => readPage(page), [page]);
  const { inputs, cardFor, actionsOf, disconnectable, press } = layout;
  const [kept, setKept] = useState(() => keptFor(page, layout));
  if (kept.page !== page) setKept(keptFor(page, layout, kept));
  // Holds every field of the page, also those of the tabs that are not shown.
  const controls = useRef<HTMLFieldSetElement>(null);
  const leavingRef = useRef<Leaving | null>(null);

  /** Changes the record of the page drawn here; a late call of an earlier page changes nothing. */
  const keep = (change: (current: Kept) => Partial<Kept>) =>
    setKept((current) => (current.page === page ? { ...current, ...change(current) } : current));

  const valueFor = (node: InputNode): string => {
    const entry = kept.typed.get(node.props.name);
    if (entry) return entry.value;
    if (node.component === "secret-field") return "";
    if (node.props.kind !== "select") return node.props.defaultValue ?? "";
    return node.props.defaultValue ?? node.props.options[0].value;
  };

  /**
   * What the person sees in a field. An input can change the text it is given (it
   * takes no line break, a url input no outer space), so it is asked itself. The
   * select list shows exactly the value it is drawn with.
   */
  const shown = (node: InputNode): string => {
    if (node.component === "field" && node.props.kind === "select") return valueFor(node);
    return (controls.current!.elements.namedItem(node.props.name) as HTMLInputElement).value;
  };

  const draw: Draw = {
    pageKey,
    idPrefix,
    valueFor,
    setValue: (node, value) =>
      keep((current) => ({ typed: new Map(current.typed).set(node.props.name, { kind: kindOf(node), value }) })),
    run: (pressed) =>
      runOnce(pageKey, pressed, () =>
        onRunAction(pressed.actionId, Object.fromEntries(inputs.map((node) => [node.props.name, shown(node)]))),
      ),
    press,
    cardFor,
    actionsOf,
    disconnectable,
    leavingRef,
    shownTabOf: (node) =>
      node.children.find((tab) => kept.shownTabs.includes(tab.props.id))?.props.id ?? node.children[0].props.id,
    showTab: (node, id) =>
      keep((current) => ({
        shownTabs: [...current.shownTabs.filter((old) => !node.children.some((tab) => tab.props.id === old)), id],
      })),
    isConfirming: (node) => kept.confirming === node,
    setConfirming: (node, open) =>
      keep((current) => ({
        confirming: open ? node : current.confirming === node ? undefined : current.confirming,
      })),
  };

  return (
    <ConnectorSetupPage
      title={page.props.title}
      label={page.props.label}
      description={page.props.description}
      // A tab row directly under the header owns the section rule.
      divider={page.children[0]?.component !== "tabs"}
    >
      <FieldSet
        ref={controls}
        onFocus={(event) => {
          const target: Element = event.target;
          // The person went on to another control of the page: no later page moves the focus.
          if (event.currentTarget.contains(target) && target !== leavingRef.current?.button) leavingRef.current = null;
        }}
      >
        <NodeList nodes={page.children} draw={draw} check={onRunAction} />
      </FieldSet>
    </ConnectorSetupPage>
  );
}

/**
 * Draws a setup page that `checkSetupPage` accepted. It checks the page itself
 * and draws the checked copy only; a refused page draws the error state of the
 * setup body and no control.
 */
export function SetupPage({ page, pageKey, onRunAction }: SetupPageProps) {
  const check = useMemo(() => checkSetupPage(page), [page]);
  if (!check.ok) return <ConnectorSetupColumns state="error" fields={null} aside={null} />;
  // Keyed by the page: what was typed for one page never reaches another.
  return <CheckedPage key={pageKey} page={check.page} pageKey={pageKey} onRunAction={onRunAction} />;
}
