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
// The supplied page is the truth. What the drawer keeps beside it is one record,
// made anew for each supplied page: typed text and the shown tabs carry over by
// field name and tab id, an answer of an action and an open confirmation do not.
// An action reads the value of an input from the control itself, so it receives
// what the person sees.

import { useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { RefreshCwIcon, Unplug } from "lucide-react";

import type { ConnectionStatus } from "./connection-status-badge";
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

/** What an action answers. `ok` is true when it succeeded. */
export type SetupPageActionResult = { ok: boolean };

/**
 * Runs one registered action. `values` holds the field values of the page by
 * field name. The caller tells the person the outcome, and bounds the wait: the
 * button stays busy until the promise settles. A rejected promise counts as a
 * failed action.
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

// The actions that run now, by page and action id. It lives in the module, not
// in a drawn page, so leaving a page and coming back cannot start one twice.
const running = new Set<string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const runKey = (pageKey: string, actionId: string) => JSON.stringify([pageKey, actionId]);

function useIsRunning(pageKey: string, actionId: string | undefined): boolean {
  const isRunning = () => actionId !== undefined && running.has(runKey(pageKey, actionId));
  return useSyncExternalStore(subscribe, isRunning, () => false);
}

/** Null when the action of this page runs already, so nothing was started. */
async function runOnce(
  pageKey: string,
  actionId: string,
  run: () => Promise<SetupPageActionResult>,
): Promise<SetupPageActionResult | null> {
  const key = runKey(pageKey, actionId);
  if (running.has(key)) return null;
  running.add(key);
  listeners.forEach((listener) => listener());
  try {
    return { ok: (await run())?.ok === true };
  } catch {
    return { ok: false };
  } finally {
    running.delete(key);
    listeners.forEach((listener) => listener());
  }
}

type InputNode = SetupPageFieldNode | SetupPageSecretFieldNode;

/** The two states a page can give a status card. */
type Status = "connected" | "disconnected";

/** The field nodes, the tab ids of each tabs group and the status card of each `columns`. */
function readPage(page: SetupPageNode) {
  const inputs: InputNode[] = [];
  const groups: string[][] = [];
  const cards = new Map<SetupPageColumnsNode, SetupPageStatusCardNode>();
  const walk = (nodes: readonly SetupPageAnyNode[]) => {
    for (const node of nodes) {
      if (node.component === "field" || node.component === "secret-field") inputs.push(node);
      else if (node.component === "tabs") {
        groups.push(node.children.map((tab) => tab.props.id));
        walk(node.children);
      } else if (node.component === "tab") walk(node.children);
      else if (node.component === "columns") {
        for (const child of node.children) {
          if (child.component === "status-card") cards.set(node, child);
        }
        walk(node.children);
      }
    }
  };
  walk(page.children);
  return { inputs, groups, cards };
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
  /** Typed text and choices, by field name. It draws a control; an action does not read an input from it. */
  typed: ReadonlyMap<string, Typed>;
  /** The id of the shown tab of each tabs group, from the first drawing on. */
  shownTabs: readonly string[];
  /** What actions answered, by the card node of this page. */
  outcomes: ReadonlyMap<SetupPageStatusCardNode, Status>;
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
    outcomes: new Map(),
  };
}

type Draw = {
  pageKey: string;
  idPrefix: string;
  /** What the control of a field is drawn with. */
  valueFor: (node: InputNode) => string;
  setValue: (node: InputNode, value: string) => void;
  /** Runs the action with the field values as the page shows them now. */
  run: (actionId: string) => Promise<SetupPageActionResult | null>;
  /** The card a role button of these columns reads; outside columns, the only card. */
  cardFor: (columns: SetupPageColumnsNode | undefined) => SetupPageStatusCardNode | undefined;
  statusOf: (card: SetupPageStatusCardNode) => Status;
  /** What an action answered for a card. It is shown until the next page is supplied. */
  setOutcome: (card: SetupPageStatusCardNode, status: Status) => void;
  shownTabOf: (node: SetupPageTabsNode) => string;
  showTab: (node: SetupPageTabsNode, id: string) => void;
  isConfirming: (node: SetupPageActionButtonNode) => boolean;
  /** Opens or closes the confirmation of a button. Closing closes only its own. */
  setConfirming: (node: SetupPageActionButtonNode, open: boolean) => void;
};

/**
 * The state of a card: what the last action on this supplied page answered, else
 * what the page gives; "checking" while its check action runs.
 */
function useCardStatus(draw: Draw, card: SetupPageStatusCardNode | undefined): ConnectionStatus | undefined {
  const checking = useIsRunning(draw.pageKey, card?.props.checkActionId);
  if (!card) return undefined;
  return checking ? "checking" : draw.statusOf(card);
}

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
  const { status: given, label, checkActionId } = card.props;
  const status = useCardStatus(draw, card) ?? given;
  return (
    <ConnectionStatusCard
      status={status}
      // The page's label belongs to the status the page gave.
      label={status === given ? label : undefined}
      action={
        checkActionId ? (
          <Button
            type="button"
            variant="outline"
            disabled={status === "checking"}
            onClick={async () => {
              const result = await runOnce(draw.pageKey, checkActionId, () => check(checkActionId, {}));
              if (result) draw.setOutcome(card, result.ok ? "connected" : "disconnected");
            }}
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
  const pending = useIsRunning(draw.pageKey, actionId);
  const open = draw.isConfirming(node);
  const setOpen = (next: boolean) => draw.setConfirming(node, next);
  const run = async () => {
    if (await draw.run(actionId)) setOpen(false);
  };
  return (
    <Field>
      <FieldContent>
        {confirm ? (
          <AlertDialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
            <AlertDialogTrigger asChild>
              <Button type="button" className="self-start" disabled={pending} aria-busy={pending}>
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
                  disabled={pending}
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
          <Button type="button" className="self-start" disabled={pending} aria-busy={pending} onClick={() => void run()}>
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

function ConnectButton({ node, draw, card }: RoleButtonProps) {
  const { actionId, label } = node.props;
  const pending = useIsRunning(draw.pageKey, actionId);
  return (
    <Button
      type="button"
      disabled={pending}
      onClick={async () => {
        const result = await draw.run(actionId);
        if (result?.ok && card) draw.setOutcome(card, "connected");
      }}
    >
      <PlugConnected />
      {label}
    </Button>
  );
}

/** Disabled unless its status card says connected; it always asks first. */
function DisconnectButton({ node, draw, card }: RoleButtonProps) {
  const { actionId, label } = node.props;
  const pending = useIsRunning(draw.pageKey, actionId);
  const connected = useCardStatus(draw, card) === "connected";
  const open = draw.isConfirming(node);
  const setOpen = (next: boolean) => draw.setConfirming(node, next);
  const run = async () => {
    const result = await draw.run(actionId);
    if (!result) return;
    setOpen(false);
    if (result.ok && card) draw.setOutcome(card, "disconnected");
  };
  return (
    <AlertDialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="destructive" disabled={!connected || pending}>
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
            disabled={!connected || pending}
            onClick={(event) => {
              event.preventDefault();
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
  let control;
  if (node.component === "secret-field") {
    control = (
      <Input
        id={id}
        name={name}
        type="password"
        autoComplete="off"
        placeholder="••••••••"
        required={node.props.required}
        value={value}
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
 * One list of children. The Connect and Disconnect buttons of the list stand in
 * one row, Connect first, where the first of them stands.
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
            return <InputField key={`input:${node.props.name}`} node={node} draw={draw} />;
          case "action-button":
            if (!node.props.role) {
              return <ActionButton key={nth(`action:${node.props.actionId}`)} node={node} draw={draw} />;
            }
            return node === roles[0] ? (
              <div key="connection-actions" className="flex flex-wrap gap-2.5 pt-2">
                {(["connect", "disconnect"] as const).flatMap((role) => {
                  const Role = role === "connect" ? ConnectButton : DisconnectButton;
                  return roles
                    .filter((button) => button.props.role === role)
                    .map((button, i) => (
                      <Role key={`${role}:${button.props.actionId}:${i}`} node={button} draw={draw} card={card} />
                    ));
                })}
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
  const { inputs, cards } = layout;
  const [kept, setKept] = useState(() => keptFor(page, layout));
  if (kept.page !== page) setKept(keptFor(page, layout, kept));
  // Holds every field of the page, also those of the tabs that are not shown.
  const controls = useRef<HTMLFieldSetElement>(null);

  /** Changes the record of the page drawn here; a late answer for an earlier page changes nothing. */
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
    run: (actionId) =>
      runOnce(pageKey, actionId, () =>
        onRunAction(actionId, Object.fromEntries(inputs.map((node) => [node.props.name, shown(node)]))),
      ),
    cardFor: (columns) => (columns ? cards.get(columns) : cards.size === 1 ? [...cards.values()][0] : undefined),
    statusOf: (card) => kept.outcomes.get(card) ?? card.props.status,
    setOutcome: (card, status) => keep((current) => ({ outcomes: new Map(current.outcomes).set(card, status) })),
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
      <FieldSet ref={controls}>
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
