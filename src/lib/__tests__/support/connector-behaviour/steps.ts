/** What a person does with a connector: an action of its setup page, the route that saves a connection after a login elsewhere, or a function of its own page. */
export type Step =
  | { action: string; body: Record<string, string> }
  | { route: string; body: Record<string, string>; connection: Record<string, unknown> }
  | { function: string; form?: Record<string, string> }
export type Connector = { save: Step; disconnect?: Step }

/** The functions the listed connectors name, each as `<package>/<file>#<name>`. */
export const functionsOf = (connectors: Record<string, Connector>) =>
  [...new Set(Object.entries(connectors).flatMap(([name, { save, disconnect }]) =>
    [save, disconnect].flatMap(step => step && "function" in step ? [name + "/" + step.function] : [])))]
