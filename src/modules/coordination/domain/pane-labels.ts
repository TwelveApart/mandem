/** @fileoverview The one place that maps a Herdr pane label to the Mandem service that owns it. */

/** A consumer name: a lowercase letter, then up to 31 lowercase letters, digits or hyphens. It cannot contain a bracket or a colon. */
export function consumerName(name: string): string {
  if (!/^[a-z][a-z0-9-]{0,31}$/u.test(name)) {
    throw new Error(`The consumer name ${JSON.stringify(name)} must start with a lowercase letter and use up to 32 lowercase letters, digits or hyphens`);
  }
  return name;
}

/** `mandem:` for the unnamed service, `mandem[NAME]:` for a named one. Neither prefix begins the other. */
export function labelPrefix(consumer?: string): string {
  return consumer === undefined ? "mandem:" : `mandem[${consumer}]:`;
}

export function labelFor(session: string, consumer?: string): string {
  return `${labelPrefix(consumer)}${session}`;
}

/** The session a label names for this service, or undefined when the label is not this service's. */
export function sessionOfLabel(label: string, consumer?: string): string | undefined {
  const prefix = labelPrefix(consumer);
  return label.startsWith(prefix) ? label.slice(prefix.length) : undefined;
}
