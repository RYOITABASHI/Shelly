/** Generate a unique ID for messages, sessions, etc. */
let counter = 0;
export function generateId(): string {
  return `${Date.now()}-${(counter++).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** A fresh id in createAgent's own format, not used by any existing agent. */
export function newAgentIdFor(existing: Iterable<string>, now: number = Date.now(), prefix = 'agent-'): string {
  const taken = new Set(existing);
  let t = now;
  let id = `${prefix}${t.toString(36)}`;
  while (taken.has(id)) id = `${prefix}${(++t).toString(36)}`;
  return id;
}
