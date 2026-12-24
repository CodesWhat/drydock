/**
 * In-page stand-in for the server's event bus. Mock state publishes here and
 * FakeEventSource forwards it to the UI as `dd:<type>` server-sent events.
 */

type DemoEventListener = (type: string, payload: unknown) => void;

const listeners = new Set<DemoEventListener>();

export function subscribeDemoEvents(listener: DemoEventListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function publishDemoEvent(type: string, payload: unknown): void {
  for (const listener of listeners) listener(type, payload);
}
